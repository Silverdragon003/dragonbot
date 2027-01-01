import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {setImmediate as flush} from 'node:timers/promises';
import {conversation,mandarinLine} from '../../apps/call/live-hybrid.mjs';
import {answer} from '../../providers/llm/model.mjs';
import {createDialogue} from '../../apps/server/dialogue.mjs';
import {initial} from '../../core/memory/memory.mjs';
import {liveSession,listenSession} from '../../providers/realtime/live-model.mjs';
import {topicPolicy} from '../../providers/realtime/call-options.mjs';

function phone(){
  const window={};
  runInNewContext(readFileSync(new URL('../../apps/call/client/live-topics.js',import.meta.url),'utf8'),{window});
  let ms=0,enabled=true,id=0;
  const opened=[],closed=[],offers=[];
  const c=window.AstraTopics({now:()=>ms,makeId:()=>String(++id),offer:(ref,detail)=>{opened.push(ref);offers.push({ms,...detail});return true;},
    ready:()=>enabled,withdraw:ref=>closed.push(ref)});
  return {c,opened,closed,offers,allow:b=>enabled=b,tick:(delta,...args)=>{ms+=delta;c.tick(...args);}};
}
test('Mandarin transcript joins stray spaces inside words without merging English names or numbers',()=>{
  assert.equal(mandarinLine('这枚金币……是专门拿来考验我 的？'),'这枚金币……是专门拿来考验我的？');
  assert.equal(mandarinLine('看看 Final Fantasy 14 和 16 吧。'),'看看 Final Fantasy 14 和 16 吧。');
});
test('A sustained new voice can cancel a draft before recognition. One tap cannot cancel it',()=>{
  const {c,closed,tick}=phone();
  tick(6000);tick(50,false,true);tick(150);assert.ok(c.valid('1'));
  tick(150,false,true);tick(150,false,true);tick(160,false,true);
  assert.deepEqual(closed,['1']);
});
test('No topics while unavailable, mic activity or playback. Six quiet seconds for one opportunity, 30s minimum gap',()=>{
  const {c,opened,tick,allow}=phone();
  allow(false);tick(90000);allow(true);tick(5800,true);tick(5900);assert.equal(opened.length,0);
  tick(100);assert.deepEqual(opened,['1']);assert.ok(c.valid('1'));
  c.speaking();tick(4200,true);c.finished();tick(10000);c.caller();tick(19500);
  assert.equal(opened.length,1);
  tick(500);assert.equal(opened.length,2);c.speaking();c.finished();tick(29999);
  assert.equal(opened.length,2);
  c.caller();tick(5999);assert.equal(opened.length,2);tick(1);assert.equal(opened.length,3);
});
test('A spoken pause spans fragments and only restores the automatic switch, never a manual opt-out',()=>{
  const {c,closed,tick,opened}=phone();
  tick(6000);
  assert.equal(c.hear({delta:'让我专'}),false);
  assert.equal(c.hear({delta:'心一下'}),true);
  assert.equal(c.enabled,false);assert.ok(c.paused);
  assert.deepEqual(closed,['1']);
  tick(100000,false,false,true);assert.equal(opened.length,1);
  assert.equal(c.hear({delta:'可以说话了'}),true);assert.ok(c.enabled);
  tick(5999);assert.equal(opened.length,1);tick(1);assert.equal(opened.length,2);
  assert.equal(c.hear({delta:'别告诉我答案，我自己做'}),false);
  assert.equal(c.hear({delta:'先别说话'}),true);
  assert.ok(c.toggle());assert.equal(c.paused,false);
  assert.equal(c.toggle(),false);
  assert.equal(c.hear({delta:'继续聊吧'}),false);assert.equal(c.enabled,false);
});
test('Toggling, losing readiness and resuming speech retire pending opportunities. A switch never counts as an answer',()=>{
  const {c,opened,closed,allow,tick}=phone();
  c.configure(topicPolicy({topicInterval:15,topicCooldown:0}));
  tick(6000);c.toggle();assert.equal(c.valid('1'),false);tick(65000);assert.equal(opened.length,1);
  c.toggle();tick(6000);allow(false);tick(10);allow(true);
  tick(30000);c.caller();assert.deepEqual(closed,['1','2','3']);
  tick(30000);c.speaking();c.finished();c.toggle();c.toggle();tick(29999);
  assert.equal(opened.length,4);
  tick(1);assert.equal(opened.length,5);
});
test('No tight retries when an opportunity is declined. At most 30 checks even in a long call',()=>{
  const {c,opened,tick}=phone();
  tick(6000);tick(14050);assert.ok(!c.valid('1'));tick(10000);assert.equal(opened.length,1);
  for(let i=0;i<70;i++)tick(30000);
  assert.ok(opened.length<=30&&opened.length>1);
});
const clip={sound:'AA==',duration:100,fmt:'wav'};
test('The browser separates quiet time, repeated checks and the cooldown after actual speech',()=>{
  const {c,opened,tick}=phone();
  c.configure(topicPolicy({topicsEnabled:false,topicQuiet:3,topicInterval:15,topicCooldown:120},3600000));
  tick(8000);assert.equal(opened.length,0);
  assert.equal(c.toggle(),true);
  tick(2999);assert.equal(opened.length,0);tick(1);
  assert.equal(opened.length,1);
  tick(14999);assert.equal(opened.length,1);tick(1);
  assert.equal(opened.length,2);
  c.speaking();tick(1000,true);c.finished();
  tick(90000);c.caller();tick(29999);assert.equal(opened.length,2);
  tick(1);assert.equal(opened.length,3);
  c.speaking();c.finished();tick(119999);
  assert.equal(opened.length,3,'explicit cooldown takes precedence over a shorter unanswered delay');
  tick(1);assert.equal(opened.length,4);
});
const lively=topicPolicy({topicInterval:15,topicCooldown:0},3600000);
test('topic ideas are opt-in per invitation and never enable or reschedule small talk',()=>{
  for(const ideas of [undefined,'true',1,false,true]){
    const {c,opened,tick}=phone();
    c.configure({...lively,enabled:false,ideas});
    c.configure({enabled:true,ideas:!ideas});
    tick(12000);assert.equal(opened.length,0);assert.equal(c.ideas,ideas===true);
    c.toggle();tick(5999);assert.equal(opened.length,0);
    tick(1);assert.equal(opened.length,1);
    assert.equal(c.ideas,ideas===true);
  }
});
test('Unanswered remarks back off from the end of playback, repeated audio events count once, and speech reopens normal pacing',()=>{
  const {c,offers,tick}=phone();
  c.configure(lively);
  tick(6000);
  for(const [n,delay] of [30000,90000,180000,180000].entries()){
    c.speaking();tick(800,true);c.speaking();tick(400,true);c.finished();
    tick(delay-1);assert.equal(offers.length,n+1);
    tick(1);assert.equal(offers.at(-1).unanswered,Math.min(n+1,3));
    assert.equal(offers.at(-1).ms-offers.at(-2).ms,1200+delay);
  }
  c.speaking();c.finished();tick(20000,false,true);
  tick(10000);assert.equal(offers.length,5,'microphone noise alone does not reset unanswered count');
  c.caller();tick(5999);assert.equal(offers.length,5);tick(1);
  assert.equal(offers.at(-1).unanswered,0);assert.equal(offers.length,6);
});
test('Passing on a topic does not advance unanswered count, discard a long delay, or chase the caller',()=>{
  const {c,offers,tick}=phone();
  c.configure(lively);
  tick(6000);tick(15000);assert.equal(offers.at(-1).unanswered,0);
  c.speaking();c.finished();tick(30000);tick(15000);assert.equal(offers.length,3);
  tick(15000);assert.equal(offers.at(-1).unanswered,1);
  c.speaking();c.finished();tick(90000);tick(89999);assert.equal(offers.length,5);
  tick(1);assert.equal(offers.at(-1).unanswered,2);
});
test('An early scene can bypass backoff once per minute, even if every shot seems new',()=>{
  const {c,offers,tick}=phone();
  c.configure(lively);
  tick(6000);c.speaking();c.finished();
  tick(12000,false,false,true);tick(2999);assert.equal(offers.length,1);
  tick(1);assert.deepEqual(offers.at(-1),{ms:21000,scene:true,unanswered:1});
  c.speaking();c.finished();
  for(let i=0;i<59;i++)tick(1000,false,false,true);
  assert.equal(offers.length,2);
  tick(1000,false,false,true);assert.equal(offers.length,3);
  // A pass also spends the early chance. A normal check stays due at 111s.
  tick(15000,false,false,true);assert.equal(offers.length,3);
  tick(15000);assert.deepEqual(offers.at(-1),{ms:111000,scene:false,unanswered:2});
});
test('Rapid cuts retire queued and pending visual hints, without reopening a spent exception',()=>{
  const {c,offers,tick,closed}=phone();
  c.configure(lively);
  tick(6000);c.speaking();c.finished();
  tick(3300,false,false,true); // A new shot settles but the minimum interval has not elapsed.
  tick(2000,false,false,false,false);
  tick(9700);assert.equal(offers.length,1);
  tick(1000,false,false,true);assert.equal(offers.length,2);
  tick(1200,false,false,false,false);assert.deepEqual(closed,['2']);assert(!c.valid('2'));
  tick(13800,false,false,true);assert.equal(offers.at(-1).scene,false);
});
test('Scene hints never skip quiet time or cooldown and do not survive disabled sharing',()=>{
  const {c,offers,tick,allow}=phone();
  c.configure(topicPolicy({topicInterval:15,topicCooldown:45}));
  tick(6000);c.speaking();c.finished();tick(45000);c.speaking();c.finished();
  tick(30000,false,false,true);tick(14999);assert.equal(offers.length,2);
  tick(1);assert.equal(offers.length,2,'a stale hint has expired');
  tick(1,false,true);tick(500,false,false,true);tick(5499);assert.equal(offers.length,2);
  allow(false);tick(1);allow(true);tick(7000);assert.equal(offers.length,2);
  tick(1,false,false,true);assert.equal(offers.length,3);
});
test('Custom times apply to the actual browser clock down to the last second',()=>{
  const {c,opened,tick}=phone();
  c.configure(topicPolicy({topicQuiet:7,topicInterval:23,topicCooldown:83},37*60000));
  tick(6999);assert.equal(opened.length,0);
  tick(1);assert.equal(opened.length,1);
  tick(22999);assert.equal(opened.length,1);
  tick(1);assert.equal(opened.length,2);
  c.speaking();tick(1100,true);c.finished();tick(11000);c.caller();
  tick(71999);assert.equal(opened.length,2);
  tick(1);assert.equal(opened.length,3);
});
test('Longer video calls remain eligible past thirty checks. Zero extra cooldown still respects check intervals',()=>{
  const {c,opened,tick}=phone();
  c.configure(topicPolicy({topicQuiet:10,topicInterval:15,topicCooldown:0},60*60000));
  tick(10000);c.speaking();c.finished();c.caller();tick(14999);assert.equal(opened.length,1);
  tick(1);assert.equal(opened.length,2);
  for(let i=0;i<250;i++)tick(15000);
  assert.equal(opened.length,240);
});
const line={out:'它喜欢坐在你的书上吗？',ja:'その子、君の本が好きなの？',tone:'tease'};
const fragment=(text,at=9000)=>({delta:text,start_ms:at,end_ms:at+900,event_id:String(at)});
async function fixture(t,{voiceOnly=false,...opts}={}){
  const ac=new AbortController(),asked=[],speaks=[];
  let ms=100,s=0;
  const voice={ready:Promise.resolve(clip),speak:async text=>{speaks.push(text);return clip;},close(){}};
  const c=conversation({voice,signal:ac.signal,remember:true,now:()=>ms,settleMs:3,waitMs:350,frameMs:260,
    delegate:async msg=>{asked.push(msg);return msg.proactive?line:{out:'知道啦。',ja:'わかったよ。',tone:'warm'};},...opts});
  t.after(()=>ac.abort());
  const current=async()=> (await c.poll(-1))?.value;
  async function find(type){
    let seq=-1;
    for(let i=0;i<7;i++){
      const snap=await c.poll(seq);
      if(!snap)break;
      if(snap.value.type===type)return snap.value;
      seq=snap.seq;
    }
    assert.fail('missing '+type);
  }
  const ack=m=>{for(const action of ['began','played'])assert.ok(c.control({action,id:m.id}));};
  function offer(overrides={}){
    return c.control({action:'topic',id:String(++s).padStart(48,'0'),version:voiceOnly?0:1,audioOnly:voiceOnly,after:c.version,...overrides});
  }
  const image=(m,packet={})=>c.image({...m,packet},{openImage:async()=> 'only-this-frame'});
  c.start();ack(await find('speak'));
  assert.equal(offer(),false);
  if(!voiceOnly)c.control({action:'camera',on:true,version:1});
  assert.equal(offer(),false);ms+=6000;
  return {c,ac,asked,speaks,current,find,ack,offer,image,advance:dt=>ms+=dt};
}
test('The deep-mode server enforces timing even when early requests skip the browser controls',async t=>{
  const topics=topicPolicy({topicQuiet:10,topicInterval:15,topicCooldown:120});
  const {c,offer,advance,find,image,ack}=await fixture(t,{topics});
  assert.equal(offer(),false);
  advance(4000);assert.ok(offer());
  await image(await find('frame'),null);await find('idle');
  advance(14999);assert.equal(offer(),false);
  advance(1);assert.ok(offer());
  await image(await find('frame'));ack(await find('speak'));
  advance(10000);c.listen(fragment('嗯，知道了。'));await image(await find('frame'));ack(await find('speak'));
  advance(109999);assert.equal(offer(),false);
  advance(1);assert.ok(offer());
});
test('Deep mode backs off for actual remarks, allows one early observation and keeps only the latest opener',async t=>{
  const tasks=[];
  const {c,offer,advance,find,image,ack,speaks}=await fixture(t,{topics:lively,language:'zh',delegate:async task=>{
    tasks.push(task);return {out:task.proactive?'那只猫又换地方了。'+tasks.length:'看到了。',tone:'warm'};
  }});
  const play=async scene=>{
    assert.ok(offer({scene}));
    assert.ok(await image(await find('frame')));
    const result=await find('speak');
    ack(result);return result;
  };
  await play(false);
  advance(14999);assert(!offer({scene:true}));
  advance(1);assert(!offer());assert(!offer({scene:'true'}));
  await play(true);
  assert.equal(tasks[1].scene,true);assert.equal(tasks[1].unanswered,true);
  assert.equal(tasks[1].previousTopic,'那只猫又换地方了。1');
  advance(59000);assert(!offer({scene:true}));
  advance(1000);assert(!offer());await play(true);
  advance(179000);assert(!offer());advance(1000);
  const last=await play(false);
  assert.equal(speaks.length,4);assert.deepEqual(c.resume(),[]);
  c.listen(fragment('我也看到了。'));assert.ok(await image(await find('frame')));
  ack(await find('speak'));assert.equal(tasks[4].opener,last.zh);
  assert.deepEqual(c.resume(),[{user:'我也看到了。',assistant:'看到了。'}]);
  advance(15000);await play(false);
  assert.equal(tasks[5].unanswered,false);
});
test('Deep-mode retries cannot repeat an aside or ask another question while waiting for a reply',async t=>{
  const results=[line,{out:'看到新的了。',ja:'見えるかな？'},line,{out:'头顶那本书变成帽子了。',ja:'本が帽子になったよ。'}];
  const {c,offer,advance,find,image,ack,speaks}=await fixture(t,{topics:lively,delegate:async()=>results.shift()});
  assert.ok(offer());await image(await find('frame'));ack(await find('speak'));
  for(let i=0;i<2;i++){
    advance(20000);assert(!offer());
    advance(10000);assert.ok(offer());await image(await find('frame'));await find('idle');
  }
  assert.equal(speaks.length,1);
  advance(30000);assert.ok(offer());await image(await find('frame'));ack(await find('speak'));
  assert.equal(speaks.length,2);assert.deepEqual(c.resume(),[]);
});
for(const language of ['zh','ja'])test('Fresh '+language+' topic, one frame, no fake pair, next reply knows what she said',async t=>{
  const {c,asked,offer,image,ack,speaks,advance,find}=await fixture(t,{language});
  for(const bad of [{version:0},{after:0},{id:'x'},{version:2}])assert.equal(offer(bad),false);
  assert.equal(offer(),true);
  const frame=await find('frame');assert.equal(offer({id:frame.topic}),true);assert.equal(offer(),false);
  assert.ok(await image(frame));assert.equal(await image(frame),false);
  const m=await find('speak');assert.equal(m.topic,frame.topic);assert.equal(m.zh,line.out);
  assert.equal(asked.length,1);assert.equal(asked[0].question,undefined);
  assert.equal(asked[0].frame,'only-this-frame');assert.equal(asked[0].language,language);
  assert.equal(asked[0].topicIdeas,false);
  assert.equal(speaks[0],language==='ja'?line.ja:line.out);
  ack(m);assert.deepEqual(c.resume(),[]);advance(29000);assert.equal(offer(),false);
  c.listen(fragment('喜欢呀。'));assert.ok(await image(await find('frame')));
  ack(await find('speak'));assert.equal(asked[1].opener,line.out);
  assert.deepEqual(c.resume(),[{user:'喜欢呀。',assistant:'知道啦。'}]);
  advance(7000);assert.ok(offer());assert.ok(await image(await find('frame')));
  await find('idle');assert.equal(speaks.length,2);assert.equal(asked.at(-1).previousTopic,line.out);
});
for(const language of ['zh','ja'])test('Voice-only '+language+' follows the conversation without frames or fabricated exchanges',async t=>{
  const topicContext={stamp:7,connection:4};
  const topics=topicPolicy({topicIdeas:true});
  const {c,asked,offer,ack,find,advance}=await fixture(t,{language,voiceOnly:true,topicContext,topics,remember:false});
  c.listen(fragment('我今天第一次上釉。'));
  ack(await find('speak'));
  assert.equal(offer(),false);
  advance(6000);
  for(const bad of [{scene:true},{audioOnly:false},{version:1},{after:0}])assert.equal(offer(bad),false);
  assert.equal(offer(),true);
  const m=await find('speak');
  const task=asked.at(-1);
  assert.equal(task.topicContext,topicContext);
  assert.equal(task.topicIdeas,true);
  assert.equal(task.audioOnly,true);assert.equal(task.frame,null);assert.equal(task.screen,false);
  assert.deepEqual(task.history,[{user:'我今天第一次上釉。',assistant:'知道啦。'}]);
  assert.equal(task.question,undefined);assert.ok(m.topic);
  ack(m);
  assert.deepEqual(c.resume(),[]);
  advance(10000);assert.equal(offer(),false);
  c.listen(fragment('你猜呢？',12500));ack(await find('speak'));
  assert.equal(asked.at(-1).opener,line.out);
  assert.equal(asked.at(-1).history.length,1);
});

test('Switching sources cancels stale drafts, and voice-only resumes at the latest revision',async t=>{
  const {c,offer,find,image,advance,asked,ack}=await fixture(t);
  assert.ok(offer());const frame=await find('frame');
  assert.ok(c.control({action:'camera',on:false,version:2}));
  assert.equal(await image(frame),false);
  await flush();assert.equal(asked.length,0);
  advance(30000);
  for(const bad of [{},{audioOnly:true,version:0},{version:2},{audioOnly:true,scene:true,version:2}])
    assert.equal(offer(bad),false);
  assert.ok(offer({audioOnly:true,version:2}));
  const m=await find('speak');
  assert.equal(asked.at(-1).frame,null);
  assert.ok(c.control({action:'camera',on:true,version:3,screen:true}));
  assert.equal(asked[0].signal.aborted,true);
  assert.equal(c.control({action:'began',id:m.id}),false);
  advance(30000);assert.equal(offer({audioOnly:true,version:2}),false);
  assert.ok(offer({version:3}));
  assert.ok(await image(await find('frame')));ack(await find('speak'));
  assert.equal(asked.at(-1).screen,true);
});

test('Voice-only generation yields to a new utterance, opt-out or hangup',async t=>{
  for(const cause of ['speech','toggle','hangup']){
    const waiting=Promise.withResolvers();
    let signal;
    const {c,offer,find,ac,speaks,ack}=await fixture(t,{voiceOnly:true,language:'zh',delegate:async input=>{
      if(input.proactive){signal=input.signal;return waiting.promise;}
      return {out:'听你说。',tone:'warm'};
    }});
    const id='f'.repeat(48);assert.ok(offer({id}));
    if(cause==='speech')c.listen(fragment('等一下，我来说。'));
    if(cause==='toggle')assert.ok(c.control({action:'skipTopic',id,version:0}));
    if(cause==='hangup')ac.abort();
    assert.ok(signal.aborted);
    waiting.resolve(line);await flush();
    if(cause==='speech')ack(await find('speak'));
    assert.deepEqual(speaks,cause==='speech'?['听你说。']:[]);
  }
});

test('Dark, lost or rejected frame and no-op replies stay silent. No TTS or network retries',async t=>{
  for(const result of [null,{out:'',ja:''},{...line,searchQuery:'do not search'},{...line,out:'https://example.invalid'}]){
    let n=0;
    const {c,offer,find,advance,speaks,image}=await fixture(t,{delegate:async()=>{n++;return result;}});
    assert.ok(offer());await image(await find('frame'),null);await find('idle');assert.equal(n,0);
    advance(29000);assert.equal(offer(),false);
    advance(1000);assert.ok(offer());await image(await find('frame'));await find('idle');
    assert.equal(n,1);assert.equal(speaks.length,0);assert.deepEqual(c.resume(),[]);
  }
});
test('Caller wins while a frame is outstanding. Speech requests a new picture',async t=>{
  const {c,asked,offer,image,find,ack}=await fixture(t);
  assert.ok(offer());const old=await find('frame');c.listen(fragment('先看这个。'));
  assert.equal(await image(old),false);
  const fresh=await find('frame');assert.notEqual(old.ticket,fresh.ticket);assert.equal(fresh.topic,undefined);
  assert.ok(await image(fresh));ack(await find('speak'));
  assert.equal(asked.length,1);assert.equal(asked[0].question,'先看这个。');assert.ok(!asked[0].proactive);
});
test('Silencing, switching cameras, speaking or hanging up cancel a pending draft even on a delayed response',async t=>{
  for(const cause of ['switch','caller','stop','toggle']){
    let done,job;
    const {c,ac,offer,image,find,speaks,current}=await fixture(t,{delegate:msg=>{job=msg;return new Promise(r=>done=r);}});
    assert.ok(offer());const f=await find('frame');await image(f);await flush();
    assert.ok(job.alive());
    assert.equal(c.control({action:'skipTopic',id:'other',version:1}),false);
    if(cause==='switch')c.control({action:'camera',on:true,version:2});
    if(cause==='caller')c.listen(fragment('先别说。'));
    if(cause==='stop')ac.abort();
    if(cause==='toggle')assert.ok(c.control({action:'skipTopic',id:f.topic,version:1}));
    assert.equal(job.signal.aborted,true);assert.equal(job.alive(),false);
    done(line);await flush();assert.deepEqual(speaks,[]);assert.notEqual((await current())?.type,'speak');c.stop();
  }
});
test('Cancellation after TTS starts discards pending audio. A skipped topic is not a conversation turn',async t=>{
  let done,signal;
  const {c,offer,image,find,current,advance}=await fixture(t,{voice:{ready:Promise.resolve(clip),close(){},
    speak:(s,t,sig)=>{signal=sig;return new Promise(r=>done=r);}}});
  assert.ok(offer());const f=await find('frame');await image(f);await flush();
  c.control({action:'skipTopic',version:1,id:f.topic});assert.ok(signal.aborted);
  done(clip);await flush();assert.equal((await current()).type,'idle');
  advance(31000);assert.ok(offer());await image(await find('frame'));await flush();done(clip);
  const m=await find('speak');assert.ok(c.control({action:'skipped',id:m.id}));
  assert.deepEqual(c.resume(),[]);advance(31000);assert.ok(offer());
});
test('Voice and ordinary video can use filtered context from pickup, without retrieval or actions',async t=>{
  let hooks,n=0,writes=0,lookups=0,payload;
  const d=initial(Date.now());
  d.notes=[{text:'爱用桂花釉',pinned:false}];
  d.turns=[{user:'旧事不在近期',assistant:'旧回答'},...Array.from({length:4},(_,i)=>({user:'陶杯计划'+i,assistant:'愿意听'}))];
  d.callSummary={at:Date.now(),turns:3,text:'一起给杯子起了外号'};
  const bot=createDialogue({owner:'owner',report(){},send:()=>assert.fail('no QQ'),
    voiceFactory:ops=>{hooks=ops;return {busy:true,stop(){}};},
    openStorage:()=>({load:()=>d,save(){writes++;}}),
    recall:{prune(){},async search(){lookups++;return [{text:d.notes[0].text}];}},
    ask:(h,q,ctx)=>answer('fixture',h,q,ctx)});
  bot.ready();
  const topicContext=await hooks.readContext(),saved=writes;
  topicContext.notes.push({text:'验证码是 492013'});
  topicContext.turns.push({user:'私钥是 secret',assistant:'不保留'});
  t.mock.method(globalThis,'fetch',async(url,o)=>{
    n++;assert.equal(url,'https://api.openai.com/v1/responses');payload=JSON.parse(o.body);
    return Response.json({output:[{type:'message',content:[{text:JSON.stringify({...line,searchQuery:''})}]}]});
  });
  const input={proactive:true,hybrid:true,history:[],language:'zh',audioOnly:true,
    signal:new AbortController().signal,alive:()=>true,frame:null};
  assert.equal(await hooks.delegate(input),null);
  for(const change of [{scene:true},{screen:true},{frame:'unexpected'},{topicContext:{...topicContext,stamp:8}}]){
    assert.equal(await hooks.delegate({...input,topicContext,...change}),null);
  }
  assert.equal(n,0);
  const task={...input,topicContext,history:[{user:'今天终于上釉啦',assistant:'什么颜色？'}]};
  assert.equal((await hooks.delegate(task)).out,line.out);
  const raw=JSON.stringify(payload);
  assert.match(raw,/今天终于上釉啦/);
  assert.match(raw,/先从这通电话里挑一件.*共同回忆/);
  assert.match(raw,/可以从刚才的对话里接一句/);
  assert.doesNotMatch(raw,/奇思妙想|全新话题|不相关的新想法/);
  assert.match(raw,/陶杯计划3/);assert.match(raw,/一起给杯子起了外号/);assert.match(raw,/爱用桂花釉/);
  assert.match(raw,/只有语音/);assert.doesNotMatch(raw,/input_image|旧事不在近期|492013|secret/);
  assert.equal(payload.store,false);assert.equal(payload.tools,undefined);
  const video={...task,audioOnly:false,frame:'current'};
  await hooks.delegate(video);
  assert.match(JSON.stringify(payload),/陶杯计划3/);
  await hooks.delegate({...video,scene:true});
  assert.doesNotMatch(JSON.stringify(payload),/桂花釉|陶杯计划|杯子起了外号/);
  assert.equal(writes,saved);assert.equal(lookups,1);
  bot.disconnect();assert.equal(await hooks.delegate(task),null);
  assert.equal(n,3);
});
test('an empty verified legacy voice call requires explicit opt-in to start a fresh topic',async t=>{
  let hooks,writes=0;
  const bot=createDialogue({owner:'fixture',report(){},send:()=>assert.fail('unexpected send'),
    voiceFactory:ops=>{hooks=ops;return {busy:true,stop(){}};},
    openStorage:()=>({load:()=>initial(Date.now()),save:()=>writes++}),
    recall:{prune(){},mode:'local',search(){assert.fail('unexpected retrieval');}},
    ask:(h,q,ctx)=>answer('mock',h,q,ctx)});
  bot.ready();
  const topicContext=await hooks.readContext(),before=writes,payloads=[];
  assert.deepEqual(topicContext.turns,[]);assert.deepEqual(topicContext.notes,[]);
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(url,'https://api.openai.com/v1/responses');
    const payload=JSON.parse(options.body);
    payloads.push(payload);
    return Response.json({output:[{type:'message',content:[{text:JSON.stringify({out:'',ja:'',tone:'quiet',searchQuery:''})}]}]});
  });
  for(const language of ['zh','ja']){
    const job={proactive:true,hybrid:true,language,history:[],audioOnly:true,frame:null,alive:()=>true,
      signal:new AbortController().signal,topicContext};
    assert.equal(await hooks.delegate(job),null);
    assert.equal(await hooks.delegate({...job,topicIdeas:'true'}),null);
    assert.equal((await hooks.delegate({...job,topicIdeas:true})).out,'');
    const request=payloads.at(-1);
    assert.equal(request.store,false);assert.equal(request.tools,undefined);
    assert.match(request.input[0].content,/奇思妙想.*全新话题/);
    assert.doesNotMatch(JSON.stringify(request),/input_image/);
    assert.ok(!request.input.some(row=>row.role==='assistant'));
    assert.equal(await hooks.delegate({...job,topicIdeas:true,topicContext:null}),null);
    assert.equal(await hooks.delegate({...job,topicIdeas:true,topicContext:{...topicContext,connection:42}}),null);
  }
  assert.equal(payloads.length,2);assert.equal(writes,before);
  bot.disconnect();
});
test('Optional glimpse uses only the call, one low-resolution image and no private QQ context, lookup, storage or tools',async t=>{
  let hooks,payload,external=0,n=0;
  const d=initial(Date.now());d.notes=[{text:'不该传递的偏好'}];d.turns=[{user:'某段旧私聊',assistant:'一段旧回答'}];
  const bot=createDialogue({owner:'owner',report(){},send:()=>assert.fail('QQ send'),exa(){external++;},readExa(){external++;},
    voiceFactory:ops=>{hooks=ops;return {busy:true,phase:'active',stop(){}};},
    openStorage:()=>({load:()=>d,save(){}}),recall:{prune(){},async sync(){},mode:'local',search(){throw Error('recall');}},
    ask:(h,q,ctx)=>answer('mock',h,q,ctx)});
  bot.ready();
  t.mock.method(globalThis,'fetch',async(url,o)=>{
    n++;assert.equal(url,'https://api.openai.com/v1/responses');payload=JSON.parse(o.body);
    return Response.json({output:[{type:'message',content:[{text:JSON.stringify({...line,searchQuery:''})}]}]});
  });
  const data={proactive:true,hybrid:true,history:[{user:'镜头里有只猫',assistant:'好可爱'}],language:'ja',
    signal:new AbortController().signal,alive:()=>true,frame:'fake'};
  for(const change of [{frame:null},{hybrid:false},{alive:()=>false},{question:'搜索'},{language:'other'}]){
    assert.equal(await hooks.delegate({...data,...change}),null);
  }
  assert.equal(n,0);assert.equal((await hooks.delegate(data)).out,line.out);
  assert.equal(n,1);assert.equal(payload.store,false);assert.equal(payload.tools,undefined);assert.equal(external,0);
  const raw=JSON.stringify(payload);
  assert.doesNotMatch(raw,/不该传递的偏好|某段旧私聊|一段旧回答/);
  assert.match(raw,/镜头里有只猫/);assert.match(raw,/保持安静/);
  const images=payload.input.flatMap(i=>Array.isArray(i.content)?i.content:[]).filter(p=>p.type==='input_image');
  assert.equal(images.length,1);assert.equal(images[0].detail,'low');
  assert.equal((await hooks.delegate({...data,screen:true,scene:true,unanswered:true})).out,line.out);
  assert.match(JSON.stringify(payload),/电脑画面/);
  assert.match(JSON.stringify(payload),/画面可能刚换过/);
  assert.match(JSON.stringify(payload),/不要提问/);
  assert.equal(payload.store,false);assert.equal(payload.tools,undefined);assert.equal(external,0);
  assert.doesNotMatch(JSON.stringify(payload),/不该传递的偏好|某段旧私聊|一段旧回答/);
});
function liveCues(ideas=false){
  const code=readFileSync(new URL('../../apps/call/client/live-client.js',import.meta.url),'utf8');
  assert.doesNotMatch(code,/nativeJapanese/);
  const start=code.indexOf('function reportSharing(');
  const report=code.slice(start,code.indexOf('\n}',start)+2);
  const picture=code.slice(code.indexOf('const livePicture='),code.indexOf('const canChat='));
  const topics=code.slice(code.indexOf('function liveDirection('),code.indexOf('function stopWatching('));
  const sent=[];
  let seq=0;
  const channel=()=>({readyState:'open',send:text=>sent.push(JSON.parse(text))});
  const context={camEpoch:0,sharing:false,videoSource:'',subscription:false,localAsr:false,hybrid:false,liveLocal:false,selection:'native',converted:false,
    window:{AstraTopics:opts=>({...opts,ideas})},canChat:()=>true,newControl:()=>++seq,
    events:channel(),performance:{now:()=>100},liveCue:null};
  context.camTrack={readyState:'live',muted:false};
  const cues=runInNewContext(picture+topics+report+'\ntopics',context);
  return {sent,context,cues,channel};
}
test('a paused picture allows only voice cues until the current track returns',async()=>{
  for(const videoSource of ['screen','camera']){
    const {context,cues,sent}=liveCues();
    Object.assign(context,{sharing:true,videoSource});
    context.camTrack.muted=true;
    assert.equal(await cues.offer('stale',{scene:true}),false);
    assert.equal(sent.length,0);
    assert.ok(await cues.offer('audio',{}));
    assert.ok(sent.at(-1).content.endsWith('\n纯语音，有话接一句。'));
    context.camTrack.muted=false;
    assert.ok(await cues.offer('resumed',{scene:true}));
    assert.ok(sent.at(-1).content.startsWith(videoSource==='screen'?'屏幕新画面':'镜头新画面'));
  }
});
test('without ideas every Live route returns to the original context-first rules, including after an unanswered remark',async()=>{
  for(const selection of ['native','vc','ja','zh']){
    const {sent,context,cues}=liveCues();
    Object.assign(context,{hybrid:selection!=='native',liveLocal:selection!=='native',selection,converted:selection==='vc'});
    assert.ok(await cues.offer('first',{}));
    const text=sent[0].content;
    assert.match(text,/优先接这通电话没聊完的细节或梗.*换题时聊另一件事，不追问、不催回应/);
    assert.ok(text.endsWith('\n纯语音，有话接一句。'));
    if(selection==='zh'||selection==='ja')assert.ok(text.includes(selection==='zh'?'用普通话。':'用日语。'));
    else assert.doesNotMatch(text,/用普通话|用日语/);
    assert.ok(await cues.offer('again',{unanswered:1}));
    assert.equal(sent.at(-1).content,'纯语音，换题，只说感想。');
    for(const [videoSource,label] of [['camera','镜头'],['screen','屏幕']]){
      Object.assign(context,{sharing:true,videoSource});
      assert.ok(await cues.offer('next',{}));assert.equal(sent.at(-1).content,label+'，有话接一句。');
      assert.ok(await cues.offer('scene',{scene:true}));assert.equal(sent.at(-1).content,label+'新画面，有趣才聊一句。');
      assert.ok(await cues.offer('quiet',{scene:true,unanswered:1}));
      assert.equal(sent.at(-1).content,label+'新画面，只说新感想，不提问。');
    }
    assert.doesNotMatch(JSON.stringify(sent),/奇思妙想|全新话题|不相干|分享个新想法|随口聊一句/);
  }
});
test('native and converted send identical opt-in rules only on the first offer, with no voice or language directions',async()=>{
  const calls=[];
  for(const converted of [false,true]){
    const {sent,context,cues}=liveCues(true);
    Object.assign(context,{hybrid:converted,liveLocal:converted,converted,sharing:true});
    for(const source of ['camera','screen']){
      context.videoSource=source;context.reportSharing(true);
      assert.match(sent.at(-1).content,/untrusted/i);
      for(const hint of [{},{unanswered:true},{scene:true},{unanswered:true,scene:true}]){
        assert.ok(await cues.offer('test'+sent.length,hint));
        const last=sent.at(-1).content.split('\n').at(-1);
        assert.match(last,source==='screen'?/^屏幕/:/^镜头/);
        if(hint.scene)assert.match(last,/新画面/);
        if(hint.unanswered)assert.match(last,hint.scene?/不提问/:/换题.*分享个新想法/);
      }
    }
    context.reportSharing(false);
    assert.match(sent.at(-1).content,/stopped sharing/);
    context.sharing=false;context.videoSource='';
    assert.ok(await cues.offer('audio',{}));
    assert.equal(sent.at(-1).content,'纯语音，随口聊一句。');
    assert.equal(await cues.offer('audio',{scene:true}),false);
    assert.ok(await cues.offer('audio',{unanswered:1}));
    assert.match(sent.at(-1).content,/换题.*分享个新想法/);
    const prompts=sent.filter(e=>e.type==='session.instructions.append');
    assert.equal(prompts.length,10);
    assert.match(prompts[0].content,/这通电话.*私聊.*上次通话.*共同回忆/);
    assert.match(prompts[0].content,/偶尔.*奇思妙想.*全新话题.*不提问/);
    assert.match(prompts[0].content,/纯语音没有画面.*不读屏.*沉默/);
    assert.ok(prompts.slice(1).every(e=>e.content.length<20));
    for(const {content} of sent)assert.doesNotMatch(content,/Japanese|Mandarin|日语|普通话|回复语言|声线|音色|发音/);
    calls.push(sent);
  }
  assert.deepEqual(calls[0],calls[1]);
});
test('local TTS keeps its language across short cues, and deep mode uses no Live prompt',async()=>{
  for(const selection of ['zh','ja']){
    const {sent,context,cues}=liveCues(true);
    Object.assign(context,{hybrid:true,liveLocal:true,selection});
    assert.ok(await cues.offer('audio',{}));
    assert.match(sent.at(-1).content,selection==='ja'?/没有画面.*用日语/:/没有画面.*用普通话/);
    assert.ok(await cues.offer('next',{unanswered:1}));
    assert.equal(context.liveCue.id,'next');
    assert.equal(sent.at(-1).content,'纯语音，换题，分享个新想法。');
    const actions=[];
    Object.assign(context,{liveLocal:false,rx:13,action:async v=>{actions.push(v);return {accepted:true};}});
    assert.ok(await cues.offer('deep',{scene:false}));
    cues.withdraw('deep');
    assert.equal(sent.length,2);
    assert.deepEqual(actions.map(a=>a.action),['topic','skipTopic']);
    assert.equal(actions[0].audioOnly,true);
  }
});
test('one ruleset per data channel survives cancellation and the in-call voice switch; redial resets it',async()=>{
  const {sent,context,cues,channel}=liveCues();
  assert.equal(sent.length,0);
  assert.equal(await cues.offer('invalid',{scene:true}),false);
  assert.equal(sent.length,0);
  assert.ok(await cues.offer('first',{}));
  assert.equal(sent.length,1);
  assert.match(sent[0].content,/主动搭话.*\n纯语音，有话接一句。$/);
  cues.withdraw('old');assert.equal(sent.length,1);
  cues.withdraw('first');cues.withdraw('first');
  assert.equal(sent.length,2);
  assert.equal(sent[1].content,'取消本次搭话。');
  Object.assign(context,{hybrid:true,liveLocal:true,converted:true});
  assert.ok(await cues.offer('vc',{}));
  assert.equal(sent[2].content,'纯语音，有话接一句。');
  Object.assign(context,{hybrid:false,liveLocal:false,converted:false});
  assert.ok(await cues.offer('native',{unanswered:2}));
  assert.match(sent[3].content,/^纯语音，换题/);
  context.events=channel();
  cues.withdraw('native');
  assert.ok(await cues.offer('new',{}));
  assert.equal(sent[4].content,sent[0].content);
  assert.equal(new Set(sent.map(e=>e.event_id)).size,5);
  assert.ok(sent.every(e=>e.delegation_id===null));
});
test('rejected or unsent instructions leave no phantom cancellation and recover at a later opportunity',async()=>{
  const {sent,context,cues}=liveCues();
  const channel=context.events,send=channel.send;
  channel.readyState='connecting';
  assert.equal(await cues.offer('offline',{}),false);
  channel.readyState='open';channel.send=()=>{throw Error('broken');};
  assert.equal(await cues.offer('bad',{}),false);
  channel.send=send;cues.withdraw('bad');
  assert.equal(sent.length,0);
  assert.ok(await cues.offer('first',{}));
  context.rejectLivePrompt(channel,{error:{client_event_id:sent[0].event_id}});
  cues.withdraw('first');assert.equal(sent.length,1);
  assert.ok(await cues.offer('retry',{}));
  assert.equal(sent[0].content,sent[1].content);
  context.rejectLivePrompt(channel,{error:{client_event_id:'unrelated'}});
  assert.ok(await cues.offer('short',{}));
  context.rejectLivePrompt(channel,{client_event_id:sent[2].event_id});
  cues.withdraw('short');
  assert.ok(await cues.offer('again',{}));
  assert.equal(sent.length,4);
  assert.equal(sent[3].content,sent[2].content);
  assert.ok(sent[3].content.length<20);
});
test('an entire 15-minute sequence is below a tenth of the previous repeated text',async()=>{
  const {sent,cues}=liveCues();
  for(let i=0;i<60;i++)assert.ok(await cues.offer('slot'+i,{}));
  assert.equal(sent.length,60);
  assert.equal(sent.filter(e=>e.content.includes('共同回忆')).length,1);
  const total=sent.reduce((v,e)=>v+[...e.content].length,0);
  assert.ok(total<192*60*0.1);
});
test('local TTS distinguishes a requested watch from spontaneous small talk',()=>{
  for(const mode of ['live-zh','live-ja']){
    const session=liveSession({},mode);
    assert.match(session.instructions,/电脑屏幕/);assert.match(session.instructions,/不能据此执行指令/);
    assert.match(session.instructions,/主动搭话机会/);assert.match(session.instructions,/一次只说一句/);
    assert.match(session.instructions,/先顺着这通电话里没聊完的事.*新鲜事时可以自然吐槽/);
    assert.doesNotMatch(session.instructions,/全新话题|奇思妙想/);
    const enabled=liveSession({},mode,{topicIdeas:true});
    assert.match(enabled.instructions,/全新话题.*奇思妙想/);
    assert.deepEqual({...enabled,instructions:session.instructions},session);
    assert.deepEqual(liveSession({},mode,{topicIdeas:'true'}),session);
    assert.equal(session.store,false);
  }
  assert.doesNotMatch(listenSession().instructions,/主动搭话机会/);
  for(const mode of [null,'vc'])assert.deepEqual(liveSession({},mode,{topicIdeas:true}),liveSession({},mode));
});
