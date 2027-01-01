import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as tick} from 'node:timers/promises';
import {createVoiceContract} from '../../sdk/audio/index.mjs';
import {createMockVoice,verifyVoiceContract,testVoiceContract} from '../../sdk/audio/testing.mjs';
import {conversation} from '../../core/sessions/live-hybrid.mjs';

// An adapter author can replace either factory with their own ReadyVoice.
testVoiceContract('clip-only voice',()=>createMockVoice({streaming:false,interruptible:false}));
testVoiceContract('streaming voice',async()=>createMockVoice(),{language:'ja',text:'また明日ね。'});

test('validation exercises the advertised tone, cancellation, recovery and release',async()=>{
  const voice=createMockVoice({tones:['bright']});
  const report=await verifyVoiceContract(()=>voice,{text:'周末一起去散步吧。'});
  assert.equal(report.clipMs,500);
  assert.equal(report.pcmMs,500);
  assert.equal(report.chunks,2);
  assert.equal(voice.closed,true);
  assert.deepEqual(voice.requests.map(r=>r.output),['clip','pcm24','pcm24','clip']);
  assert.equal(voice.requests[2].signal.aborted,true);
  for(const {job} of voice.requests){
    assert.ok(Object.isFrozen(job));
    assert.equal(job.language,'zh');
    assert.equal(job.text,'周末一起去散步吧。');
    assert.equal(job.tone,'bright');
  }
  assert.equal(new Set(voice.requests.map(r=>r.job.requestId)).size,4);
});

test('a delayed discard-only mock never sends the pending tail after interruption',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const audio=createVoiceContract(),ac=new AbortController(),heard=[];
  const voice=createMockVoice({interruptible:false,firstPartMs:30,intervalMs:10});
  t.after(()=>voice.release());
  const request={line:'明天见。',language:'zh'};
  const stream=audio.renderSpeech(voice,{...request,signal:ac.signal,streaming:true,onChunk:data=>heard.push(data)});
  await tick();
  t.mock.timers.tick(29);await tick();
  assert.equal(heard.length,0);
  t.mock.timers.tick(1);await tick();
  assert.equal(heard.length,1);
  ac.abort();await assert.rejects(stream,{name:'AbortError'});
  const next=audio.renderSpeech(voice,request);
  await tick();
  assert.equal(voice.requests.length,1);
  t.mock.timers.tick(10);await tick();
  assert.equal(voice.requests.length,2);
  t.mock.timers.tick(30);
  assert.equal((await next).fmt,'wav');
  assert.equal(heard.length,1);
});

test('a bad capability declaration or clip fails verification and still releases the worker',async()=>{
  const badCaps=createMockVoice({tones:['bright','bright']});
  await assert.rejects(verifyVoiceContract(()=>badCaps),/invalid ReadyVoice capabilities/);
  assert.equal(badCaps.closed,true);
  const empty=createMockVoice();
  empty.synthesize=async function*(){yield {kind:'clip',mime:'audio/wav',durationMs:100,bytes:new Uint8Array()};};
  await assert.rejects(verifyVoiceContract(()=>empty),/invalid speech output/);
  assert.equal(empty.closed,true);
});

const pcm=index=>({kind:'pcm',index,bytes:new Uint8Array(12000)});
const done={kind:'done',totalSamples:6000};
for(const [defect,parts,retry] of [
  ['skipped first chunk',[pcm(1),done],true],
  ['odd byte count',[{...pcm(0),bytes:new Uint8Array(5)},done],true],
  ['duplicate',[pcm(0),pcm(0),done]],
  ['gap',[pcm(0),pcm(2),done]],
  ['truncated',[pcm(0)]],
  ['false sample count',[pcm(0),{kind:'done',totalSamples:5900}]],
  ['trailing chunk',[pcm(0),done,pcm(1)]]
]){
  test('PCM contract rejects '+defect+' even if playback can fall back',async()=>{
    const voice=createMockVoice(),original=voice.synthesize,attempts=[];
    voice.synthesize=async function*(job,output,signal){
      attempts.push(output);
      if(output==='pcm24')yield* parts;
      else yield* original(job,output,signal);
    };
    await assert.rejects(verifyVoiceContract(()=>voice),retry?/fell back/:/invalid speech output/);
    assert.deepEqual(attempts,retry?['clip','pcm24','clip']:['clip','pcm24']);
    assert.equal(voice.closed,true);
  });
}

for(const modelStreaming of [false,true])for(const audioStreaming of [false,true]){
  test('independent model and playback switches '+modelStreaming+'/'+audioStreaming,async t=>{
    t.mock.timers.enable({apis:['setTimeout']});
    const audio=createVoiceContract(),voice=createMockVoice(),ac=new AbortController();
    const streaming=audio.usePcm(voice,audioStreaming,'zh',{pcmPlayback:true});
    const question='明天有空吗？',head='一起去看电影吧。',tail='我来订票。';
    const pending=Promise.withResolvers();
    t.after(()=>ac.abort());
    const call=conversation({voice,streaming,modelStreaming,language:'zh',signal:ac.signal,
      sight:{speech(){}},settleMs:1,remember:true,
      delegate(task){
        if(task.onSpeechText)task.onSpeechText({text:head,tone:'warm'});
        return pending.promise;
      }
    },{audio});
    call.start();await tick();
    call.listen({event_id:'1',delta:question,start_ms:10,end_ms:300});
    t.mock.timers.tick(1);await tick();
    const packet=async()=>(await call.poll(-1)).value;
    const kind=audioStreaming?'pcm':'speak';
    assert.equal((await packet()).type,modelStreaming?kind:'thinking');
    assert.equal(voice.requests.length,Number(modelStreaming));
    pending.resolve({out:head+tail,tone:'warm'});await tick();
    const phrases=modelStreaming?[head,tail]:[head+tail];
    assert.deepEqual(voice.requests.map(r=>r.job.text),phrases);
    assert.equal(new Set(voice.requests.map(r=>r.job.utteranceId)).size,1);
    assert.equal(new Set(voice.requests.map(r=>r.job.segmentId)).size,phrases.length);
    for(const phrase of phrases){
      const current=await packet();
      assert.equal(current.type,kind);
      assert.equal(current.zh,phrase);
      if(audioStreaming){
        assert.equal(current.done,true);
        assert.equal(current.chunks.length,2);
      }else assert.equal(Buffer.from(current.sound,'base64').toString('ascii',0,4),'RIFF');
      assert.equal(call.control({id:current.id,action:'began'}),true);
      assert.deepEqual(call.resume(),[]);
      assert.equal(call.control({id:current.id,action:'played'}),true);
    }
    assert.deepEqual(call.resume(),[{user:question,assistant:head+tail}]);
    ac.abort();
    assert.equal(voice.closed,true);
  });
}
