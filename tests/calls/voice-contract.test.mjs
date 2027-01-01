import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as tick} from 'node:timers/promises';
import {bindVoice,parseVoiceCaps,renderSpeech,usePcm,voiceCapabilities,voiceCaps} from '../../providers/tts/voice-contract.mjs';

const caps=voiceCaps({streaming:true,tones:['soft']});
const clip={kind:'clip',bytes:Buffer.from('mock audio'),mime:'audio/wav',durationMs:1250};
const block=(index=0,n=12000)=>({kind:'pcm',index,bytes:Buffer.alloc(n)});
const end=totalSamples=>({kind:'done',totalSamples});
const request={id:'part1',utteranceId:'reply',line:'先吃饭吧。',language:'zh',tone:'soft',streaming:true};

test('a ready declaration takes precedence over methods, model names and client overrides',()=>{
  const voice={model:'breeze',dynamicTone:true,stream(){},speak(){}};
  const offered={pcmPlayback:true,audioStreaming:true};
  assert(usePcm(voice,true,'ja',offered));
  for(const invalid of [null,{}, {...caps,version:2},{...caps,cancel:'yes'},
    {...caps,tones:['soft','soft']},{...caps,tones:['prompt\n']}]) {
    assert.equal(parseVoiceCaps(invalid),null);
    voice.capabilities=invalid;
    assert(!usePcm(voice,true,'zh',offered));
    assert.deepEqual(voiceCapabilities(voice),voiceCaps());
  }
  voice.capabilities=voiceCaps();
  assert(!usePcm(voice,true,'zh',offered));
  voice.capabilities=caps;
  for(const [enabled,lang,client,ok] of [
    [false,'zh',offered,false],[true,'zh',{breezeStreaming:true},true],
    [true,'zh',{breezeStreaming:true,pcmPlayback:false},false],
    [true,'ja',{breezeStreaming:true},false],[true,'ja',offered,true],
    [true,'vc',offered,false],[true,'ja',{pcmPlayback:1},false]
  ])assert.equal(usePcm(voice,enabled,lang,client),ok);
  assert(!usePcm({capabilities:caps,speak(){}},true,'zh',offered));
  assert(!usePcm({synthesize(){}},true,'zh',offered));
});

test('one complete phrase in, a slow first block and a playable prefix out before EOF',async()=>{
  const head=Promise.withResolvers(),tail=Promise.withResolvers(),received=Promise.withResolvers();
  const heard=[],calls=[];
  const voice=bindVoice({capabilities:caps,async *synthesize(job,mode,signal){
    calls.push({job,mode});assert(!signal.aborted);
    await head.promise;yield block();await tail.promise;yield block(1,4800);yield end(8400);
  }});
  const work=renderSpeech(voice,{...request,onChunk:chunk=>{heard.push(chunk);received.resolve();}});
  await tick();assert.equal(heard.length,0);
  head.resolve();await received.promise;assert.equal(heard.length,1);
  tail.resolve();assert.deepEqual(await work,{duration:350});
  assert.equal(heard.length,2);assert.equal(calls[0].mode,'pcm24');
  assert.deepEqual(calls[0].job,{requestId:calls[0].job.requestId,utteranceId:'reply',
    segmentId:'part1',language:'zh',text:request.line,tone:'soft'});
  voice.close();
});

test('only invalid format before the first block permits a same-voice whole-clip retry',async()=>{
  for(const packets of [[],[end(0)],[block(1)],[block(0,3)],[block(0,0)],[block(0,96002)],[clip]]){
    const calls=[];
    const voice={capabilities:caps,async *synthesize(job,mode){
      calls.push({job,mode});
      if(mode==='clip')yield clip;
      else yield* packets;
    }};
    const result=await renderSpeech(voice,{...request,tone:'unsupported',onChunk:()=>assert.fail('invalid bytes')});
    assert.deepEqual(result,{fmt:'wav',duration:1250,sound:clip.bytes.toString('base64')});
    assert.deepEqual(calls.map(c=>c.mode),['pcm24','clip']);
    assert.notEqual(calls[0].job.requestId,calls[1].job.requestId);
    assert.equal(calls[0].job.segmentId,calls[1].job.segmentId);
    assert.equal(calls[1].job.tone,undefined);
  }
});

test('duplicate, missing, reordered and oversized blocks or bad EOF never restart audible speech',async()=>{
  for(const packets of [[block()],[block(),block()],[block(),block(2)],[block(),end(1)],
    [block(),end(6000),end(6000)],[block(0,12),end(6)],[block(),block(1,1)],
    Array.from({length:12},(_,i)=>block(i,96000)),
    Array.from({length:301},(_,i)=>block(i,48))]){
    let n=0;
    const voice={capabilities:caps,async *synthesize(){n++;yield* packets;}};
    await assert.rejects(renderSpeech(voice,{...request,onChunk(){}}),/invalid speech/);
    assert.equal(n,1);
  }
  for(const packets of [[],[clip,clip],[{...clip,durationMs:NaN}],[{...clip,mime:'text/plain'}],[block()]]){
    await assert.rejects(renderSpeech({capabilities:caps,async *synthesize(){yield* packets;}},request),/invalid speech/);
  }
  let attempts=0;
  await assert.rejects(renderSpeech({capabilities:caps,async *synthesize(){attempts++;throw Error('inference failed');}},
    {...request,onChunk(){}}),/inference failed/);
  assert.equal(attempts,1);
});

test('a cancelled direct lease cannot leak late bytes or race the next QQ request on its worker',async()=>{
  const hold=Promise.withResolvers(),ac=new AbortController(),trace=[];
  let releases=0;
  const worker=bindVoice({capabilities:caps,release(){releases++;},
    async *synthesize(job,mode){
      trace.push(mode);
      if(mode==='clip'){yield clip;return;}
      try{await hold.promise;yield block();}finally{trace.push('drained');}
    }});
  const lease=bindVoice({capabilities:caps,synthesize:worker.synthesize,close(){}},worker);
  const first=renderSpeech(lease,{...request,signal:ac.signal,onChunk(){trace.push('lost');}});
  await tick();ac.abort();await assert.rejects(first,{name:'AbortError'});
  lease.close();
  const next=renderSpeech(worker,request);
  await tick();assert.deepEqual(trace,['pcm24']);
  hold.resolve();
  assert.equal((await next).fmt,'wav');
  assert.deepEqual(trace,['pcm24','drained','clip']);
  worker.close();worker.close();assert.equal(releases,1);
  await assert.rejects(renderSpeech(worker,request),{name:'AbortError'});
});

test('a hung iterator and its blocked cleanup retire the engine instead of stalling later callers',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  let starts=0;
  const voice=bindVoice({capabilities:caps,async *synthesize(){
    starts++;await new Promise(()=>{});yield block();
  }});
  const first=renderSpeech(voice,{...request,onChunk:assert.fail});
  const queued=renderSpeech(voice,request);
  await tick();
  const done=Promise.all([assert.rejects(first,{code:'speech_timeout'}),assert.rejects(queued,/speech closed/)]);
  t.mock.timers.tick(55001);
  await done;
  assert.equal(starts,1);assert.equal(voice.closed,true);
  voice.close();
});
