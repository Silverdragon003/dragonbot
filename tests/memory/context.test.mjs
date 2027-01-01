import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,readdirSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createContext,historySize,limits,threshold,readDigest,tailStart} from '../../core/memory/context.mjs';
import {history,initial,savedTurns} from '../../core/memory/memory.mjs';
import {createDialogue} from '../../apps/server/dialogue.mjs';
import {openVault} from '../../platform/storage/vault.mjs';
import {answer,countInput,summarize,frames} from '../../providers/llm/model.mjs';

const policy={...limits,window:30000,maxInput:30000,reserve:1024};
const full=threshold(policy);
const usage={input:3500,cached:1500,written:1200};
const oldSummary={text:'约好下次看星星。',turns:9,passes:1};
const sample=(n=100)=>Array.from({length:n},(_,i)=>({user:'话题'+String(i).padStart(5,'0'),assistant:'一条完整的回答。'}));
const fake=async()=>({out:'新回复',tokens:3610,usage});
const summarizeFixture=async()=>({summary:'用户把望远镜改名为白帆。',tokens:6789,usage:{input:6000,cached:0,written:0}});
const inbound=(id,content,owner='owner')=>({kind:'c2c',messageId:String(id),content,author:{id:owner},
  replyTarget:{scope:'c2c',targetId:owner,msgId:String(id)}});
function fixture(options={}){
  let saved={...initial(Date.now()),turns:sample(),digest:oldSummary,webMode:'manual',multiReply:false,
    notes:[{text:'我喜欢天文',pinned:true}]};
  const vault={load:()=>structuredClone(saved),save:d=>{saved=structuredClone(d);}};
  const storage=options.openStorage?.('owner')??vault;
  if(!storage.load())storage.save(saved);
  const states=[],sent=[],requests=[],summaries=[];
  const config={owner:'owner',openStorage:()=>storage,contextPolicy:policy,
    count:async()=>full,report:(name,d)=>states.push({name,...d}),
    ask:async(h,q,c)=>{requests.push({h,q,c});return fake();},
    summarize:async(prior,batch)=>{summaries.push({prior,batch});return summarizeFixture();},
    send:async(target,text)=>sent.push(text),...options};
  function start(){const d=createDialogue(config);d.ready();return d;}
  return {bot:start(),start,storage,requests,states,sent,summaries};
}
function direct(custom={}){
  const commits=[],answers=[],parts=[];
  const m=createContext({policy,count:async()=>full,summarize:async(prior,batch)=>{
    parts.push({prior,batch});return summarizeFixture();
  },...custom});
  const run=opts=>m.run({turns:sample(),query:'接着聊',ctx:{mode:'chat'},
    ask:async(h,q,c)=>{answers.push({h,q,c});return fake();},
    commit:(d,t)=>{commits.push({d,t});return true;},...opts});
  return {m,run,commits,answers,parts};
}
test('The actual model threshold is 861k, not a number of turns, characters or cumulative tokens',async()=>{
  assert.equal(threshold(),861000);
  assert.equal(threshold({...limits,maxInput:120000}),111808);
  const normal=sample(250);
  let measures=0;
  const x=direct({policy:limits,count:async()=>{measures++;return full;}});
  await x.run({turns:normal});
  assert.equal(measures,0);
  assert.equal(x.answers[0].h.length,500);
  assert.equal(x.parts.length,0);
  assert.equal(x.m.stats(normal).contextTurns,250);
  assert.equal(x.m.stats(normal).lastInput,usage.input);
  assert.equal(x.m.stats(normal).lastCached,usage.cached);
  assert.equal(x.m.stats(normal).lastWritten,usage.written);
});
test('A precise count just under the trigger keeps everything, including all the newest messages',async()=>{
  let n=0;
  const x=direct({count:async(h,t,c)=>{
    n++;assert.equal(h.length,200);assert.equal(c.summary,oldSummary.text);
    assert.equal(t,'接着聊');return full-1;
  }});
  await x.run({digest:oldSummary});
  assert.equal(n,1);assert.equal(x.answers[0].h.length,200);
  assert.equal(x.parts.length,0);assert.equal(x.commits.length,0);
});
test('A successful reduction includes the earlier digest, never splits turns, keeps a 15% tail and reports real usage',async()=>{
  const x=direct();
  const turns=sample();
  await x.run({turns,digest:oldSummary});
  assert.equal(x.parts.length,1);
  assert.equal(x.parts[0].prior,oldSummary.text);
  assert.deepEqual(x.parts[0].batch,turns.slice(0,85));
  assert.deepEqual(x.commits[0].t,turns.slice(85));
  assert.equal(x.commits[0].d.turns,94);
  assert.equal(x.commits[0].d.passes,2);
  assert.equal(x.answers[0].c.summary,x.commits[0].d.text);
  assert.deepEqual(x.answers[0].h,history(turns.slice(85)));
  const report=x.m.stats(x.commits[0].t,x.commits[0].d);
  assert.equal(report.allInput,9500);
  assert.equal(report.allCached,1500);
  assert.equal(report.lastTurns,15);
  assert.equal(report.temporary,false);
  assert.equal(tailStart(turns,0),99);
  assert.deepEqual(readDigest(x.commits[0].d),x.commits[0].d);
});
test('Selection is by token weight, not percentage of turns. The most recent pair is indivisible',async()=>{
  const t=sample(50);t.at(-1).user='长'.repeat(5000);
  const x=direct();await x.run({turns:t});
  assert.equal(x.commits[0].t.length,1);
  assert.deepEqual(x.answers[0].h,history([t.at(-1)]));
  assert.equal(x.parts[0].batch.length,49);
  const y=direct();await y.run({turns:t.slice(-1)});
  assert.equal(y.parts.length,0);
  assert.equal(y.answers[0].h.length,2);
});
test('Batch aggregation is chronological and published only after the last successful model reply',async()=>{
  const done=[],seen=[];
  const x=direct({policy:{...policy,batchTokens:300},summarize:async(prior,batch)=>{
    if(seen.length)assert.equal(prior,'已整理批次'+seen.length);
    seen.push(batch);assert.equal(done.length,0);
    return {summary:'已整理批次'+seen.length};
  }});
  const t=sample();
  await x.run({turns:t,commit:(d,tail)=>{done.push({d,tail});return true;}});
  assert.ok(seen.length>1);assert.deepEqual(seen.flat(),t.slice(0,85));
  assert.equal(done.length,1);assert.equal(done[0].d.text,'已整理批次'+seen.length);
  assert.equal(done[0].d.turns,85);
});
test('Unknown count, network failure, invalid structured summary and failed later batch preserve original history',async()=>{
  for(const mode of ['count','invalid','incomplete','secret','partial','timeout']){
    let batches=0;
    const x=direct({policy:{...policy,batchTokens:350},count:async()=>{
      if(mode==='count')throw Error('unavailable');return full;
    },summarize:async()=>{
      batches++;
      if(mode==='timeout'||(mode==='partial'&&batches===2))throw Error('unavailable');
      if(mode==='invalid')return {summary:'很长'.repeat(1800)};
      if(mode==='incomplete')return {summary:''};
      if(mode==='secret')return {summary:'sk-'+'A'.repeat(50)};
      return summarizeFixture();
    }});
    const turns=sample(),clone=structuredClone(turns);
    await x.run({turns,digest:oldSummary});
    assert.deepEqual(turns,clone);assert.equal(x.commits.length,0);
    assert.equal(x.answers[0].c.summary,oldSummary.text);
    assert.equal(x.m.stats(turns).temporary,true);
    assert.ok(x.answers[0].h.length>0);
    assert.equal(x.answers[0].h.at(-2).content,turns.at(-1).user);
    if(mode==='partial')assert.equal(batches,2);
    if(mode==='count')assert.equal(batches,0);
  }
});
test('Transient failure backs off, retries later, and never attempts compaction for proactive chat',async()=>{
  let ms=1000000,batches=0;
  const x=direct({now:()=>ms,summarize:async()=>{
    if(++batches===1)throw Error('timeout');return summarizeFixture();
  }});
  await x.run();await x.run();assert.equal(batches,1);
  assert.equal(x.m.stats([]).summaryFailed,true);
  ms+=310000;
  await x.run({ctx:{mode:'active'}});assert.equal(batches,1);
  await x.run();assert.equal(batches,2);
  assert.equal(x.m.stats([]).summaryFailed,false);assert.equal(x.commits.length,1);
});
test('A context overflow is recovered once. Other API errors are not repeated or treated as pressure',async()=>{
  for(const [code,times] of [['context_length_exceeded',2],['too_many_input_tokens',2],['rate_limit_exceeded',1],['invalid_api_key',1]]){
    let requests=0;
    const x=direct({policy:limits});
    const p=x.run({ask:async h=>{
      if(++requests===1)throw Object.assign(new Error('api'),{code});
      assert.equal(h.length,30);
      return fake();
    }});
    if(times===1)await assert.rejects(p);else await p;
    assert.equal(requests,times);assert.equal(x.commits.length,times-1);
  }
});

test('A real encrypted vault reloads the digest, a full recent tail, and preferences. /摘要 stays local to the owner',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'astra-digest-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const key=randomBytes(32);
  let amount=full;
  const x=fixture({openStorage:owner=>openVault(dir,key,'astra-fixture',owner),count:async()=>amount});
  await x.bot.handle(inbound('m1','你记得什么？'));
  const d=x.storage.load();
  assert.equal(x.summaries.length,1);
  assert.equal(d.digest.turns,94);
  assert.equal(d.turns.length,16);
  assert.equal(d.turns[0].user,'话题00085');
  assert.equal(x.requests[0].h.length,30);
  assert.equal(d.notes[0].text,'我喜欢天文');
  assert.equal(d.multiReply,false);assert.equal(d.webMode,'manual');
  assert.equal(x.states.at(-1).tokens,10399);
  assert.equal(x.states.at(-1).calls,2);
  assert.equal(x.states.at(-1).lastInput,3500);
  assert.equal(x.states.at(-1).lastCached,1500);
  assert.doesNotMatch(JSON.stringify(x.states),/望远镜|话题00085|白帆/);
  const files=readdirSync(dir);assert.equal(files.length,1);
  const bytes=readFileSync(join(dir,files[0]));
  assert(!bytes.includes('望远镜'));assert(!bytes.includes('话题00085'));
  assert.equal(openVault(dir,key,'astra-fixture','other').load(),null);
  amount=full-1;
  const b=x.start();
  await b.handle(inbound('other','/摘要','other'));
  assert.equal(x.sent.length,1);
  await b.handle(inbound('control','/摘要'));
  assert.match(x.sent.at(-1),/白帆/);
  assert.equal(x.requests.length,1);
  assert.equal(x.storage.load().turns.length,16);
  await b.handle(inbound('m2','继续'));
  assert.equal(x.requests.at(-1).c.summary,d.digest.text);
  assert.equal(x.requests.at(-1).h.length,32);
  assert.equal(x.summaries.length,1);
  await b.handle(inbound('show','/上下文'));
  assert.match(x.sent.at(-1),/摘要覆盖 94 轮/);
  assert.match(x.sent.at(-1),/缓存命中 1500/);
  await b.handle(inbound('reset','/清空'));x.start();
  assert.equal(x.storage.load().digest,null);
  assert.deepEqual(x.storage.load().turns,[]);
  assert.equal(x.storage.load().notes.length,1);
});
test('Erasing a note or all memories also clears summaries and old context; private turns never enter summaries',async()=>{
  for(const cmd of ['/忘记 1','/清空记忆 确认','/reset']){
    const x=fixture();
    await x.bot.handle(inbound('reset',cmd));
    const d=x.storage.load();assert.equal(d.digest,null);assert.equal(d.turns.length,0);
    const b=x.start();await b.handle(inbound('local','/摘要'));
    assert.doesNotMatch(x.sent.at(-1),/星星/);assert.equal(x.summaries.length,0);
  }
  const y=fixture({count:async()=>full-1});
  await y.bot.handle(inbound('private','别保存这条，今晚去散步'));
  await y.bot.handle(inbound('next','天气不错'));
  assert.doesNotMatch(JSON.stringify(y.requests.at(-1).h),/去散步/);
  assert.doesNotMatch(JSON.stringify(y.storage.load()),/去散步/);
  const z=direct();
  const rows=sample();rows[0].user='不要保存这条';rows[1].assistant='data:image/png;base64,not-real';
  await z.run({turns:rows});
  assert.doesNotMatch(JSON.stringify(z.parts),/不要保存|base64/);
});
test('A cancelled request cannot publish its pending digest after reconnect or overwrite a subsequent clear',async()=>{
  const release=Promise.withResolvers(),started=Promise.withResolvers();
  const x=fixture({summarize:async()=>{started.resolve();await release.promise;return summarizeFixture();}});
  const first=x.bot.handle(inbound('first','之前的话'));
  await started.promise;
  x.bot.disconnect();x.bot.ready();
  release.resolve();await first;
  assert.equal(x.storage.load().turns.length,100);
  assert.deepEqual(x.storage.load().digest,oldSummary);assert.equal(x.sent.length,0);
  await x.bot.handle(inbound('second','/清空'));
  assert.equal(x.storage.load().digest,null);assert.equal(x.storage.load().turns.length,0);
});
test('A disk error at commit leaves the old vault intact. An unreadable digest is not silently discarded.',async()=>{
  let saved={...initial(Date.now()),turns:sample(),digest:oldSummary};
  const openStorage=()=>({load:()=>structuredClone(saved),save:d=>{
    if(d.digest?.passes>1)throw Error('storage failed');
    saved=structuredClone(d);
  }});
  const x=fixture({openStorage});
  await x.bot.handle(inbound('a','测试'));
  assert.deepEqual(saved.digest,oldSummary);assert.equal(saved.turns.length,100);
  assert.equal(x.requests.length,0);assert.equal(x.states.at(-1).name,'memoryError');
  saved.digest={text:'',turns:19,passes:1};
  x.start();
  assert.equal(x.states.at(-1).name,'memoryError');
  assert.equal(saved.digest.turns,19);
});
test('Fallback selections do not drop raw turns from encrypted storage or pollute long-term notes',async()=>{
  const x=fixture({summarize:async()=>{throw Error('offline');}});
  await x.bot.handle(inbound(1,'接着讲'));
  assert.equal(x.requests.length,1);
  assert.ok(x.requests[0].h.length<200);
  assert.equal(x.requests[0].h.at(-2).content,'话题00099');
  assert.equal(x.requests[0].c.summary,oldSummary.text);
  assert.equal(x.storage.load().turns.length,101);
  assert.deepEqual(x.storage.load().digest,oldSummary);
  assert.equal(x.states.at(-1).temporary,true);
  assert.equal(x.states.at(-1).summaryFailed,true);
  await x.bot.handle(inbound(2,'/上下文'));
  assert.match(x.sent.at(-1),/临时/);
});
test('Preflight can use a smaller configured model window, without measuring short requests twice',async()=>{
  const t=sample(6000);
  const size=historySize(t);let measured=0;
  assert.ok(size.ceiling>300000);
  const x=direct({policy:{...limits,window:320000,maxInput:300000},
    count:async()=>{measured++;return 140000;}});
  await x.run({turns:t,ask:async()=>({out:'好',usage:{input:140000,cached:0,written:1}})});
  assert.equal(measured,1);
  t.push({user:'再聊',assistant:'好'});
  await x.run({turns:t});assert.equal(measured,1);
  assert.equal(x.answers[0].h.length,12002);
});

test('Stable API prefix, four or fewer cache boundaries, matching count schema and actual cache reads',async t=>{
  const requests=[];
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    const b=JSON.parse(init.body);requests.push({url,b});
    if(url.endsWith('input_tokens'))return Response.json({input_tokens:7621});
    return Response.json({status:'completed',usage:{total_tokens:7720,input_tokens:7621,input_tokens_details:{
      cached_tokens:7420,cache_write_tokens:65}},output:[{type:'message',content:[{text:'{"out":"好"}'}]}]});
  });
  const rows=sample(130);
  const h=history(rows),original=structuredClone(h);
  const ctx={time:'较早时间',summary:'测试摘要',notes:[{text:'旧的检索结果',ref:1}],web:{plan:true}};
  assert.equal(await countInput('offline',h,'问题甲',ctx),7621);
  const r=await answer('offline',h,'问题甲',ctx);
  assert.deepEqual(r.usage,{input:7621,cached:7420,written:65});
  await answer('offline',h,'问题乙',{...ctx,time:'较晚时间',notes:[{text:'新的检索结果',ref:8}]});
  assert.deepEqual(h,original);
  const [countBody,a,b]=requests.map(x=>x.b);
  assert.deepEqual(countBody.input,a.input);assert.deepEqual(countBody.text,a.text);
  assert.equal(countBody.max_output_tokens,undefined);
  assert.equal(countBody.prompt_cache_options,undefined);
  assert.equal(a.store,false);
  assert.equal(a.input[0].role,'developer');
  assert.ok(a.input[1].content.includes('测试摘要'));
  assert.deepEqual(a.input.slice(0,-2),b.input.slice(0,-2));
  assert.doesNotMatch(JSON.stringify(a.input.slice(0,-2)),/较早时间|旧的检索结果|问题甲/);
  assert.ok(a.input.at(-2).content.includes('旧的检索结果'));
  assert.equal(a.input.at(-1).content,'问题甲');
  assert.deepEqual(a.prompt_cache_options,{mode:'explicit',ttl:'30m'});
  const marked=a.input.filter(i=>Array.isArray(i.content)&&i.content[0].prompt_cache_breakpoint);
  assert.equal(marked.length,4);
  assert.ok(marked.every(i=>['user','developer'].includes(i.role)));
  assert.ok(!a.instructions);
});
test('Long compact frames preserve all strings, roles, recent pairs and chronological order',()=>{
  const t=sample(2300);
  t[0].user='["你"]\n\\n { "emoji": "🐉" }';
  t[4].assistant='甲\n乙\n丙';
  const input=history(t);
  const packed=frames(input);
  assert.ok(packed.length<256);
  const result=[];
  let i=0;
  for(;i<packed.length;i++){
    if(!packed[i].content.startsWith('较早的对话原文'))break;
    const pairs=JSON.parse(packed[i].content.slice(packed[i].content.indexOf('[')));
    for(const [user,assistant] of pairs)result.push({user,assistant});
  }
  assert.ok(packed.length-i>=64);
  for(;i<packed.length;i+=2){
    assert.equal(packed[i].role,'user');assert.equal(packed[i+1].role,'assistant');
    result.push({user:packed[i].content,assistant:packed[i+1].content});
  }
  assert.deepEqual(result,t);
});
test('Summarization excludes model tools, raw image data, retrieval context, secrets and external links. Partial results are unusable.',async t=>{
  const seen=[];
  t.mock.method(globalThis,'fetch',async(_url,init)=>{
    seen.push(JSON.parse(init.body));
    return Response.json({status:seen.length===1?'completed':'incomplete',output:[{type:'message',content:[
      {type:'output_text',text:'{"summary":"上次约好看流星。"}'}]}],usage:{total_tokens:100}});
  });
  const old={user:'聊聊流星',assistant:'预报见 https://www.example.org/test\n邮箱 a@b.test'};
  const hidden=[{user:'别记这条',assistant:'秘密内容'},{user:'私人数据',assistant:'data:image/png;base64,AAAA'}];
  const turns=savedTurns([old,...hidden]);
  assert.equal(turns.length,1);
  const first=await summarize('offline','之前聊过北斗七星。',turns);
  assert.equal(first.summary,'上次约好看流星。');assert.equal(first.tokens,100);
  const second=await summarize('offline',first.summary,turns);assert.equal(second.summary,'');
  for(const b of seen){
    assert.equal(b.store,false);assert.equal(b.tools,undefined);
    assert.equal(b.text.format.name,'conversation_digest');
    assert.doesNotMatch(JSON.stringify(b.input),/example\.org|a@b|AAA|秘密内容|长期记忆摘选/);
  }
});
test('A synthetic large vault triggers the real 861k boundary, keeps every eligible pair exactly once, and avoids excessive API items',async()=>{
  const t=sample(16000);
  for(const v of t)v.assistant+='我在望远镜旁边标好了一张星图，可以对照着看。';
  const x=direct({policy:limits,count:async history=>{
    assert.equal(history.length,32000);
    assert.ok(frames(history).length<500);
    return 861000;
  }});
  await x.run({turns:t});
  const tail=x.commits[0].t;
  assert.ok(tail.length>=2399&&tail.length<=2400);
  assert.deepEqual([...x.parts.flatMap(p=>p.batch),...tail],t);
  assert.ok(x.parts.length>2);
  assert.ok(x.parts.every(p=>historySize(p.batch).tokens<=limits.batchTokens));
});

test('A sealed archive has a common marked prefix even when a newly packed group changes the live tail',async t=>{
  const batches=[];
  t.mock.method(globalThis,'fetch',async(_url,init)=>{
    batches.push(JSON.parse(init.body).input);
    return Response.json({output:[{type:'message',content:[{text:'{"out":"好"}'}]}]});
  });
  for(const n of [159,160,161,223,224]){
    await answer('offline',history(sample(n)),'继续',{time:'第'+n+'次'});
  }
  function anchored(input){
    const text=[],anchors=[];
    for(const item of input){
      text.push([item.role,typeof item.content==='string'?item.content:item.content[0].text]);
      if(item.content?.[0]?.prompt_cache_breakpoint)anchors.push(JSON.stringify(text));
    }
    assert.ok(anchors.length<=4);
    return anchors.filter(a=>a.includes('较早的对话原文'));
  }
  const snapshots=batches.map(anchored);
  for(let i=1;i<snapshots.length;i++)assert.ok(snapshots[i].some(x=>snapshots[i-1].includes(x)));
});
test('Stale summary data cannot be injected by a web answer or written as a follow-up or vector note',async()=>{
  const x=fixture({ask:async()=>({out:'',searchQuery:'天气问题'}),
    search:async()=>({out:'公开网页上的信息。',verified:true,usage:{input:180,cached:25,written:0}})});
  await x.bot.handle(inbound('m','/搜索 天气'));
  assert.equal(x.summaries.length,0);assert.equal(x.storage.load().notes.length,1);
  assert.deepEqual(x.storage.load().digest,oldSummary);
  assert.equal(x.states.at(-1).allInput,180);
  assert.equal(x.states.at(-1).lastInput,0);
});
