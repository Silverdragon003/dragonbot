import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {liveConversation} from '../../apps/call/live-japanese.mjs';
import {bindVoice,usePcm,voiceCaps} from '../../providers/tts/voice-contract.mjs';
import {createDialogue} from '../../apps/server/dialogue.mjs';
import {initial} from '../../core/memory/memory.mjs';

const file=name=>readFileSync(new URL('../../apps/call/client/'+name,import.meta.url),'utf8');
const client=file('live-client.js');
test('the answer page reports PCM capability without exposing companion streaming preferences',()=>{
  const page=file('live.html');
  assert.doesNotMatch(page+client,/modelStreaming|audioStreaming|模型流式回复|语音流式播放/);
  assert.match(client,/request\.pcmPlayback=true/);
  assert.match(page,/id="callTiming"/);
});
const handlers=client.slice(client.indexOf('function stopReply('),client.indexOf('async function pollLocal('));
const hangup=client.slice(client.indexOf('function notifyStop('),client.indexOf('function release('))+
  client.slice(client.indexOf('function endCall('),client.indexOf('function tick('));
const decode=client.slice(client.indexOf('function bytes64('),client.indexOf('const aad='));
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const chunk=(ms,value=1234)=>{
  const samples=Buffer.alloc(ms*48);
  samples.writeInt16LE(value);
  return samples.toString('base64');
};

function phone({state='running',ack={accepted:true}}={}){
  const nodes=[],events=[],taps=[],meters=[],captions=[],animation=[],stats=[];
  const ctx={
    state,currentTime:0,destination:{},
    async resume(){},
    addEventListener(_,fn){this.listener=fn;},
    removeEventListener(_,fn){assert.equal(this.listener,fn);this.listener=null;},
    async decodeAudioData(){return {duration:.24};},
    createGain(){
      const ramp=[];
      return {connect(){},disconnect(){this.off=true;},ramp,gain:{
        setValueAtTime:(v,t)=>ramp.push([v,t]),linearRampToValueAtTime:(v,t)=>ramp.push([v,t])}};
    },
    createBuffer(channels,n,rate){
      assert.equal(channels,1);assert.equal(rate,48000);
      const data=new Float32Array(n);
      return {data,duration:n/rate,getChannelData:()=>data};
    },
    createBufferSource(){return {
      connect(bus){this.bus=bus;},disconnect(){this.off=true;},stop(at){this.stopped=true;this.stopAt=at;},
      start(at=ctx.currentTime){this.at=at;nodes.push(this);}
    };}
  };
  let valid=true;
  const env={window:{},ctx,atob,mode:()=>'active',serial:1,acceptedEnd:-1,lastHeard:-1,
    liveCue:null,liveLocal:true,localAsr:false,localPending:null,localAudio:null,playingId:'',topicBusy:false,
    actor:{phase(){},speak:m=>animation.push(m.id)},recorder:{tap:n=>taps.push(n)},observeVoice:n=>meters.push(n),
    topics:{valid:()=>valid,speaking(){},finished(){},caller(){}},subtitles:{phrase:id=>captions.push(id),confirm(){}},
    show:(_,on)=>{env.button=on;},voiceStatus:s=>{env.hint=s;},console:{warn(){},debug:(_,s)=>stats.push(s)},
    performance:{now:()=>ctx.currentTime*1000},
    async action({action,id}){events.push([action,id]);return action==='began'?ack:{accepted:true};}};
  const handle=runInNewContext(file('live-breeze.js')+decode+handlers+hangup+'\nhandleLocal',env);
  const send=(offset,chunks,done=false,id='a')=>handle({type:'pcm',id,end:100,zh:'测试',offset,chunks,done},1);
  function advance(t){
    ctx.currentTime=t;
    for(const n of nodes)if(!n.ended&&(n.stopAt??n.at+n.buffer.duration)<=t){
      n.ended=true;n.onended?.();
    }
  }
  return {send,handle,advance,nodes,ctx,events,stats,captions,animation,taps,meters,env,expire:()=>{valid=false;}};
}

// One in-memory run through the actual call queue, browser player, playback
// receipts and QQ correction. No audio device, provider or account required.
for(const streaming of [false,true])
test('a second engine + browser + post-call review preserve only heard audio and the newer plan, PCM='+streaming,async t=>{
  const at=Date.UTC(2026,4,5,10),device=phone();
  const ac=new AbortController(),entered=Promise.withResolvers(),finish=Promise.withResolvers();
  const saturday='周六去吃火锅',sunday='周日去吃火锅';
  let hooks,saved={...initial(at),notes:[{text:'周五去吃火锅',pinned:false}]};
  const bot=createDialogue({
    owner:'test',now:()=>at,report(){},send:async()=>{},
    openStorage:()=>({load:()=>structuredClone(saved),save:v=>{saved=structuredClone(v);}}),
    voiceFactory:api=>{hooks=api;return {stop(){}};},
    recall:{mode:'fixture',prune(){},sync(){},async search(d){return d.notes.map((n,i)=>({...n,ref:i+1}));}},
    ask:async()=>({out:'收到。',notes:[{text:sunday,quote:sunday,replace:1}],
      followUps:[{topic:sunday,hours:24,quote:sunday}]}),
    reviewCall:async()=>{
      entered.resolve();await finish.promise;
      return {summary:saturday,notes:[{turn:1,kind:'fact',text:saturday,quote:saturday,replace:1}],
        followUps:[{turn:1,topic:saturday,hours:12,quote:saturday}]};
    }
  });
  t.after(()=>{finish.resolve();ac.abort();bot.disconnect();});
  bot.ready();
  const grant=await hooks.readContext({remember:true});
  const modes=[];
  const voice=bindVoice({
    capabilities:voiceCaps({streaming:true}),
    async *synthesize(job,mode){
      modes.push(mode);
      const bytes=Buffer.from(chunk(240),'base64');
      if(mode==='clip'){yield {kind:'clip',bytes,mime:'audio/wav',durationMs:240};return;}
      yield {kind:'pcm',index:0,bytes};
      yield {kind:'done',totalSamples:bytes.length/2};
    }
  });
  const call=liveConversation({voice,language:'zh',remember:true,signal:ac.signal,waitMs:80,
    streaming:usePcm(voice,streaming,'zh',{pcmPlayback:true})});
  device.env.action=async receipt=>{
    device.events.push([receipt.action,receipt.id]);
    return {accepted:call.control(receipt)};
  };
  const speech=(n,delta)=>({event_id:'turn-'+n,delta,start_ms:n*800,end_ms:n*800+740});
  call.start();call.listen(speech(1,saturday+'，到时问问我。'));call.output(speech(2,'好呀。那你要不要加点虾滑？'));
  let cursor=0;
  async function deliver(type){
    await tick();
    const packet=await call.poll(cursor);
    assert.equal(packet?.value.type,type);
    cursor=packet.seq;device.handle(packet.value,1);await tick();
    return packet.value.id;
  }
  const type=streaming?'pcm':'speak';
  const first=await deliver(type);
  device.advance(.3);
  const second=await deliver(type);
  call.listen(speech(3,'等一下，先别说。'));
  await deliver('listening');
  device.advance(1);await tick();
  assert.deepEqual(modes,Array(2).fill(streaming?'pcm24':'clip'));
  assert.deepEqual(device.events,[['began',first],['played',first],['began',second]]);
  assert.equal(call.control({action:'played',id:second}),false);
  assert.deepEqual(call.resume(),[{user:saturday+'，到时问问我。',assistant:'好呀。'}]);
  ac.abort();
  const review=hooks.onCommit(call.resume(),grant);
  await entered.promise;
  await bot.handle({kind:'c2c',messageId:'test',author:{id:'test'},content:'改成'+sunday+'。',
    replyTarget:{scope:'c2c',targetId:'test',msgId:'test'}});
  finish.resolve();await review;
  assert.deepEqual(saved.notes.map(n=>n.text),[sunday]);
  assert.deepEqual(saved.followUps.map(f=>f.topic),[sunday]);
  assert.equal(saved.turns[0].assistant,'好呀。');
  assert.equal(saved.pendingCalls.length,0);
});

test('Breeze plays before EOF, queues contiguous PCM and acknowledges the drained clip after began',async()=>{
  const {promise,resolve}=Promise.withResolvers();
  const f=phone({ack:promise});
  f.send(0,[chunk(80),chunk(80)]);
  assert.equal(f.nodes.length,0);
  f.advance(.04);f.send(2,[chunk(80)]);
  assert.deepEqual(f.events,[['began','a']]);
  assert.equal(f.nodes[0].buffer.data[0],1234/32768);
  f.send(2,[chunk(80),chunk(160,-1234)],true);
  const [a,b]=f.nodes;
  assert.equal(a.at,.04+.016);assert.equal(a.buffer.duration,.24);
  assert.equal(b.at,a.at+a.buffer.duration);assert.equal(b.buffer.data[0],-617/32768);
  assert.equal(b.buffer.data[1],-1234/32768);
  assert.equal(a.bus,b.bus);
  assert.deepEqual(f.taps,[a.bus]);assert.deepEqual(f.meters,[a.bus]);
  assert.deepEqual(f.captions,['a']);assert.deepEqual(f.animation,['a']);
  f.advance(.5);await tick();assert.equal(f.events.length,1);
  resolve({accepted:true});await tick();
  assert.deepEqual(f.events,[['began','a'],['played','a']]);
  assert.equal(f.stats[0].startMs,40);assert.equal(f.stats[0].underruns,0);
  assert.ok(a.bus.off);assert.equal(f.ctx.listener,null);
});

test('Breeze refills after a gap, waits for a late empty EOF and increases its next buffer',async()=>{
  const f=phone();
  f.send(0,[chunk(240)]);f.advance(.35);
  f.send(1,[chunk(160)]);assert.equal(f.nodes.length,1);
  f.advance(.4);f.send(2,[chunk(160)]);assert.equal(f.nodes[1].at,.4+.016);
  assert.equal(f.nodes[1].buffer.data[0],0);
  f.advance(.8);await tick();assert.equal(f.events.length,1);
  f.send(3,[],true);await tick();
  assert.equal(f.events.at(-1)[0],'played');
  assert.equal(f.stats[0].gapMs,160);assert.equal(f.stats[0].underruns,1);
  f.send(0,[chunk(240)],false,'b');assert.equal(f.nodes.length,2);
  f.send(1,[],true,'b');assert.equal(f.nodes.length,3);
});

test('Breeze interruption retires all sources and ignores late chunks, callbacks and acknowledgements',async()=>{
  for(const type of ['listening','thinking','rendering','error','idle']){
    const {promise,resolve}=Promise.withResolvers(),f=phone({ack:promise});
    f.send(0,[chunk(240)]);f.send(1,[chunk(160)],true);
    const late=f.nodes[1].onended;
    f.handle({type,kind:'voice'},1);
    assert.ok(f.nodes.every(n=>n.stopAt===.005));
    assert.deepEqual(f.nodes[0].bus.ramp,[[1,0],[0,.005]]);
    assert.ok(!f.nodes[0].bus.off);
    f.send(0,[chunk(240)],false,'b');
    late();f.send(2,[],true);resolve({accepted:true});f.advance(.006);await tick();
    assert.ok(f.nodes[0].bus.off&&!f.nodes[2].bus.off);
    assert.deepEqual(f.events,[['began','a'],['began','b']]);
    assert.equal(f.env.playingId,'b');
  }
});

test('whole Breeze fades on interruption without a played ack, a suspended graph releases immediately',async()=>{
  const f=phone();
  f.handle({type:'speak',id:'whole',end:1,sound:chunk(240),breeze:true},1);await tick();
  f.advance(.12);
  f.handle({type:'listening'},1);
  const node=f.nodes[0];
  assert.deepEqual(node.bus.ramp,[[1,.12],[0,.125]]);
  assert.equal(node.stopAt,.125);
  f.advance(.25);await tick();
  assert.ok(node.off&&node.bus.off);
  assert.deepEqual(f.events,[['began','whole']]);

  const g=phone();
  g.send(0,[chunk(240)]);
  g.ctx.state='suspended';
  g.handle({type:'listening'},1);
  assert.ok(g.nodes[0].bus.off);
  assert.deepEqual(g.nodes[0].bus.ramp,[]);
});

test('a short local Irodori clause waits for its start ACK and stops on a broken model stream',async()=>{
  const m={type:'speak',id:'early',end:1,sound:chunk(240)};
  for(const accepted of [false,true]){
    const {promise,resolve}=Promise.withResolvers(),f=phone({ack:promise});
    f.env.localAsr=true;
    f.handle(m,1);await tick();f.advance(.26);await tick();
    assert.deepEqual(f.events,[['began','early']]);
    resolve({accepted});await tick();
    assert.deepEqual(f.events,[['began','early'],[accepted?'played':'skipped','early']]);
  }
  const f=phone();f.env.localAsr=true;
  f.handle(m,1);await tick();f.handle({type:'error',kind:'voice'},1);
  assert(f.nodes[0].stopped);
});

function japanesePhone(){
  const f=phone(),rows=[];
  f.env.liveLocal=false;f.env.localAsr=true;
  f.env.subtitles.phrase=(...args)=>rows.push(args);
  const clip={type:'speak',id:'head',end:10,sound:chunk(240),zh:'',captionPending:true};
  const subtitle={type:'subtitle',id:clip.id,zh:'明天一起去看海吧。'};
  return {...f,rows,clip,subtitle};
}

test('streamed local Japanese supports captions during playback and on a follow-up PCM clip',async()=>{
  for(const during of [true,false]){
    const f=japanesePhone();
    const first={type:'pcm',id:'head',end:10,offset:0,chunks:[chunk(320)],done:true,captionPending:true};
    f.handle(first,1);await tick();
    assert.deepEqual(f.rows,[]);
    if(during)f.handle(f.subtitle,1);
    f.advance(.36);await tick();
    assert.deepEqual(f.events,[['began','head'],['played','head']]);
    f.handle({...first,id:'tail',captionPending:false,subtitle:f.subtitle},1);
    f.handle(f.subtitle,1);
    assert.deepEqual(f.rows,[['head',f.subtitle.zh]]);
    assert.equal(f.env.playingId,'tail');
  }
});

test('a local Japanese clip opens one Chinese caption only after playback starts',async()=>{
  const f=japanesePhone();
  f.handle(f.clip,1);
  f.handle(f.subtitle,1); // Not yet decoded or played.
  await tick();
  assert.deepEqual(f.events,[['began','head']]);
  f.handle({...f.subtitle,id:'other'},1);
  f.handle({...f.subtitle,zh:' '},1);
  assert.deepEqual(f.rows,[]);
  f.handle(f.subtitle,1);
  f.handle(f.subtitle,1);
  assert.deepEqual(f.rows,[['head',f.subtitle.zh]]);
  assert.equal(f.env.playingId,'head');
  f.advance(.26);await tick();
  assert.deepEqual(f.events,[['began','head'],['played','head']]);
});

test('late captions survive a normal playback end and arrive once on a subtitle or the next packet',async()=>{
  for(const type of ['subtitle','idle','rendering','speak']){
    const f=japanesePhone();
    f.handle(f.clip,1);await tick();f.advance(.26);await tick();
    assert.deepEqual(f.rows,[]);
    const subtitle={id:f.clip.id,zh:f.subtitle.zh};
    const tail={...f.clip,id:'tail',captionPending:false,subtitle};
    f.handle(type==='subtitle'?f.subtitle:type==='speak'?tail:{type,subtitle},1);
    f.handle(f.subtitle,1);await tick();
    assert.deepEqual(f.rows,[['head',f.subtitle.zh]]);
    if(type==='speak')assert.equal(f.env.playingId,'tail');
  }
});

test('an interrupted, failed or replaced clip cannot append its caption to another turn',async()=>{
  for(const type of ['listening','error','thinking','hangup','speak']){
    const f=japanesePhone();
    f.handle(f.clip,1);await tick();
    if(type!=='listening'){f.advance(.26);await tick();}
    if(type==='hangup')f.env.stopReply();
    else if(type==='speak')f.handle({...f.clip,id:'next'},1);
    else f.handle({type,kind:'voice'},1);
    await tick();f.handle(f.subtitle,1);
    assert.deepEqual(f.rows,[]);
    if(type==='speak'){
      f.handle({...f.subtitle,id:'next',zh:'好呀。'},1);
      assert.deepEqual(f.rows,[['next','好呀。']]);
    }
  }
  const live=phone(),updates=[];
  live.env.subtitles.phrase=(...args)=>updates.push(args);
  live.handle({type:'subtitle',id:'direct',zh:'新的翻译。'},1);
  assert.deepEqual(updates,[['direct','新的翻译。',true]]);
});

test('whole Breeze discards stale playback and waits for began before reporting played',async()=>{
  const m={type:'speak',id:'whole',end:1,sound:chunk(240),breeze:true};
  for(const type of ['thinking','rendering','idle','error']){
    const f=phone();
    f.handle(m,1);await tick();
    f.handle({type,kind:'voice'},1);f.advance(.28);await tick();
    assert.ok(f.nodes[0].stopped&&f.nodes[0].bus.off);
    assert.deepEqual(f.events,[['began','whole']]);
  }
  const decoding=phone();
  decoding.handle(m,1);decoding.handle({type:'thinking'},1);await tick();
  assert.equal(decoding.nodes.length,0);
  for(const accepted of [false,true]){
    const {promise,resolve}=Promise.withResolvers(),f=phone({ack:promise});
    f.handle(m,1);await tick();f.advance(.26);await tick();
    assert.deepEqual(f.events,[['began','whole']]);
    resolve({accepted});await tick();
    assert.deepEqual(f.events,[['began','whole'],[accepted?'played':'skipped','whole']]);
    assert.ok(f.nodes[0].bus.off);
  }
});

test('Breeze delays playback when suspended and checks the topic again on resume',async()=>{
  for(const expire of [false,true]){
    const f=phone({state:'suspended'});
    f.env.liveCue={id:'topic',until:100};
    f.send(0,[chunk(240)],true);assert.ok(f.env.button);assert.equal(f.nodes.length,0);
    if(expire)f.expire();
    f.ctx.state='running';f.ctx.listener();
    assert.equal(f.env.button,false);
    f.advance(.3);await tick();
    if(expire)assert.equal(f.env.hint,'');
    assert.deepEqual(f.events,expire?[['skipped','a']]:[['began','a'],['played','a']]);
  }
});

test('Breeze resumes an existing audio timeline without replaying PCM or repeating began',async()=>{
  const f=phone();
  f.send(0,[chunk(240)]);f.advance(.15);
  f.ctx.state='suspended';f.ctx.listener();
  f.send(1,[chunk(160)],true);
  assert.ok(f.env.button);assert.equal(f.nodes.length,1);
  f.ctx.state='running';f.ctx.listener();
  assert.equal(f.env.button,false);assert.equal(f.nodes[1].at,.24+.016);
  f.advance(.42);await tick();
  assert.deepEqual(f.events,[['began','a'],['played','a']]);
  assert.equal(f.stats[0].underruns,0);
});

test('Breeze ignores a slow began acknowledgement if interrupted after draining',async()=>{
  const {promise,resolve}=Promise.withResolvers(),f=phone({ack:promise});
  f.send(0,[chunk(240)],true);f.advance(.3);
  f.handle({type:'listening'},1);
  resolve({accepted:true});await tick();
  assert.deepEqual(f.events,[['began','a']]);
  assert.ok(f.nodes[0].bus.off);
});

for(const streaming of [false,true]){
  test('hangup includes exactly the last drained, unconfirmed clip, PCM='+streaming,async()=>{
    for(const state of ['playing','cut','began in flight','played in flight','confirmed','rejected']){
      const f=phone(),late=Promise.withResolvers(),beacons=[];
      Object.assign(f.env,{control:'grant',redeemed:true,Blob,navigator:{
        sendBeacon(url,blob){assert.equal(url,'/api/end');beacons.push(blob);return true;}
      },async action({action}){
        if(action==='began'&&state==='began in flight'||action==='played'&&state==='played in flight')return late.promise;
        return {accepted:state!=='rejected'};
      }});
      if(streaming)f.send(0,[chunk(240)],true);
      else f.handle({type:'speak',id:'a',end:1,sound:chunk(240)},1);
      await tick();
      if(state==='cut')f.handle({type:'listening'},1);
      f.advance(state==='playing'?.1:.4);await tick();
      f.env.notifyStop();f.env.notifyStop();
      assert.equal(beacons.length,1);
      const sent=JSON.parse(await beacons[0].text());
      assert.deepEqual(sent,state.endsWith('in flight')?{control:'grant',played:'a'}:{control:'grant'},state);
      f.env.stopReply();f.env.serial++;late.resolve({accepted:true});await tick();
    }
  });
}

test('pet hangup releases devices immediately but waits for loopback to settle the final playback before closing',async()=>{
  const f=phone(),late=Promise.withResolvers(),closed=[],posts=[];
  Object.assign(f.env,{control:'grant',redeemed:true,desktop:true,started:0,countdown:0,fallback:'',actor:null,
    clearInterval(){},setTimeout(){},release(){closed.push('released');},removeHash(){},say(){},setMode(){},
    async action({action}){return action==='began'?{accepted:true}:null;},
    fetch(url,options){posts.push([url,options.keepalive,JSON.parse(options.body)]);return late.promise;}});
  f.env.window.AstraPet={state:m=>closed.push(m)};
  f.send(0,[chunk(240)],true);
  f.advance(.3);await tick();
  f.env.endCall();
  assert.deepEqual(closed,['released']);
  assert.deepEqual(posts,[['/api/end',true,{control:'grant',played:'a'}]]);
  late.resolve();await tick();
  assert.deepEqual(closed,['released','ended']);
});

test('Breeze starts a trimmed prefix without waiting for another frame; cleanup survives a retired source',()=>{
  const f=phone();
  f.send(0,[chunk(231)]);assert.equal(f.nodes.length,1);
  f.send(1,[chunk(80)]);
  f.nodes[0].stop=()=>{throw Error('retired')};
  f.handle({type:'idle'},1);
  f.advance(.006);
  assert.ok(f.nodes[1].stopped&&f.nodes[1].bus.off);
  assert.equal(f.ctx.listener,null);
  const closed=phone({state:'closed'});
  closed.send(0,[chunk(240)]);
  assert.deepEqual(closed.events,[['skipped','a']]);
  assert.ok(!closed.env.button);
});

test('Breeze skips invalid audio, holes and rejected began without committing playback',async()=>{
  for(const batch of [[2,[chunk(80)]],[1,['AA==']],[1,['#']],[1,[chunk(2001)]],[1,Array(300).fill(chunk(1))]]){
    const f=phone();
    f.send(0,[chunk(240)]);f.send(...batch);f.send(1,[],true);await tick();
    assert.deepEqual(f.events,[['began','a'],['skipped','a']]);
    assert.ok(f.nodes[0].stopped);
  }
  const f=phone({ack:{accepted:false}});
  f.send(0,[chunk(240)],true);f.advance(.4);await tick();
  assert.deepEqual(f.events,[['began','a'],['skipped','a']]);
});
