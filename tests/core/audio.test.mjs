import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as tick} from 'node:timers/promises';
import {createVoiceContract,voiceCaps} from '../../core/audio/voice-contract.mjs';
import {sessionBudget,topicPolicy,sightPolicy} from '../../core/sessions/call-options.mjs';
import {liveInput,estimatedInput} from '../../core/sessions/live-context.mjs';
import {conversation} from '../../core/sessions/live-hybrid.mjs';
import {liveConversation} from '../../core/sessions/live-japanese.mjs';
import {conversionSession} from '../../core/sessions/live-vc.mjs';

// No desktop, transport or worker implementation is imported into these tests.
const event=(n,delta)=>({event_id:'f'+n,delta,start_ms:n*500,end_ms:n*500+250});
const clip={kind:'clip',bytes:Buffer.from('sample'),mime:'audio/wav',durationMs:740};
function voice(spoken=[]){
  return {capabilities:voiceCaps({streaming:true,tones:['bright','soft']}),
    async *synthesize(job,mode){
      spoken.push(job);
      if(mode==='clip')yield clip;
      else{
        yield {kind:'pcm',index:0,bytes:Buffer.alloc(12000)};
        yield {kind:'done',totalSamples:6000};
      }
    }};
}
const receipt=(call,packet,action)=>call.control({id:packet.id,action});

test('speech state belongs to the host and the lease, even when two hosts share an identity token',async()=>{
  const first=createVoiceContract(),second=createVoiceContract();
  const owner={},gate=Promise.withResolvers(),seen=[];
  const paused=first.bindVoice({async *synthesize(){await gate.promise;yield clip;}},owner);
  const queued=first.bindVoice(voice(seen),owner),separate=second.bindVoice(voice(seen),owner);
  const render=(audio,v,line)=>audio.renderSpeech(v,{language:'zh',line});
  const task=render(first,paused,'一会儿见。');
  await tick();
  const later=render(first,queued,'再见。'),other=render(second,separate,'你好。');
  paused.close();
  await assert.rejects(task,{name:'AbortError'});
  await tick();
  assert.deepEqual(seen.map(j=>j.text),['你好。']);
  gate.resolve();
  await Promise.all([later,other]);
  assert.deepEqual(seen.map(j=>j.text),['你好。','再见。']);
  queued.close();separate.close();
});

test('without a host adapter a callback or a model label cannot declare speech capabilities',async()=>{
  const audio=createVoiceContract(),speaker={dynamicTone:true,stream:assert.fail,speak:assert.fail};
  assert.deepEqual(audio.voiceCapabilities(speaker),voiceCaps());
  assert.equal(audio.usePcm(speaker,true,'zh',{pcmPlayback:true}),false);
  await assert.rejects(audio.renderSpeech(speaker,{line:'你好。',language:'zh'}),/missing speech/);
  assert.equal(audio.usePcm(voice(),true,'ja',{pcmPlayback:true}),true);
});

test('local transcription joins the right scene, measures the model, and waits for playback before committing',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const ac=new AbortController(),spoken=[],requests=[],measurements=[];
  t.after(()=>ac.abort());
  const sight={visible:true,setView:()=>true,speech(){},ask:()=>23,forTurn:ticket=>'画面'+ticket};
  const question='我手里拿了什么？',out='一杯热牛奶。';
  const call=conversation({signal:ac.signal,language:'zh',voice:voice(spoken),settleMs:1,sight,
    remember:true,streaming:true,delegate(task){requests.push(task);return {out,tone:'soft'};}},
    {measure(stats,run){measurements.push(stats.seq);stats.modelMs=80;return run();}});
  call.start();await tick();
  assert.equal(call.control({action:'camera',on:true,version:1}),true);
  call.listen({...event(1,question),measure:{seq:7,at:performance.now(),asrMs:20}});
  t.mock.timers.tick(1);await tick();
  const packet=(await call.poll(-1)).value;
  assert.deepEqual(measurements,[7]);
  assert.equal(requests[0].viewDescription,'画面23');
  assert.equal(packet.type,'pcm');assert.equal(packet.done,true);
  assert.equal(packet.timing.modelMs,80);assert.equal(packet.timing.asrMs,20);
  assert.equal(spoken[0].tone,'soft');
  assert.equal(receipt(call,packet,'played'),false);
  assert.deepEqual(call.resume(),[]);
  assert.equal(receipt(call,packet,'began'),true);
  assert.equal(receipt(call,packet,'played'),true);
  assert.equal(receipt(call,packet,'played'),false);
  assert.deepEqual(call.resume(),[{user:question,assistant:out}]);
});

test('a host can classify a failed model or translation without exposing the original error',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const ac=new AbortController(),spoken=[];
  t.after(()=>ac.abort());
  const fail=()=>{throw Error('private transport detail');};
  const options={signal:ac.signal,voice:voice(spoken),settleMs:1};
  const local=conversation({...options,delegate:fail},{replyIssue:()=>'model-busy'});
  const direct=liveConversation({...options,translate:fail},{translationIssue:()=>'caption-busy'});
  local.start();direct.start();await tick();
  local.listen(event(1,'明天几点到？'));
  direct.listen(event(1,'明早要不要一起出门？'));
  direct.output(event(2,'好啊。'));
  t.mock.timers.tick(1);await tick();
  assert.deepEqual((await local.poll(-1)).value,{type:'error',kind:'model-busy'});
  assert.deepEqual((await direct.poll(-1)).value,{type:'error',kind:'caption-busy'});
  assert.deepEqual(spoken,[]);
});

test('two calls can use identical fragment IDs without sharing delivery, memory or playback',async t=>{
  const ac=new AbortController(),spoken=[];
  t.after(()=>ac.abort());
  const start=remember=>{
    const c=liveConversation({language:'zh',voice:voice(spoken),signal:ac.signal,reactions:true,remember});
    c.start();c.listen(event(1,'准备好了吗？'));return c;
  };
  const a=start(true),b=start(false);
  a.decision({id:'f2',expression:'happy',intensity:'high',gesture:'nod'},
    {expression:['happy'],gesture:['nod']});
  a.output(event(2,'出发吧。'));b.output(event(2,'再等一会儿。'));
  await tick();
  const one=(await a.poll(-1)).value,two=(await b.poll(-1)).value;
  assert.equal(one.toneCue,'f2');assert.equal(two.toneCue,undefined);
  assert.equal(spoken.find(j=>j.text==='出发吧。').tone,'bright');
  assert.equal(receipt(a,two,'began'),false);
  assert.equal(receipt(b,one,'began'),false);
  for(const [c,m] of [[a,one],[b,two]]){
    assert.equal(receipt(c,m,'began'),true);
    assert.equal(receipt(c,m,'played'),true);
  }
  ac.abort();
  assert.deepEqual(a.resume(),[{user:'准备好了吗？',assistant:'出发吧。'}]);
  assert.deepEqual(b.resume(),[]);
});

function converter(t){
  const ac=new AbortController(),frames=[],packets=[],closed=[];
  let operations,publish,sender,failed=0;
  const relay={send:p=>packets.push(p),listen:fn=>{operations=fn;},close:fail=>closed.push(fail)};
  const captions={input(){},output:e=>sender(e),setSender:fn=>{sender=fn;}};
  const voice={feed:(pcm,reset,last,original)=>frames.push({size:pcm.length,reset,last,original}),
    listen:fn=>{publish=fn;},close:()=>closed.push('voice')};
  const call=conversionSession({voice,captions,signal:ac.signal,onFailure:()=>failed++},relay);
  t.after(()=>ac.abort());
  return {call,frames,packets,closed,operations,publish,failures:()=>failed};
}

test('the conversion session owns source switching and rejects late output after hangup',t=>{
  const {call,frames,packets,closed,operations,publish,failures}=converter(t);
  operations.ready();operations.source(true);
  const sample={start_ms:0,end_ms:40,delta:Buffer.alloc(1920,1).toString('base64')};
  call.audio(sample);call.audio(sample);
  assert.deepEqual(frames,[{size:1920,reset:true,last:false,original:true}]);
  call.output({type:'subtitle',text:'喂？'});publish('AAAA',true);
  call.close();call.close();publish('late');operations.fail();operations.source(false);
  assert.deepEqual(packets,[{type:'ready',hz:48000},{type:'source',original:true},
    {type:'subtitle',text:'喂？'},{type:'pcm',pcm:'AAAA',original:true}]);
  assert.deepEqual(closed,[false,'voice']);assert.equal(failures(),0);
});

test('a speech transcript without converted audio releases the relay and worker once',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {call,closed,operations,failures}=converter(t);
  call.output({type:'subtitle',text:'听得见吗？'});
  t.mock.timers.tick(6000);
  operations.fail();call.close();
  assert.deepEqual(closed,[true,'voice']);assert.equal(failures(),1);
});

test('converter startup releases both ports on a thrown listener and ignores late callbacks',()=>{
  const ac=new AbortController(),closed=[];
  let actions,sender;
  const captions={setSender:fn=>{sender=fn;},input:assert.fail,output:assert.fail};
  const relay={listen:fn=>{actions=fn;},send:assert.fail,close:failed=>closed.push(failed)};
  const voice={listen(){throw Error('listener unavailable');},close:()=>closed.push('voice')};
  const options={voice,captions,signal:ac.signal,onFailure:assert.fail};
  assert.throws(()=>conversionSession(options,relay),/listener unavailable/);
  assert.equal(sender,undefined);
  actions.ready();actions.fail();ac.abort();
  assert.deepEqual(closed,[true,'voice']);
  const cancelled=conversionSession(options,relay);
  cancelled.input({});cancelled.output({});cancelled.close();
  assert.deepEqual(closed,[true,'voice',false,'voice']);
});

test('call limits and prior dialogue are independent of provider message envelopes',()=>{
  assert.equal(sessionBudget(125,24*60*60*1000),500);
  assert.equal(topicPolicy({topicInterval:5}).intervalMs,30000);
  assert.equal(topicPolicy({topicsEnabled:false}).enabled,false);
  assert.deepEqual(sightPolicy({sightActive:1.5,sightIdle:'4'}),{activeMs:1500,idleMs:6000});
  const turns=[{user:'上午好吗？',assistant:'我们说好下午见。'}];
  const messages=liveInput({turns},()=> '有人来电。');
  assert.deepEqual(messages,[{role:'user',text:turns[0].user},{role:'assistant',text:turns[0].assistant},
    {role:'developer',text:'有人来电。'}]);
  assert.ok(estimatedInput(messages)>30);
});
