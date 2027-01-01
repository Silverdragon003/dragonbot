import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,readdirSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setImmediate as flush} from 'node:timers/promises';
import {createDialogue} from '../../apps/server/dialogue.mjs';
import {reviewCall,answer} from '../../providers/llm/model.mjs';
import {liveSession} from '../../providers/realtime/live-model.mjs';
import {initial,context} from '../../core/memory/memory.mjs';
import {limits,threshold} from '../../core/memory/context.mjs';
import {openVault} from '../../platform/storage/vault.mjs';
import {createRecall} from '../../providers/embedding/recall.mjs';
import {applyCallReview,callTicket,callTurns,prepareCallReview,recoverCall} from '../../core/memory/call-review.mjs';
import {testWithBge} from '../support/bge.mjs';

const at=new Date(2026,4,1,11,30).getTime(),hour=3600000;
const pair=(user,assistant='知道啦。')=>({user,assistant});
const turns=[pair('我做的望远镜叫栗子号。'),pair('改一下，最喜欢喝桂花乌龙了。'),
  pair('咱俩把那张月亮叫作月球煎饼吧。','再糊就翻面。'),
  ...Array.from({length:12},(_,i)=>pair('调焦第'+i+'次')),pair('明天再问问我拍到月亮没有。')];
const fromCall=t=>({...t,source:'call'});
const persisted=turns.map(fromCall);
const profile=()=>({...initial(at),webMode:'manual',notes:[
  {text:'最喜欢喝冰美式',pinned:false},{text:'固定称呼小林',pinned:true}]});
const note=(turn,text,quote,replace=0,kind='fact')=>({turn,text,quote,replace,kind});
const outcome=()=>({summary:'栗子号拍糊了月亮，两人叫它月球煎饼。',notes:[
  note(1,'望远镜叫栗子号','望远镜叫栗子号'),
  note(2,'最喜欢喝桂花乌龙','最喜欢喝桂花乌龙',1),
  note(3,'和 Astra 约好把拍糊的月亮叫作月球煎饼','月球煎饼',0,'moment')],
  followUps:[{turn:16,quote:'明天再问问我拍到月亮没有',topic:'后来拍到月亮了吗',hours:24}],tokens:1800});
function memoryStore(data=profile()){
  let value=structuredClone(data);
  return {load:()=>structuredClone(value),save:next=>{value=structuredClone(next);}};
}
const local={prune(){},sync(){},mode:'fixture',async search(d){
  return d.notes.map((n,i)=>({...n,ref:i+1}));
}};
function setup({storage=memoryStore(),localStart,...extra}={}){
  const messages=[],queries=[],reports=[],requests=[];
  let hooks,i=0;
  const bot=createDialogue({owner:'fixture',now:()=>at,openStorage:()=>storage,
    send:async(_target,text)=>messages.push(text),report:(name,fields)=>reports.push({name,...fields}),
    voiceFactory:ops=>{hooks=ops;return {stop(){}};},recall:local,
    ask:async(history,question,ctx)=>{queries.push({history,question,ctx});return {out:'好。'};},
    reviewCall:async payload=>{requests.push(payload);return outcome();},...extra});
  if(localStart)bot.localReady(localStart);
  else bot.ready();
  return {bot,hooks,storage,messages,queries,reports,requests,read:()=>storage.load(),
    finish:async(list=turns)=>hooks.onCommit(list,await hooks.readContext()),
    send:content=>bot.handle({kind:'c2c',messageId:String(++i),content,author:{id:'fixture'},
      replyTarget:{scope:'c2c',targetId:'fixture',msgId:String(i)}})};
}
for(const localStart of ['unbound','paused'])test('local call reviews keep context and memories without queuing QQ follow-ups when '+localStart,async()=>{
  const x=setup({localStart,owner:localStart==='paused'?'fixture':undefined});
  await x.finish();
  const saved=x.read();
  assert.equal(saved.turns.length,turns.length);
  assert.equal(saved.callSummary.text,outcome().summary);
  assert(saved.notes.some(n=>n.text==='望远镜叫栗子号'));
  assert.deepEqual(saved.followUps??[],[]);
  assert.equal(x.reports.at(-1).qqState,localStart);
  assert.deepEqual(x.messages,[]);
  x.bot.disconnect();
});
test('all consented exchanges survive restart, latest recap is distinct from the token digest',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'astra-review-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const storage=openVault(dir,randomBytes(32),'unit','fixture');
  const digest={text:'以前聊过相机。',turns:18,passes:1};
  storage.save({...profile(),digest,turns:[pair('以前的 QQ 消息')]});
  const x=setup({storage});
  await x.finish();
  assert.equal(x.requests.length,1);
  assert.deepEqual(x.requests[0].turns,persisted);
  assert.doesNotMatch(JSON.stringify(x.requests[0]),/以前的 QQ 消息|以前聊过相机/);
  assert.equal(x.messages.length,0);
  assert.doesNotMatch(JSON.stringify(x.reports),/栗子号|桂花乌龙|月球煎饼|调焦/);
  assert.equal(readdirSync(dir).length,1);
  assert.equal(readFileSync(join(dir,readdirSync(dir)[0])).includes(Buffer.from('栗子号')),false);
  const saved=x.read();
  assert.deepEqual(saved.digest,digest);
  assert.deepEqual(saved.turns.slice(1),persisted);
  assert.deepEqual(saved.pendingCalls,[]);
  assert.deepEqual(saved.callSummary,{text:outcome().summary,turns:16,at});
  assert.deepEqual(saved.notes.map(n=>n.text),['固定称呼小林',...outcome().notes.map(n=>n.text)]);
  assert.deepEqual(saved.followUps,[{id:1,topic:outcome().followUps[0].topic,at:at+24*hour,createdAt:at}]);
  assert.equal(context(saved,at+23*hour,'active').topic,'');
  assert.equal(context(saved,at+24*hour,'active').topic,saved.followUps[0].topic);
  x.bot.disconnect();
  const y=setup({storage});
  await y.send('/摘要');
  assert.match(y.messages.at(-1),/通话摘要 · 16 轮.*月球煎饼.*早期对话摘要 · 18 轮/s);
  await y.send('继续聊聊');
  assert.equal(y.queries[0].history.length,34);
  assert.equal(y.queries[0].history[2].content,turns[0].user);
  assert.match(y.queries[0].ctx.callSummary,/栗子号/);
  assert.equal(y.queries[0].ctx.summary,digest.text);
  const seed=await y.hooks.readContext();
  assert.deepEqual(seed.turns,y.read().turns);
  assert.match(JSON.stringify(liveSession(seed).input),/月球煎饼/);
  await y.hooks.delegate({question:'今天继续吗？',alive:()=>true,history:[],hybrid:true});
  assert.match(y.queries.at(-1).ctx.callSummary,/栗子号/);
  assert.equal(y.requests.length,0);
  await y.send('/清空');
  assert.equal(y.read().callSummary,null);
  assert.equal(y.read().notes.length,4);
  assert.deepEqual(y.read().turns,[]);
});

test('raw context is available while analysis is stalled, even across token compression',async()=>{
  const work=Promise.withResolvers(),started=Promise.withResolvers(),parts=[];
  const policy={...limits,window:30000,maxInput:30000,reserve:1024};
  const x=setup({reviewCall:async p=>{started.resolve(p);return work.promise;},
    contextPolicy:policy,count:async()=>threshold(policy),
    summarize:async(_prior,part)=>{parts.push(...part);return {summary:'压缩了通话开头。'};}});
  const done=x.finish();
  const request=await started.promise;
  assert.deepEqual(request.turns,persisted);
  assert.deepEqual(x.read().turns,persisted);
  assert.equal(x.read().pendingCalls.length,1);
  assert.doesNotMatch(JSON.stringify(x.read().pendingCalls),/栗子号/);
  await x.send('/摘要');
  assert.match(x.messages.at(-1),/正在整理/);
  await x.send('马上接着聊');
  assert.equal(x.queries.length,1);
  assert.deepEqual([...parts,...x.read().turns.slice(0,-1)],persisted);
  work.resolve(outcome());await done;
  assert.equal(x.read().digest.turns,parts.length);
  assert.equal(x.read().turns.at(-1).user,'马上接着聊');
  assert.equal(x.read().callSummary.turns,16);
});

test('spoken phrases cannot erase other turns or block a memory and follow-up across restart',async()=>{
  const first='我忘记和你说了，我的猫叫月饼。',last='别忘记明天问我猫粮到了没有。';
  const list=[first,'不要保存','这通电话别记','不要把它写入记忆','記録しないで','do not save this','这个名字要保密',last].map(s=>pair(s));
  const storage=memoryStore();
  const x=setup({storage,reviewCall:async p=>{
    assert.deepEqual(p.turns,list.map(fromCall));
    return {summary:'聊了月饼和猫粮。',notes:[note(1,'猫叫月饼','我的猫叫月饼')],
      followUps:[{turn:list.length,quote:'明天问我猫粮到了没有',topic:'猫粮到货了吗',hours:24}]};
  }});
  await x.finish(list);x.bot.disconnect();
  const y=setup({storage});
  assert.deepEqual(y.read().turns,list.map(fromCall));
  assert.equal(y.read().notes.at(-1).text,'猫叫月饼');
  assert.equal(y.read().followUps[0].topic,'猫粮到货了吗');
  assert.deepEqual((await y.hooks.readContext()).turns,list.map(fromCall));
  await y.send('这个别记，我要去散步');
  assert.deepEqual(y.read().turns,list.map(fromCall));
  assert.equal(y.queries[0].history[0].content,first);
  y.bot.disconnect();
});

test('sensitive material and media are filtered per turn before persistence or review',async()=>{
  const x=setup();
  await x.finish([...turns,pair('验证码是 123456'),pair('不重要','https://example.org'),
    pair('data:image/jpeg;base64,raw'),pair('只有前半句',''),pair('含有音频','data:audio/wav;base64,raw'),
    {...pair('收到啦'),frame:'image',audio:'pcm'}]);
  assert.deepEqual(x.read().turns,[...persisted,fromCall(pair('收到啦'))]);
  assert.deepEqual(x.requests[0].turns,x.read().turns);
  assert.equal(callTurns([null,{},pair('   ')]).length,0);
});

test('no evidence from Astra, unselected references, pinned overwrites, duplicate or sensitive notes',async()=>{
  const result=outcome();
  result.notes.push(note(3,'单方猜测','再糊就翻面'),note(1,'错误轮号','月球煎饼'),
    note(1,'尝试覆盖手动条目','望远镜',2),note(1,'错误引用','望远镜',37),
    note(1,'地址 https://example.com','望远镜'),note(1,'望远镜叫栗子号','望远镜'),
    note(1,'猜一个隐藏编号','望远镜',3));
  result.followUps[0].quote='再糊就翻面';
  const storage=memoryStore({...profile(),notes:[...profile().notes,{text:'隐藏条目',pinned:false}]});
  const x=setup({storage,reviewCall:async()=>result,recall:{...local,search:async d=>(await local.search(d)).slice(0,2)}});
  await x.finish();
  assert.deepEqual(x.read().notes.map(n=>n.text),['固定称呼小林','隐藏条目',...outcome().notes.map(n=>n.text)]);
  assert.deepEqual(x.read().followUps,[]);
  assert.equal(x.read().notes[0].pinned,true);
});

test('clearing or forgetting during review cancels in-flight and queued work, even with a late reply',async()=>{
  for(const cmd of ['/清空','/忘记 1','/清空记忆 确认']){
    const work=Promise.withResolvers(),started=Promise.withResolvers();
    let count=0;
    const x=setup({reviewCall:async p=>{count++;started.resolve(p);return work.promise;}});
    const done=x.finish();
    const {signal}=await started.promise;
    const later=x.finish();await flush();
    assert.equal(x.read().pendingCalls.length,2);
    await x.send(cmd);
    assert.equal(signal.aborted,true);
    work.resolve(outcome());await Promise.all([done,later]);
    const d=x.read();
    assert.equal(count,1);
    assert.deepEqual(d.pendingCalls,[]);
    assert.deepEqual(d.turns,[]);
    assert.equal(d.callSummary,null);
    assert.deepEqual(d.followUps,[]);
    assert.equal(d.notes.length,cmd==='/清空'?2:cmd==='/忘记 1'?1:0);
    assert.doesNotMatch(JSON.stringify(d),/栗子号|桂花乌龙/);
  }
});

test('the original exchange survives errors and reconnect never retries a completed failure',async()=>{
  for(const result of [null,{}, {...outcome(),summary:'https://example.net/private'}, {...outcome(),notes:null}]){
    const x=setup({reviewCall:async()=>{if(!result)throw new Error('offline');return result;}});
    await x.finish();
    assert.deepEqual(x.read().turns,persisted);
    assert.deepEqual(x.read().notes,profile().notes);
    assert.equal(x.read().callSummary,null);assert.deepEqual(x.read().followUps,[]);
    await x.send('/摘要');
    assert.match(x.messages[0],/未完成/);
    x.bot.disconnect();
    const y=setup({storage:x.storage});await flush();
    assert.equal(y.requests.length,0);
  }
});

test('resume uses verified ranges only and an interrupted request gets one recovery attempt',async()=>{
  const first=Promise.withResolvers(),started=Promise.withResolvers();
  const x=setup({reviewCall:async p=>{started.resolve(p);return first.promise;}});
  const done=x.finish();const {signal}=await started.promise;
  await x.send('刚聊完');x.bot.disconnect();
  assert.ok(signal.aborted);
  const earlier=x.read();
  const y=setup({storage:x.storage});await flush();
  assert.deepEqual(y.requests[0].turns,persisted);
  assert.equal(y.read().pendingCalls.length,0);
  assert.equal(y.read().callSummary.turns,16);
  assert.equal(y.read().turns.at(-1).user,'刚聊完');
  first.resolve({...outcome(),summary:'旧请求晚到了。'});await done;
  assert.equal(y.read().callSummary.text,outcome().summary);
  const ticket=earlier.pendingCalls[0];
  assert.deepEqual(recoverCall(ticket,[pair('来自 QQ'),...turns]),[]);
  assert.deepEqual(recoverCall(ticket,turns,{turns:1}),[]);
  assert.deepEqual(recoverCall(callTicket(3,turns,at,true),turns,{turns:3}),persisted);
  for(const damaged of [{...ticket,retried:true},{...ticket,signature:'mismatch'},null]){
    const z=setup({storage:memoryStore({...earlier,pendingCalls:[damaged]})});
    await flush();
    assert.equal(z.requests.length,0);
    assert.deepEqual(z.read().pendingCalls,[]);
    assert.deepEqual(z.read().turns,earlier.turns);
  }
});

test('late edits never overwrite pins, a newer QQ correction, or a disabled follow-up',async()=>{
  for(const pin of [false,true]){
    const work=Promise.withResolvers(),started=Promise.withResolvers();
    const x=setup({reviewCall:async()=>{started.resolve();return work.promise;},
      ask:async()=>({out:'好。',notes:[{text:'最喜欢喝水',quote:'最喜欢喝水',replace:1}],
        followUps:[{topic:'朋友聚会',hours:5,quote:'最喜欢喝水'}]})});
    const done=x.finish();await started.promise;
    if(pin){
      await x.send('/记住 最喜欢喝冰美式');
      assert.equal(x.bot.configure('proactive',false),'ok');
      assert.equal(x.bot.configure('proactive',true),'ok');
    }else await x.send('我最喜欢喝水。');
    work.resolve(outcome());await done;
    assert.equal(x.read().notes.some(n=>n.text==='最喜欢喝桂花乌龙'),false);
    if(pin){
      assert.ok(x.read().notes.find(n=>n.text==='最喜欢喝冰美式').pinned);
      assert.deepEqual(x.read().followUps,[]);
    }else{
      assert.ok(x.read().notes.some(n=>n.text==='最喜欢喝水'));
      assert.deepEqual(x.read().followUps.map(f=>f.topic),['朋友聚会',outcome().followUps[0].topic]);
    }
  }
});

test('small token batches preserve early memories, support later corrections, and fail atomically',async()=>{
  const data=profile(),before=structuredClone(data),calls=[];
  const list=[pair('新望远镜叫白帆'),pair('我最喜欢喝红茶'),pair('更正一下，我最喜欢喝乌龙')];
  const config={data,turns:list,at,recall:local,policy:{...limits,batchTokens:1},signal:new AbortController().signal};
  const review=await prepareCallReview({...config,reviewCall:async p=>{
    calls.push(p);
    const i=calls.length;
    const replace=i===1?0:i===2?1:p.notes.find(n=>n.text==='最喜欢喝红茶').ref;
    return {summary:'通话前段和第'+i+'部分',notes:[note(1,['望远镜叫白帆','最喜欢喝红茶','最喜欢喝乌龙'][i-1],p.turns[0].user,replace)]};
  }});
  assert.deepEqual(calls.flatMap(p=>p.turns),list);
  assert.deepEqual(calls.map(p=>p.previous),['','通话前段和第1部分','通话前段和第2部分']);
  const merged=applyCallReview(data,review,true,at);
  assert.deepEqual(merged.notes.map(n=>n.text),['固定称呼小林','望远镜叫白帆','最喜欢喝乌龙']);
  assert.equal(merged.callSummary.turns,3);
  await assert.rejects(prepareCallReview({...config,reviewCall:async p=>{
    if(p.previous)throw new Error('second batch failed');
    return {summary:'白帆已命名',notes:[note(1,'望远镜白帆','白帆')]};
  }}),/second batch/);
  assert.deepEqual(data,before);
});

test('review requests have no tools/media, use strict output and refuse incomplete data',async t=>{
  const bodies=[];
  const results=[{status:'completed',output:[{type:'message',content:[{text:JSON.stringify(outcome())}]}]},
    {status:'incomplete',output:[]},{status:'completed',output:[{type:'message',content:[{refusal:'no'}]}]},
    {status:'completed',output:[{type:'message',content:[{text:'invalid'}]}]},
    {status:'completed',output:[{type:'message',content:[{text:'{"out":"行呀。"}'}]}]}];
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    assert.equal(url,'https://api.openai.com/v1/responses');
    bodies.push(JSON.parse(opts.body));return Response.json(results.shift());
  });
  const input={turns,notes:[],time:'今天',signal:new AbortController().signal};
  const result=await reviewCall('test',input);
  assert.equal(result.summary,outcome().summary);
  assert.equal(bodies[0].store,false);
  assert.equal(bodies[0].tools,undefined);
  assert.equal(bodies[0].text.format.strict,true);
  assert.equal(bodies[0].input.length,2);
  assert.equal(JSON.parse(bodies[0].input[1].content).本段.length,16);
  for(let i=0;i<3;i++)assert.equal((await reviewCall('test',input)).summary,undefined);
  await answer('test',[],'继续吗',{mode:'chat',callSummary:result.summary,notes:[],web:{reason:'off'}});
  assert.ok(bodies.at(-1).input.at(-2).content.includes(result.summary));
  assert.equal(bodies.at(-1).input.at(-1).content,'继续吗');
});

testWithBge('the local index drops replaced notes and retrieves a shared moment after restart',async()=>{
  const x=setup({recall:createRecall()});
  await x.finish();
  const data=x.read(),recall=createRecall();
  assert.equal(Object.keys(data.vectorIndex.rows).length,data.notes.length);
  assert.ok(data.notes.some(n=>n.text==='最喜欢喝桂花乌龙'));
  const matches=await recall.search(data,'月球煎饼',{explicit:true});
  assert.ok(matches.some(n=>n.text.includes('月球煎饼')));
  assert.doesNotMatch(JSON.stringify(data.notes),/冰美式/);
});
