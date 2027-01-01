import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as tick} from 'node:timers/promises';
import {conversation} from '../../apps/call/live-hybrid.mjs';
import {liveConversation} from '../../apps/call/live-japanese.mjs';
import {bindVoice,voiceCaps} from '../../providers/tts/voice-contract.mjs';

const event=(n,delta)=>({event_id:'e'+n,start_ms:n*250,end_ms:n*250+200,delta});
const whole={fmt:'wav',sound:'ZmFrZQ==',duration:1000};
const chunk={kind:'pcm',index:0,bytes:Buffer.alloc(12000)};
const done={kind:'done',totalSamples:6000};
const question='我们去哪玩？',head='好呀好呀。',tail='那周六去逛公园吧。';
const interrupt='等一下，改成周日吧。',answer='周日见！';

function fixture(t,direct,voice,options={}){
  t.mock.timers.enable({apis:['setTimeout']});
  const ac=new AbortController();
  t.after(()=>ac.abort());
  const call=(direct?liveConversation:conversation)({
    language:'zh',signal:ac.signal,voice,streaming:true,modelStreaming:true,remember:true,
    settleMs:1,captionGrace:0,sight:{speech(){}},delegate:()=>({out:answer,tone:'warm'}),...options
  });
  call.start();
  async function say(n,user,reply){
    call.listen(event(n,user));
    if(direct)call.output(event(n+1,reply));
    t.mock.timers.tick(1);
    await tick();
    return (await call.poll(-1)).value;
  }
  const ack=(m,action)=>call.control({action,id:m.id});
  const play=m=>{
    assert.ok(ack(m,'began'));
    assert.ok(ack(m,'played'));
    assert.ok(!ack(m,'played'));
  };
  return {call,say,ack,play};
}

for(const direct of [true,false]){
  const route=direct?'Live transcript':'local ASR';
  test(route+' settles a final PCM receipt once, only after start and EOF',async t=>{
    const eof=Promise.withResolvers();
    const voice={capabilities:voiceCaps({streaming:true}),async *synthesize(){yield chunk;await eof.promise;yield done;}};
    const {call,say,ack}=fixture(t,direct,voice);
    const m=await say(1,question,answer);
    const end=id=>call.control({action:'played',id},true);
    assert.equal(m.type,'pcm');assert.equal(m.done,false);
    assert.ok(ack(m,'began'));assert.ok(!end(m.id));
    eof.resolve();await tick();
    assert.ok(!end('stale'));assert.deepEqual(call.resume(),[]);
    assert.ok(end(m.id));assert.ok(!end(m.id));assert.ok(!ack(m,'played'));
    call.stop();assert.deepEqual(call.resume(),[{user:question,assistant:answer}]);
  });

  test(route+' ignores unstarted, retired and duplicate hangup IDs on whole clips',async t=>{
    const voice={async speak(){return whole;},close(){}};
    const {call,say,ack}=fixture(t,direct,voice,{sight:undefined,streaming:false});
    const m=await say(1,question,answer);
    const end=id=>call.control({action:'played',id},true);
    assert.equal(m.type,'speak');
    assert.ok(!end(m.id));assert.ok(ack(m,'began'));
    const next=await say(3,interrupt,answer);
    assert.ok(!end(m.id));assert.ok(ack(next,'began'));
    assert.ok(end(next.id));assert.ok(!end(next.id));assert.ok(!ack(next,'played'));
    call.stop();assert.deepEqual(call.resume(),[{user:interrupt,assistant:answer}]);
  });

  test(route+' interrupts the second PCM phrase and only retains confirmed dialogue',async t=>{
    const tasks=[],late=Promise.withResolvers();
    let released=0;
    const voice={
      capabilities:voiceCaps({streaming:true,tones:['warm','bright']}),
      async release(){released++;},
      async *synthesize(job,output,signal){
        tasks.push({job,output,signal});
        yield chunk;
        if(job.text===tail)await late.promise;
        yield done;
      }
    };
    const {call,say,ack,play}=fixture(t,direct,voice,{delegate({question:user,onSpeechText}){
      if(user===question){
        assert.ok(onSpeechText({text:head,tone:'warm'}));
        return {out:head+tail,tone:'warm'};
      }
      return {out:answer,tone:'bright'};
    }});
    const first=await say(1,question,head+tail);
    assert.equal(first.type,'pcm');assert.equal(first.zh,head);assert.ok(first.done);
    assert.deepEqual(call.resume(),[]);
    assert.deepEqual(tasks.map(t=>t.output),['pcm24','pcm24']);
    const [a,b]=tasks.map(t=>t.job);
    assert.equal(a.utteranceId,b.utteranceId);assert.notEqual(a.segmentId,b.segmentId);
    assert.notEqual(first.id,a.segmentId);assert.notEqual(first.id,a.requestId);
    assert.equal(first.utteranceId,undefined);assert.equal(first.segmentId,undefined);
    play(first);
    const confirmed=direct?[{user:question,assistant:head}]:[];
    assert.deepEqual(call.resume(),confirmed);
    const pending=await call.poll(-1),second=pending.value;
    assert.equal(second.zh,tail);assert.ok(!second.done);
    assert.ok(ack(second,'began'));assert.ok(!ack(second,'played'));
    call.listen(event(3,interrupt));
    assert.ok(tasks[1].signal.aborted);
    assert.ok(!pending.current());
    assert.equal((await call.poll(-1)).value.type,'listening');
    assert.ok(!ack(second,'played'));
    if(direct)call.output(event(4,answer));
    t.mock.timers.tick(1);await tick();
    // The simulated engine ignores cancellation until explicitly drained.
    assert.equal(tasks.length,2);
    late.resolve();await tick();
    const next=(await call.poll(-1)).value;
    assert.equal(next.zh,answer);assert.deepEqual(next.chunks,[chunk.bytes.toString('base64')]);
    assert.ok(!ack(second,'began'));assert.ok(!ack(second,'skipped'));
    assert.notEqual(tasks[2].job.utteranceId,a.utteranceId);
    play(next);
    call.stop();call.stop();await tick();
    assert.equal(released,1);
    assert.deepEqual(call.resume(),[...confirmed,{user:interrupt,assistant:answer}]);
  });

  test(route+' retries malformed first PCM as one clip of the same segment, without a fake greeting',async t=>{
    const attempts=[];
    const voice=bindVoice({
      capabilities:voiceCaps({streaming:true,tones:['bright']}),
      async *synthesize(job,output){
        attempts.push({job,output});
        if(output==='pcm24')yield {...chunk,index:1};
        else yield {kind:'clip',mime:'audio/wav',bytes:Buffer.from('fake'),durationMs:1000};
      }
    });
    const {call,say,play}=fixture(t,direct,voice);
    await tick();assert.notEqual((await call.poll(-1)).value.type,'speak');
    const m=await say(1,question,answer);
    assert.equal(m.type,'speak');assert.equal(m.sound,whole.sound);assert.equal(m.zh,answer);
    assert.deepEqual(attempts.map(a=>a.output),['pcm24','clip']);
    const [a,b]=attempts.map(a=>a.job);
    assert.equal(a.segmentId,b.segmentId);assert.notEqual(a.requestId,b.requestId);
    assert.equal(a.utteranceId,b.utteranceId);
    play(m);
    assert.deepEqual(call.resume(),[{user:question,assistant:answer}]);
  });

  test(route+' never replays a broken stream once a packet has escaped',async t=>{
    const attempts=[],fail=Promise.withResolvers();
    const voice=bindVoice({
      capabilities:voiceCaps({streaming:true}),
      async *synthesize(job,output){
        attempts.push(output);yield chunk;await fail.promise;yield chunk;
      }
    });
    const {call,say,ack}=fixture(t,direct,voice);
    const m=await say(1,question,answer);
    assert.ok(ack(m,'began'));
    fail.resolve();await tick();
    assert.deepEqual((await call.poll(-1)).value,{type:'error',kind:'voice'});
    assert.ok(!ack(m,'played'));assert.deepEqual(call.resume(),[]);
    assert.deepEqual(attempts,['pcm24']);
  });

  test(route+' treats duplicate starts, timeout and hangup as distinct from completion',async t=>{
    const cancelled=[],signals=[];
    const voice={async speak(line,tone,signal){signals.push(signal);return whole;},close(){}};
    const {call,say,ack}=fixture(t,direct,voice,{streaming:false,
      faces:{decide(){},cancel(side){cancelled.push(side);}}});
    const first=await say(1,question,answer);
    assert.ok(ack(first,'began'));
    t.mock.timers.tick(12000);
    assert.ok(ack(first,'began'));
    assert.deepEqual(cancelled,['input']);
    t.mock.timers.tick(7000);
    assert.ok(signals[0].aborted);
    assert.ok(!ack(first,'played'));assert.deepEqual(call.resume(),[]);
    const next=await say(3,interrupt,answer);
    assert.notEqual(next.id,first.id);
    assert.ok(ack(next,'began'));call.stop();
    assert.ok(!ack(next,'played'));assert.deepEqual(call.resume(),[]);
    assert.equal(await call.poll(-1),null);
  });
}

test('an uncooperative required translation cannot delay the next reply or replace its subtitle',async t=>{
  const late=Promise.withResolvers(),spoken=[];
  const voice={async speak(line){spoken.push(line);return whole;},close(){}};
  const {call,say,play}=fixture(t,true,voice,{language:'ja',streaming:false,
    translate:async(line,{needJapanese})=>needJapanese?late.promise:{out:answer}});
  await say(1,question,'去公园吧。');
  const next=await say(3,interrupt,'日曜日にね！');
  assert.equal(next.zh,answer);
  const version=call.version;
  late.resolve({ja:'公園に行こう。',out:'去公园吧。'});await tick();
  assert.equal(call.version,version);assert.deepEqual(spoken,['日曜日にね！']);
  play(next);
  assert.deepEqual(call.resume(),[{user:interrupt,assistant:answer}]);
});

test('skipping while a Japanese subtitle awaits began retires the unread sound packet',async t=>{
  const late=Promise.withResolvers();
  const voice={async stream(line,tone,signal,emit){emit('AAA=');return {duration:250};},close(){}};
  const {call,say,ack}=fixture(t,true,voice,{language:'ja',translate:()=>late.promise});
  const m=await say(1,question,'公園に行こう。');
  const snapshot=await call.poll(-1);
  late.resolve({out:'去公园吧。'});await tick();
  assert.ok(snapshot.current());
  assert.ok(ack(m,'skipped'));assert.ok(!snapshot.current());
  assert.equal((await call.poll(-1)).value.type,'idle');
  assert.ok(!ack(m,'played'));assert.deepEqual(call.resume(),[]);
});

test('local ASR ignores text callbacks after the final answer and sound callbacks after completion',async t=>{
  let offer,push;
  const voice={async stream(line,tone,signal,emit){push=emit;emit('AAA=');return {duration:250};},close(){}};
  const {call,say,play}=fixture(t,false,voice,{delegate({onSpeechText}){
    offer=onSpeechText;return {out:answer,tone:'warm'};
  }});
  const first=await say(1,question,answer),version=call.version;
  assert.equal(offer({text:head,tone:'warm'}),false);
  push('AQI=');await tick();assert.equal(call.version,version);
  play(first);
  push('AwQ=');await tick();assert.equal((await call.poll(-1)).value.type,'idle');
  assert.deepEqual(call.resume(),[{user:question,assistant:answer}]);
});

test('local ASR cannot commit an acknowledged opening if the eventual final text differs',async t=>{
  const final=Promise.withResolvers(),lines=[];
  const voice={async speak(line){lines.push(line);return whole;},close(){}};
  const {call,say,play}=fixture(t,false,voice,{streaming:false,delegate({onSpeechText}){
    assert.ok(onSpeechText({text:head,tone:'warm'}));
    return final.promise;
  }});
  const first=await say(1,question,head);
  play(first);assert.deepEqual(call.resume(),[]);
  final.resolve({out:'其实想留在家。',tone:'warm'});await tick();
  assert.deepEqual((await call.poll(-1)).value,{type:'error',kind:'reply-format'});
  assert.deepEqual(lines,[head]);assert.deepEqual(call.resume(),[]);
});

test('a new voice can select a declared tone once, without a model name or a replay',async t=>{
  const jobs=[];
  const voice=bindVoice({
    capabilities:voiceCaps({tones:['tease']}),
    async *synthesize(job){
      jobs.push(job);
      yield {kind:'clip',mime:'audio/wav',bytes:Buffer.from('fake'),durationMs:1000};
    }
  });
  const {call,say,play}=fixture(t,true,voice,{streaming:false,reactions:true,remember:false});
  const choose=expression=>call.decision({type:'decision.event',source_event_id:'e2',
    source_event_type:'session.output_transcript.delta',event:{type:'decision.completed',
      decision:{answers:Object.entries({expression,intensity:'medium',gesture:'none'})
        .map(([name,choice])=>({type:'choice',name,choice}))}}},
    {expression:['amused','concerned'],gesture:['none']});
  choose('amused');
  const message=await say(1,question,answer);
  assert.equal(message.tone,'tease');assert.equal(message.toneCue,'e2');
  choose('concerned');await tick();
  assert.deepEqual(jobs.map(job=>job.tone),['tease']);
  play(message);assert.deepEqual(call.resume(),[]);
});
