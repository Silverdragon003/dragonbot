import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as tick} from 'node:timers/promises';
import {createCompanion} from '../../core/index.mjs';
import {verifyIsolation} from '../../scripts/check-core.mjs';
import {createMockVoice} from '../../sdk/audio/testing.mjs';

test('only core on disk: text, two calls, no-memory call, PCM receipts and a restart',()=>{
  const {modules,...result}=verifyIsolation();
  assert.ok(modules>0);
  assert.deepEqual(result,{companions:2,turns:4,pcmChunks:2,usageEvents:3});
});

function fixture(overrides={}){
  let record;
  const events=[];
  const bot=createCompanion({id:'north',ask:async()=>({out:'我听着呢。',tokens:10}),
    onEvent:e=>events.push(e),storage:{load:()=>record,save:value=>{record=value;}},...overrides});
  bot.start();
  return {bot,events,get record(){return record;}};
}
test('ordered confirmations are the only durable messages; failure releases the lane',async()=>{
  const send=Promise.withResolvers(),seen=[];
  const x=fixture({ask:async(history,text)=>{
    seen.push([history,text]);
    return {out:text+'好。',tokens:2};
  }});
  const first=x.bot.chat('第一条',{deliver:()=>send.promise});
  const second=x.bot.chat('第二条');
  await tick();
  assert.equal(seen.length,1);
  assert.equal(x.bot.status().queued,2);
  send.resolve(false);
  assert.equal(await first,null);
  assert.equal(await second,'第二条好。');
  assert.deepEqual(seen[1][0],[]);
  await assert.rejects(x.bot.chat('送达失败',{deliver(){throw Error('offline');}}),/offline/);
  await x.bot.chat('第四条');
  assert.deepEqual(x.record.turns.map(t=>t.user),['第二条','第四条']);
  assert.equal(x.bot.status().tokens,8);
  assert.equal(x.events.length,4);
  for(const event of x.events){
    assert.ok(Object.isFrozen(event));
    assert.deepEqual(Object.keys(event).sort(),['id','kind','runId','tokens','type']);
  }
  await x.bot.stop();
});

test('stop promptly abandons an uninterruptible provider and its stale result cannot rejoin',async()=>{
  const stalled=Promise.withResolvers();
  const x=fixture({ask:async(_h,text)=>text==='中断'?stalled.promise:{out:'新回答'}});
  const old=x.bot.status().runId;
  const pending=x.bot.chat('中断');
  const dropped=assert.rejects(pending,{name:'AbortError'});
  await tick();
  await x.bot.stop();
  await dropped;
  const next=x.bot.start();
  assert.notEqual(next.runId,old);
  await x.bot.chat('新问题');
  stalled.resolve({out:'旧回答',tokens:7});
  await tick();
  assert.deepEqual(x.record.turns,[{user:'新问题',assistant:'新回答'}]);
  assert.equal(x.events.find(e=>e.tokens===7)?.runId,old);
  await x.bot.stop();
});

test('an offered audio packet or began alone does not commit local speech',async()=>{
  const x=fixture();
  const voice=createMockVoice({streaming:false});
  const call=await x.bot.openCall({voice});
  await assert.rejects(x.bot.openCall(),/already/);
  call.listen({start_ms:0,end_ms:1000,delta:'来一起看雪吧。'});
  let cursor=-1;
  for(;;){
    const {seq,value}=await call.poll(cursor);
    cursor=seq;
    if(value.type==='speak'){
      assert.equal(call.control({action:'began',id:value.id}),true);
      break;
    }
    assert.notEqual(value.type,'error');
  }
  await call.close();
  assert.equal(x.record.turns.length,0);
  assert.ok(call.signal.aborted);
  assert.ok(voice.closed);
  await x.bot.stop();
});

test('aborted, ungraceful and stale calls cannot write or block the next call',async()=>{
  const x=fixture();
  await x.bot.chat('今天出门吗');
  const first=await x.bot.openCall();
  first.context.turns[0].user='被篡改的历史';
  function speak(call){
    call.transcript({type:'session.input_transcript.delta',start_ms:10,end_ms:20,delta:'一起去？'});
    call.transcript({type:'session.output_transcript.delta',start_ms:50,end_ms:70,delta:'好呀。'});
  }
  speak(first);
  await first.close({graceful:false});
  const second=await x.bot.openCall();
  speak(second);
  await x.bot.stop();
  assert.ok(second.signal.aborted);
  x.bot.start();
  await second.close();
  const third=await x.bot.openCall();
  assert.deepEqual(third.context.turns.map(t=>t.user),['今天出门吗']);
  await third.close();
  await x.bot.stop();
});

test('unreadable storage never resets an existing profile and no model runs',async()=>{
  const fail=()=>assert.fail('no side effects allowed');
  const companion=createCompanion({id:'north',ask:fail,storage:{load(){throw Error('locked');},save:fail}});
  assert.throws(()=>companion.start(),/unavailable/);
  await assert.rejects(companion.chat('你好'),/inactive/);
  await companion.stop();
});
