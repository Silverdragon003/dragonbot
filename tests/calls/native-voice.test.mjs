import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {createDialogue} from '../../apps/server/dialogue.mjs';
import {initial} from '../../core/memory/memory.mjs';
import {liveSession,connectLive,voiceModel} from '../../providers/realtime/live-model.mjs';
import {canUseVoice,callVoice,voiceKey} from '../../providers/realtime/voice-settings.mjs';
import {nativeStudio} from '../../providers/realtime/native-studio.mjs';
import {stockCatalog,tuningDefaults,parseTuning,designSpec,makeVoice,nativeOutput,nativeMenu,
  adjustGain,personalVoices} from '../../providers/realtime/native-voice.mjs';
import {previewSession,liveClip,convertClip,createNativePreview} from '../../providers/realtime/native-preview.mjs';

const tuning={gain:6,eagerness:'high',pace:1,pitch:-2,tone:'calm',style:'温柔地说，稍带笑意'};
const choice='shida',text='你好呀，今天过得怎么样？';
const context={nativeVoice:choice,nativeTuning:tuning};
const rvc={rvcModel:'model',rvcIndex:'none',rvcIndexRate:0,rvcPitch:-3};
const selection={weights:'one.pth',index:'',rate:0,pitch:-3};
const req={action:'preview',request:1,mode:'native',choice,tuning,text,confirmed:false};
const pcm=(frames=12,value=1000)=>Buffer.alloc(frames*1920,Buffer.from([value&255,(value>>8)&255]));
const readAudio=v=>Buffer.from(v.sound,'base64');
const record={key:'v0123456789abcdea',id:'voice_fixture1234',name:'示例声音',prompt:'独立音色描述',script:'测试片段'};
const controller=()=>new AbortController();

test('Live catalog includes every documented name and preserves old profiles',()=>{
  const ids='aabha alloy ash ballad beacon bailin bossa brise calandria cedar cinder compas coral delta destello echo flitz gleam halo harema hornero juni lino luciernaga marin meridian nader nira noeul nuri orkun pearl quartz ripple sage sandeul senda shida shimmer sillage stone tanyang tempo verse vesper willow yaz yomna'.split(' ');
  assert.deepEqual(stockCatalog.map(e=>e.key).sort(),ids.sort());
  assert.equal(new Set(ids).size,48);
  for(const e of stockCatalog){
    assert.equal(canUseVoice(e.key),true);
    assert.equal(voiceKey(e.name.toLowerCase()),e.key);
    assert.equal(nativeOutput(callVoice({voiceChoice:e.key})).audio.output.voice,e.key);
  }
  assert.equal(canUseVoice('__proto__'),false);
  assert.deepEqual(nativeOutput({}),{audio:{output:{voice:'marin'}}});
  assert.deepEqual(nativeOutput({designed:{id:'legacy'}}),{audio:{output:{voice:{id:'legacy'}}}});
  assert.equal(nativeMenu({nativeLibrary:[record]},[{key:'sugar'}]).choices.length,50);
  assert.equal(personalVoices({nativeLibrary:[{...record,id:'wrong'}]}).length,0);
});

test('voice tuning validates every field and leaves Chinese and Japanese TTS intact',()=>{
  for(const key of ['gain','pace','pitch','tone','style','eagerness']){
    assert.equal(parseTuning({...tuning,[key]:null}),null);
  }
  for(const patch of [{gain:13},{gain:-13},{gain:1.1},{pace:-3},{pitch:3},{tone:'constructor'},
    {style:' '.repeat(481)},{style:'password\u0000'},{style:'sk-'+'q'.repeat(28)},{extra:true},{eagerness:'very_high'}]){
    assert.equal(parseTuning({...tuning,...patch}),null);
  }
  const config=liveSession(context);
  assert.deepEqual(config.audio.output,{voice:choice,gain_db:6});
  assert.equal(config.speech_eagerness,'high');
  for(const str of [tuning.style,'稍快','低沉','沉稳'])assert.ok(config.instructions.includes(str));
  for(const kind of ['live-ja','live-zh']){
    const speech=liveSession(context,kind);
    assert.ok(!speech.instructions.includes(tuning.style));
    assert.ok(!('speech_eagerness' in speech)&&!('gain_db' in speech.audio.output));
  }
  const clip=previewSession({...context,turns:[{user:'PRIVATE'}],notes:['PRIVATE'],time:'PRIVATE'},text);
  assert.equal(clip.store,false);
  assert.equal(clip.model,voiceModel);
  assert.deepEqual(clip.audio,{output:{voice:choice},format:{type:'audio/pcm',rate:24000}});
  assert.equal(clip.speech_eagerness,'high');
  assert.equal(clip.input.length,1);
  assert.ok(clip.instructions.includes(text)&&clip.instructions.includes(tuning.style));
  assert.doesNotMatch(JSON.stringify(clip),/PRIVATE|gain_db|Astra|上下文/);
});

test('gain is local to cached preview PCM, preserves the original and limits peaks',()=>{
  const raw=pcm();
  assert.strictEqual(adjustGain(raw,0),raw);
  assert.equal(adjustGain(raw,-6).readInt16LE(),501);
  assert.equal(adjustGain(raw,6).readInt16LE(),1995);
  assert.equal(raw.readInt16LE(),1000);
  for(const extreme of [32767,-32768]){
    const loud=adjustGain(pcm(1,extreme),12);
    assert.equal(Math.sign(loud.readInt16LE()),Math.sign(extreme));
    assert.ok(Math.abs(loud.readInt16LE())>=32000);
  }
});

test('a real call only falls back to local gain on a specific pre-session rejection',async()=>{
  let socket;
  class Socket extends EventEmitter{
    constructor(){super();socket=this;this.readyState=1;queueMicrotask(()=>this.emit('open'));}
    send(s){if(JSON.parse(s).type==='session.close')this.emit('message',JSON.stringify({type:'session.closed'}));}
    close(){}
  }
  const packets=[],converted=[];
  const opts={key:'offline',sdp:'sample',context,signal:controller().signal,Socket,onClosed(){},reactions:true,
    getConversion:()=>({audio:e=>converted.push(Buffer.from(e.delta,'base64'))})};
  const call=await connectLive({...opts,fetcher:async(_,init)=>{
    packets.push(JSON.parse(init.body).session);
    return packets.length===1?Response.json({error:{code:'unknown_parameter',param:'session.audio.output.gain_db'}},{status:400}):
      Response.json({session:{id:'sample'},transport:{sdp:'answer'}});
  }});
  assert.equal(packets.length,2);
  assert.equal(packets[0].audio.output.gain_db,6);
  assert.deepEqual(packets[1].audio.output,{voice:choice});
  assert.deepEqual(packets[0].triggers,packets[1].triggers);
  assert.equal(call.localGain,6);
  socket.emit('message',JSON.stringify({type:'session.output_audio.delta',delta:pcm(1).toString('base64')}));
  assert.equal(converted[0].readInt16LE(),1995);
  call.close();
  let count=0;
  await assert.rejects(connectLive({...opts,fetcher:async()=>{count++;throw Error('timeout');}}));
  assert.equal(count,1);
});

test('personal voices link offline and create only via the explicit fixed OpenAI endpoint',async()=>{
  assert.equal(designSpec({action:'link',name:'x',voiceId:'bogus'}),null);
  assert.equal(designSpec({action:'create',name:'x',prompt:' ',script:''}),null);
  assert.equal(designSpec({action:'create',name:'x',prompt:'sk-'+'f'.repeat(26),script:''}),null);
  const c=controller(),spec=designSpec({...record,action:'create'});
  assert.deepEqual(spec,{name:record.name,prompt:record.prompt,script:record.script});
  const result=await makeVoice(spec,'fixture',c.signal,async(url,opts)=>{
    assert.equal(url,'https://api.openai.com/v1/audio/voices');
    assert.equal(opts.headers.Authorization,'Bearer fixture');
    assert.equal(opts.redirect,'error');
    assert.equal(opts.method,'POST');
    assert.deepEqual(JSON.parse(opts.body),{type:'prompt',name:spec.name,prompt:spec.prompt,script_hint:spec.script});
    return Response.json({type:'prompt',id:record.id});
  });
  assert.equal(result.result,'ok');
  assert.match(result.record.key,/^v[a-f0-9]{16}$/);
  assert.equal(result.record.id,record.id);
  const linked=await makeVoice(designSpec({action:'link',voiceId:record.id,name:'关联'}),'',c.signal,()=>assert.fail('network'));
  assert.equal(linked.record.id,record.id);
  assert.equal((await makeVoice(spec,'',c.signal)).result,'noKey');
  for(const [status,reason] of [[400,'design'],[401,'auth'],[403,'denied'],[429,'limit'],[500,'network']]){
    const response=await makeVoice(spec,'fixture',c.signal,async()=>new Response('hidden',{status}));
    assert.deepEqual(response,{result:reason});
  }
});

test('the editor saves per companion, keeps project IDs private and never messages QQ',async()=>{
  let db=initial(Date.now()),real,bot;
  const events=[],menus=[];
  function start(){
    bot=createDialogue({owner:'local',ask:()=>assert.fail('model'),send:()=>assert.fail('QQ'),
      report:(name,event)=>events.push([name,event]),onNativeMenu:v=>menus.push(v),
      voiceFactory:cfg=>{real=cfg;return {stop(){},phase:'idle'};},
      openStorage:()=>({load:()=>structuredClone(db),save:v=>{db=structuredClone(v);}}),
      recall:{mode:'fixture',prune(){},search:async()=>[]}});
    bot.localReady();
  }
  start();
  assert.deepEqual(menus.at(-1).tuning,tuningDefaults);
  assert.equal(bot.editNative('add',record),'ok');
  assert.equal(bot.nativeSetup().choice,record.key);
  assert.equal(bot.editNative('save',tuning),'ok');
  const old=await real.readContext();
  assert.deepEqual(old.designed,{id:record.id});
  assert.deepEqual(old.nativeTuning,tuning);
  assert.equal(bot.configure('voiceChoice','vesper'),'ok');
  assert.equal(bot.configure('voiceChoice',record.id),'invalid');
  assert.equal(bot.configure('voiceChoice',record.key),'ok');
  assert.equal(physicalId(old),record.id);
  bot.disconnect();start();
  assert.equal(bot.nativeSetup().choice,record.key);
  assert.deepEqual(menus.at(-1).tuning,tuning);
  assert.equal(physicalId(await real.readContext()),record.id);
  assert.equal(bot.editNative('remove',record.key),'ok');
  assert.equal(bot.nativeSetup().choice,'marin');
  assert.deepEqual(bot.nativeSetup().personal,[]);
  for(const s of [record.id,record.prompt,record.script])assert.ok(!JSON.stringify([events,menus]).includes(s));
  assert.ok(!JSON.stringify(events).includes(tuning.style));
  assert.equal(physicalId(old),record.id);
  bot.disconnect();
  function physicalId(value){return liveSession(value).audio.output.voice.id;}
});

test('a cache miss needs consent, RVC reuses raw PCM, a fresh performance invalidates old conversions',async()=>{
  let invoices=0,workers=0;
  const stages=[];
  const player=createNativePreview({key:'fake',available:()=>true,progress:(n,s)=>stages.push([n,s]),
    live:async()=>pcm(12,1000*(++invoices)),convert:async(input,sel)=>{
      workers++;return pcm(24,input.readInt16LE()+sel.pitch);
    }});
  const plain={...context,nativeTuning:tuningDefaults};
  const vc={...req,mode:'vc'};
  assert.deepEqual(await player.play(req,plain),{result:'confirm'});
  assert.deepEqual(await player.play(vc,plain,selection),{result:'confirm'});
  assert.equal(invoices,0);assert.equal(workers,0);assert.deepEqual(stages,[]);
  const original=await player.play({...req,confirmed:true},plain);
  assert.equal(original.cached,false);
  assert.equal(original.duration,480);
  assert.equal(readAudio(original).readUInt32LE(24),24000);
  assert.equal(readAudio(original).subarray(0,4).toString(),'RIFF');
  assert.equal((await player.play(req,plain)).sound,original.sound);
  const boosted=await player.play(req,{...plain,nativeTuning:{...tuningDefaults,gain:6}});
  assert.equal(boosted.cached,true);
  assert.equal(readAudio(boosted).readInt16LE(44),1995);
  const pitch=await player.play(vc,plain,selection);
  assert.equal(pitch.cached,true);
  assert.equal(readAudio(pitch).readUInt32LE(24),48000);
  assert.equal(readAudio(pitch).readInt16LE(44),997);
  assert.equal((await player.play(vc,plain,selection)).sound,pitch.sound);
  assert.equal(workers,1);
  const alt=await player.play(vc,plain,{...selection,pitch:3});
  assert.notEqual(alt.sound,pitch.sound);
  assert.equal(workers,2);
  assert.equal(invoices,1);
  for(const [change,settings] of [[{text:'换台词'},plain],[{},context],[{},{nativeVoice:'marin'}]]){
    assert.equal((await player.play({...req,...change},settings)).result,'confirm');
  }
  for(let i=0;i<6;i++)await player.play({...req,confirmed:true,text:text+i},plain);
  assert.deepEqual(await player.play(vc,plain,selection),{result:'confirm'});
  const newer=await player.play({...vc,confirmed:true},plain,selection);
  assert.equal(newer.cached,false);assert.notEqual(newer.sound,pitch.sound);
  player.refresh();
  assert.equal((await player.play(vc,plain,selection)).cached,true);
  assert.equal(workers,4);
  assert.equal(invoices,8);
  player.close();
  assert.equal((await player.play(req,plain)).result,'confirm');
});

test('explicit regeneration requires its own confirmation and keeps the last clip on failure',async()=>{
  let calls=0;
  const preview=createNativePreview({key:'offline',live:async()=>{
    if(++calls===2)throw Error('offline');
    return pcm(10,100*calls);
  }});
  const old=await preview.play({...req,confirmed:true},context);
  const fresh={...req,fresh:true};
  assert.deepEqual(await preview.play(fresh,context),{result:'confirm'});
  assert.equal(calls,1);
  assert.deepEqual(await preview.play({...fresh,confirmed:true},context),{result:'network'});
  assert.equal((await preview.play(req,context)).sound,old.sound);
  const newVoice=await preview.play({...fresh,confirmed:true},context);
  assert.notEqual(newVoice.sound,old.sound);
  assert.equal((await preview.play(req,context)).sound,newVoice.sound);
  assert.equal(calls,3);
  preview.close();
});

test('cancelled, stale or invalid requests cannot start another session or silently use dry audio',async()=>{
  let calls=0,ready=false;
  const player=createNativePreview({key:'fixture',available:()=>ready,live:async(_,s,signal)=>{
    if(++calls===1)return new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(Error('stopped'))));
    return pcm();
  },convert:()=>{throw Error('failed');}});
  let calling=false;
  const desk=nativeStudio({dialogue:{nativeSetup:()=>({choice,context,selection,rvc,personal:[]})},
    calling:()=>calling,previews:player});
  const approved={...req,confirmed:true},vc={...approved,mode:'vc',rvc};
  assert.equal((await desk.handle({...vc,rvc:{...rvc,rvcPitch:7}})).result,'changed');
  assert.equal((await desk.handle({...req,choice:'marin'})).result,'changed');
  assert.equal((await desk.handle(vc)).result,'rvcMissing');
  for(const bad of ['','x\ny','sk-'+'f'.repeat(30),'x'.repeat(81),{},'电话 12345678']){
    assert.equal((await desk.handle({...approved,text:bad})).result,'invalid');
  }
  calling=true;assert.equal((await desk.handle(approved)).result,'busy');
  calling=false;assert.equal(calls,0);
  const pending=desk.handle(approved);
  assert.equal((await desk.handle(approved)).result,'busy');
  desk.cancel();
  assert.equal((await pending).result,'cancelled');
  assert.equal((await desk.handle(req)).result,'confirm');
  ready=true;
  assert.deepEqual(await desk.handle(vc),{result:'conversion'});
  assert.equal((await desk.handle(req)).cached,true);
  assert.equal(calls,2);
  desk.close();
  assert.equal((await desk.handle(approved)).result,'invalid');
});

test('a design request never auto-plays or re-creates a voice after a storage failure',async()=>{
  const item={action:'create',name:record.name,prompt:record.prompt,script:'',request:1};
  let count=0;
  const desk=nativeStudio({calling:()=>false,dialogue:{nativeSetup:()=>({personal:[]}),editNative:()=> 'storage'},
    design:async()=>{count++;return {result:'ok',record};}});
  assert.equal((await desk.handle(item)).result,'invalid');
  assert.equal(count,0);
  assert.deepEqual(await desk.handle({...item,confirmed:true}),{result:'storage',recovery:record.id});
  assert.equal(count,1);desk.close();
});

test('a primary WebSocket plays one fixed line over silence and closes once without waiting for an audio-done event',async()=>{
  const sent=[],session=previewSession(context,text);
  let transport;
  class Socket extends EventEmitter{
    constructor(url,opts){
      super();transport=this;this.readyState=1;
      assert.equal(url,'wss://api.openai.com/v1/live/sessions');
      assert.equal(opts.headers.Authorization,'Bearer stub');
      assert.equal(opts.followRedirects,false);
    }
    event(type,delta){this.emit('message',JSON.stringify({type,delta}));}
    send(data){sent.push(JSON.parse(data));}
    close(){this.readyState=3;this.emit('close');}
    terminate(){this.close();}
  }
  const clip=liveClip('stub',session,controller().signal,{Socket});
  transport.emit('open');transport.event('session.started');
  assert.deepEqual(sent[0],{type:'session.start',session});
  assert.deepEqual(sent[1],{type:'session.input_audio.append',audio:Buffer.alloc(1920).toString('base64')});
  const push=data=>transport.event('session.output_audio.delta',data.toString('base64'));
  push(pcm(10,0));push(pcm(16));transport.event('session.output_transcript.delta',text);
  push(pcm(30,0));
  const audio=await clip;
  assert.equal(audio.length,(4+16+6)*1920);
  assert.equal(sent.at(-1).type,'session.close');
  transport.event('session.closed');
  assert.equal(transport.readyState,3);
  for(const reason of ['cancelled','auth','limit','network','silent','voice']){
    const ctl=controller(),pending=liveClip('stub',session,ctl.signal,{Socket});
    transport.emit('open');transport.event('session.started');
    if(reason==='cancelled')ctl.abort();
    else if(reason==='network')push(Buffer.alloc(3));
    else if(reason==='silent')transport.event('session.closed');
    else transport.emit('message',JSON.stringify({type:'error',error:{code:{auth:'invalid_api_key',limit:'rate_limit',voice:'invalid_voice'}[reason]}}));
    await assert.rejects(pending,e=>e.reason===reason);
    transport.event('session.closed');
  }
});

test('the conversion feeder uses real-call 40ms frames, one reset, 80ms lookahead and cleans up on failure',async()=>{
  const raw=pcm(52),ctl=controller();
  let closed=0,n=0,deliver;
  const converted=await convertClip(raw,selection,ctl.signal,opts=>{
    assert.equal(opts.preview,true);assert.deepEqual(opts.selection,selection);
    return {ready:Promise.resolve(),listen(fn){deliver=fn;},close(){closed++;},feed(frame,reset,final,dry){
      n++;
      assert.equal(frame.length,1920);assert.equal(reset,n===1);assert.equal(final,n===54);assert.equal(dry,false);
      assert.equal(frame.some(Boolean),n<=52);
      if(n>2)queueMicrotask(()=>deliver(pcm(2,2600).toString('base64'),false));
      return true;
    }};
  });
  assert.equal(converted.length,raw.length*2);
  assert.equal(n,54);assert.equal(closed,1);
  for(const original of [true,false]){
    await assert.rejects(convertClip(pcm(8),selection,ctl.signal,()=>({
      ready:Promise.resolve(),listen(fn){deliver=fn;},close(){closed++;},
      feed(){deliver(pcm(2,0).toString('base64'),original);return true;}
    })),err=>err.reason==='conversion');
  }
  assert.equal(closed,3);
});
