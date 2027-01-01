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

function exchange(call,question='一起去看星星吗？',answer='好呀。'){
  call.transcript({type:'session.input_transcript.delta',start_ms:10,end_ms:120,delta:question});
  call.transcript({type:'session.output_transcript.delta',start_ms:255,end_ms:485,delta:answer});
}

test('a stalled chat provider cannot stall call archival and a chat model never sees a second provider result as its own',async()=>{
  const started=Promise.withResolvers(),reply=Promise.withResolvers();
  const x=fixture({async ask(){started.resolve();return reply.promise;}});
  const call=await x.bot.openCall();
  exchange(call);
  const chat=x.bot.chat('照片收到了吗？');
  await started.promise;
  const closed=call.close();
  await tick();
  try{
    assert.deepEqual(x.record.turns,[{user:'一起去看星星吗？',assistant:'好呀。',source:'call'}]);
    assert.equal(x.bot.status().queued,1);
  }finally{reply.resolve({out:'收到了。'});await Promise.all([closed,chat]);}
  assert.deepEqual(x.record.turns.map(t=>t.user),['一起去看星星吗？','照片收到了吗？']);
  await x.bot.stop();
});

test('a call committed during context compression survives the older summary and a restart',async()=>{
  const summarizing=Promise.withResolvers(),finish=Promise.withResolvers();
  const x=fixture({contextPolicy:{window:300,maxInput:300,reserve:32,trigger:0.75,keep:0.1,batchTokens:220,summaryChars:100},
    count:async history=>history.length>=4?280:4,
    summarize:async()=>{summarizing.resolve();return finish.promise;}});
  await x.bot.chat('第一天拍月亮。');
  await x.bot.chat('第二天拍星星。');
  const call=await x.bot.openCall();
  const chat=x.bot.chat('第三天该去哪里呢？');
  await summarizing.promise;
  exchange(call,'我把镜头放在窗台上了。');
  const closed=call.close();
  await tick();
  try{assert.equal(x.record.turns.at(-1).source,'call');}
  finally{finish.resolve({summary:'第一天在拍月亮。'});await Promise.all([closed,chat]);}
  assert.equal(x.record.digest.turns,1);
  assert.deepEqual(x.record.turns.map(t=>t.user),['第二天拍星星。','我把镜头放在窗台上了。','第三天该去哪里呢？']);
  await x.bot.stop();
  const y=fixture({storage:{load:()=>x.record,save:()=>{}}});
  const reopened=await y.bot.openCall();
  assert.equal(reopened.context.turns.filter(t=>t.user==='我把镜头放在窗台上了。').length,1);
  await reopened.close();
  await y.bot.stop();
});

test('a stalled recall can be abandoned at pickup and a metrics observer cannot reject an acknowledged chat',async()=>{
  const search=Promise.withResolvers(),entered=Promise.withResolvers();
  const x=fixture({recall:{prune(){},sync:async()=>{},search:async()=>{entered.resolve();return search.promise;}},
    onEvent(){throw Error('observer unavailable');},ask:async()=>({out:'记下来啦。',tokens:5})});
  await x.bot.chat('那天海面很平。');
  const listed=x.bot.editMemory({section:'notes',action:'list'});
  const saved=x.bot.editMemory({section:'notes',action:'add',revision:listed.revision,pinned:true,text:'打算周日看海。'});
  assert.equal(saved.result,'ok');
  assert.equal(x.bot.status().tokens,5);
  const starting=x.bot.openCall();
  const aborted=assert.rejects(starting,{name:'AbortError'});
  await entered.promise;
  await x.bot.stop();
  await aborted;
  x.bot.start();
  search.resolve([]);
  await tick();
  assert.equal(x.bot.status().calling,false);
  assert.equal(x.bot.status().turns,1);
  await x.bot.stop();
});

test('hangup archives before review and a later call can begin while the reviewer is blocked',{timeout:2500},async()=>{
  const pending=Promise.withResolvers(),started=Promise.withResolvers();
  const x=fixture({reviewCall:async input=>{started.resolve(input);return pending.promise;}});
  const first=await x.bot.openCall();
  exchange(first);
  await first.close();
  const draft=await started.promise;
  assert.equal(draft.turns[0].user,'一起去看星星吗？');
  assert.equal(x.record.turns.length,1);
  assert.equal(x.record.pendingCalls.length,1);
  assert.equal(x.bot.status().reviews,1);
  const other=await x.bot.openCall({remember:false});
  assert.equal(other.context.turns.length,1);
  exchange(other,'今天的晚餐是什么？');
  await other.close();
  pending.resolve({summary:'约好一起去看星星。',notes:[],tokens:13});
  await x.bot.waitForReviews();
  assert.equal(x.bot.status().reviews,0);
  assert.equal(x.record.turns.length,1);
  assert.equal(x.record.callSummary.text,'约好一起去看星星。');
  assert.equal(x.events.at(-1).kind,'review');
  await x.bot.stop();
});

test('cancel a queued message before its predecessor returns, without invoking another model',{timeout:1500},async()=>{
  const started=Promise.withResolvers(),release=Promise.withResolvers(),questions=[];
  const x=fixture({ask:async(_h,q)=>{questions.push(q);started.resolve();return release.promise;}});
  const first=x.bot.chat('先等等');
  await started.promise;
  const queued=new AbortController();
  const dropped=x.bot.chat('不用回复这条',{signal:queued.signal});
  queued.abort();
  await assert.rejects(dropped,{name:'AbortError'});
  release.resolve({out:'好。'});
  await first;
  await x.bot.stop();
  assert.deepEqual(questions,['先等等']);
});

test('local ASR → visual turn → speech receipt works without a web server, OS or account',{timeout:4000},async()=>{
  const questions=[],frames=[],entered=Promise.withResolvers(),late=Promise.withResolvers();
  const words=['你看看我','手上是什么？'];
  const x=fixture({ask:async(_h,question,{viewDescription,screen})=>{
    questions.push({question,viewDescription,screen});
    return {out:'是一只蓝色纸船。',tokens:9};
  }});
  let closed=0;
  const voice=createMockVoice({streaming:false});
  const call=await x.bot.openCall({voice,recognizer:{
    async recognize(pcm,signal){
      assert.equal(signal,call.signal);
      assert.ok(pcm.every(byte=>byte===1));
      return words.shift();
    },
    close(){closed++;}
  },async describeFrame(image,meta,signal,ctx){
    frames.push({meta,signal,ctx});
    assert.ok(Object.isFrozen(meta));
    if(meta.version===1){entered.resolve();return late.promise;}
    return '一只蓝色纸船';
  }});
  assert.equal(call.listen,undefined);
  assert.equal(call.setView({version:1,on:true}),true);
  const old=call.frame({version:1,ticket:'a'.repeat(48)},()=>new Uint8Array([255]));
  await entered.promise;
  assert.equal(call.setView({version:2,on:true,screen:true}),true);
  assert.ok(frames[0].signal.aborted);
  late.resolve('旧的相机画面');
  assert.equal(await old,false);
  let buffers=0;
  const buffer=()=>{buffers++;return new Uint8Array(3200).fill(1);};
  const pcm=buffer();
  assert.ok(await call.hear({seq:1,phrase:1,more:true},()=>pcm));
  assert.ok(pcm.every(byte=>byte===0));
  assert.equal(await call.hear({seq:1,phrase:1,more:false},buffer),false);
  assert.equal(questions.length,0);
  assert.ok(await call.hear({seq:2,phrase:1,more:false},buffer));
  assert.equal(buffers,2);
  let after=-1;
  for(;;){
    const {value,seq}=await call.poll(after);
    after=seq;
    assert.notEqual(value.type,'error');
    if(value.sightTicket){
      const packet={version:value.version,ticket:value.sightTicket};
      assert.equal(packet.version,2);
      assert.ok(await call.frame(packet,()=>new Uint8Array([22])));
      assert.equal(await call.frame(packet,()=>assert.fail('duplicate image')),false);
    }
    if(value.type==='speak'){
      assert.ok(call.control({id:value.id,action:'began'}));
      assert.ok(call.control({id:value.id,action:'played'}));
      break;
    }
  }
  assert.equal(frames.length,2);
  assert.equal(frames[1].meta.source,'screen');
  assert.equal(frames[1].ctx.currentUser,'你看看我手上是什么？');
  assert.equal(questions.length,1);
  assert.equal(questions[0].screen,true);
  assert.match(questions[0].viewDescription,/蓝色纸船/);
  assert.doesNotMatch(questions[0].viewDescription,/旧的相机/);
  await call.close();
  assert.equal(await call.hear({seq:3,phrase:3,more:false},()=>assert.fail('closed')),false);
  assert.equal(await call.frame({version:2,ticket:'c'.repeat(48)},()=>assert.fail('closed')),false);
  assert.equal(closed,1);
  assert.ok(voice.closed);
  assert.deepEqual(x.record.turns,[{user:'你看看我手上是什么？',assistant:'是一只蓝色纸船。',source:'call'}]);
  await x.bot.stop();
});

test('close releases blocked recognition, discards its late text and clears the submitted audio',{timeout:1500},async()=>{
  const gate=Promise.withResolvers(),entered=Promise.withResolvers();
  const x=fixture({ask:()=>assert.fail('aborted audio reached model')});
  const call=await x.bot.openCall({voice:createMockVoice(),recognizer:{
    recognize(){entered.resolve();return gate.promise;},close(){throw Error('provider gone');}
  }});
  const pcm=new Uint8Array(3200).fill(21);
  const pending=call.hear({seq:1,phrase:1,more:false},()=>pcm);
  await entered.promise;
  await call.close();
  assert.equal(await pending,false);
  assert.ok(pcm.every(byte=>byte===0));
  gate.resolve('旧回复');
  await tick();
  assert.equal(x.record.turns.length,0);
  await x.bot.stop();
});

test('a host can independently schedule follow-ups, with one reservation and no surprise retries',async()=>{
  let time=new Date(2026,5,1,9,10).getTime(),record,enabled=false;
  const events=[];
  const config={now:()=>time,storage:{load:()=>record,save:r=>{record=r;}},
    outreach:{available:()=>enabled,async deliver(text,{requestId,valid,signal}){
      assert.equal(record.lastResult,'pending');
      assert.equal(record.waiting,true);
      assert.equal(valid(),true);
      assert.equal(signal.aborted,false);
      events.push({requestId,text});
      return true;
    }},
    async ask(_,text,ctx){
      if(ctx.mode==='active'){
        assert.equal(ctx.topic,'一起去看海');
        return {out:'海边的天气怎么样呀？',followedUp:true};
      }
      return {out:'那要拍照呀。',followUps:[{quote:'去看海',topic:'一起去看海',hours:2}]};
    }};
  const first=fixture(config);
  await first.bot.chat('我准备去看海。');
  assert.equal(first.bot.status().followUps,1);
  time+=3*3600000;
  await first.bot.checkIn();
  assert.equal(events.length,0);
  enabled=true;
  const call=await first.bot.openCall();
  await first.bot.checkIn();
  assert.equal(events.length,0);
  await call.close();
  await Promise.all([first.bot.checkIn(),first.bot.checkIn()]);
  assert.equal(first.bot.status().followUps,0);
  assert.equal(events[0].text,'海边的天气怎么样呀？');
  assert.match(events[0].requestId,/^[a-z0-9-]{36}$/);
  assert.equal(record.lastResult,'sent');
  await first.bot.stop();
  time+=3*3600000;
  const other=fixture(config);
  await other.bot.checkIn();
  assert.equal(events.length,1);
  await other.bot.stop();
});

test('stopping aborts a courtesy check even if its model never returns, and a new run ignores its words',{timeout:1800},async()=>{
  let time=new Date(2026,5,1,9,10).getTime();
  const gate=Promise.withResolvers(),began=Promise.withResolvers();
  const x=fixture({now:()=>time,ask:async()=>{began.resolve();return gate.promise;},
    outreach:{available:()=>true,deliver:async()=>assert.fail('no stale delivery')}});
  time+=3*3600000;
  const checking=x.bot.checkIn();
  await began.promise;
  await x.bot.stop();
  await checking;
  x.bot.start();
  gate.resolve({out:'旧消息'});
  await tick();
  assert.equal(x.record.waiting,false);
  assert.equal(x.record.pushed,0);
  await x.bot.stop();
});
