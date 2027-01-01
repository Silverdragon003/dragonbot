import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,readdirSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createDialogue} from '../../apps/server/dialogue.mjs';
import {answer,reviewCall} from '../../providers/llm/model.mjs';
import {applyCallReview,prepareCallReview} from '../../core/memory/call-review.mjs';
import {command} from '../../plugins/qq/commands.mjs';
import {memoryActions} from '../../core/memory/actions.mjs';
import {initial,learn,context} from '../../core/memory/memory.mjs';
import {dueFollowUp,mergeFollowUps,pruneFollowUps,restoreFollowUps} from '../../core/memory/follow-ups.mjs';
import {openVault} from '../../platform/storage/vault.mjs';
import {limits} from '../../core/memory/context.mjs';

const hour=3600000,base=new Date(2026,5,4,9).getTime();
const topics=['月亮拍清楚了吗','陶杯上釉的效果','新键盘手感如何'];
const plans=[{topic:topics[0],hours:2,quote:'拍月亮'},{topic:topics[1],hours:2,quote:'给陶杯上釉'},
  {topic:topics[2],hours:3,quote:'试试新键盘'}];
const statement='我想拍月亮，给陶杯上釉，还要试试新键盘。';
const voice=plans.map((p,i)=>({...p,turn:i+1}));
const turns=plans.map(p=>({user:'今天我会'+p.quote+'。',assistant:'好呀。'}));
const review=items=>({notes:[],summary:'聊了接下来的几个打算。',followUps:items});
const seeded=()=>{
  const d=initial(base);
  learn(d,statement,{followUps:plans},base);
  return d;
};
function setup({seed=seeded(),decide=()=>({out:'好呀'}),send,storage,analyse=async()=>review(voice)}={}){
  let state=structuredClone(seed),bot,hooks,clock=base,i=0;
  const sent=[],checks=[],reports=[];
  const store=storage||{load:()=>structuredClone(state),save:s=>{state=structuredClone(s);}};
  const read=()=>store.load();
  function boot(){
    bot?.disconnect();
    bot=createDialogue({owner:'owner',now:()=>clock,openStorage:()=>store,
      report:(name,s)=>reports.push([name,s]),voiceFactory:h=>{hooks=h;return {stop(){}};},
      ask:async(_history,s,ctx)=>{checks.push([s,ctx.mode,ctx.topic]);return decide(s,ctx);},
      send:send|| (async(target,s)=>sent.push([!!target.msgId,s])),reviewCall:analyse});
    bot.ready();
  }
  boot();
  return {read,sent,checks,reports,boot,topics:()=>read().followUps.map(f=>f.topic),
    now:h=>{clock=base+h*hour;},tick:async(h,opts)=>{clock=base+h*hour;await bot.tick(opts);},
    hangup:async()=>hooks.onCommit(turns,await hooks.readContext()),
    msg:(content,who='owner')=>{
      const messageId=String(++i);
      return bot.handle({kind:'c2c',author:{id:who},messageId,content,
        replyTarget:{scope:'c2c',targetId:who,msgId:messageId}});
    }};
}

test('migrate an encrypted v2 item, combine with a multi-topic QQ turn, list and cancel by stable number',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'astra-follow-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const storage=openVault(dir,randomBytes(32),'demo','owner');
  const old={...initial(base),follow:{topic:'旧话题',at:base+4*hour}};
  delete old.followUps;delete old.followSeq;
  storage.save(old);
  const x=setup({storage,decide:()=>({out:'好。',followUps:plans})});
  assert.equal('follow' in x.read(),false);
  assert.equal(x.read().followUps[0].at,old.follow.at);
  await x.msg(statement);
  x.boot();
  assert.deepEqual(x.topics(),[...topics,'旧话题']);
  assert.deepEqual(x.read().followUps.map(f=>f.id),[2,3,4,1]);
  const original=x.read().turns;
  await x.msg('/跟进','other');
  assert.equal(x.sent.length,1);
  await x.msg('/跟进');
  assert.match(x.sent.at(-1)[1],/#2.*拍清楚.*#1.*旧话题/s);
  await x.msg('/取消跟进 #3');
  await x.msg('/取消跟进 3');
  await x.msg('/取消跟进 其他');
  assert.equal(x.checks.length,1);
  x.boot();
  assert.deepEqual(x.topics(),[topics[0],topics[2],'旧话题']);
  assert.deepEqual(x.read().turns,original);
  assert.deepEqual(x.read().followUps.map(f=>f.id),[2,4,1]);
  assert.doesNotMatch(JSON.stringify(x.reports),/旧话题|月亮|陶杯|键盘/);
  const files=readdirSync(dir);
  assert.equal(files.length,1);
  assert.ok(!readFileSync(join(dir,files[0])).includes(Buffer.from(topics[0])));
});

test('one decision per opportunity, rotate on silence and unrelated openings, do not chase an unanswered message',async()=>{
  let n=0;
  const x=setup({decide:(_s,ctx)=>{
    if(ctx.mode==='chat')return {out:'收到。'};
    n++;
    if(n===1)return {out:'',followedUp:true};
    if(n===2)return {out:'随手看到一张有趣的画。',followedUp:false};
    return {out:ctx.topic+'？',followedUp:true};
  }});
  await x.tick(2);
  assert.equal(x.sent.length,0);
  assert.deepEqual(x.topics(),topics);
  x.boot();await x.tick(3.5);
  assert.deepEqual(x.topics(),topics);
  await x.tick(6);
  assert.equal(x.sent.length,1);
  await x.msg('/跟进');
  assert.equal(x.read().waiting,true);
  await x.msg('好');
  await x.tick(7.5);
  assert.deepEqual(x.topics(),topics.slice(0,2));
  await x.msg('试过了');await x.tick(8.75);
  assert.equal(x.read().pushed,2);
  await x.tick(9);await x.msg('拍好了');
  assert.deepEqual(x.topics(),[topics[1]]);
  await x.tick(10.5);
  assert.deepEqual(x.topics(),[]);
  assert.deepEqual(x.checks.filter(c=>c[1]==='active').map(c=>c[2]),[...topics,topics[0],topics[1]]);
  assert.equal(x.sent.filter(([reply])=>!reply).length,4);
});

test('test messages, a failed send and unrelated responses never consume a due subject',async()=>{
  const x=setup({decide:()=>({out:'测试一下',followedUp:true})});
  await x.tick(4,{test:true});
  assert.equal(x.checks[0][2],'');assert.deepEqual(x.topics(),topics);
  const y=setup({decide:()=>({out:'有进展吗',followedUp:true}),send:async()=>{throw new Error('timeout');}});
  await y.tick(4);y.boot();await y.tick(8);
  assert.deepEqual(y.topics(),topics);assert.equal(y.read().enabled,false);assert.equal(y.checks.length,1);
  const z=setup({decide:s=>({out:'我知道了。',followedUp:s==='月亮拍好了'})});
  z.now(3);await z.msg('晚上好');
  assert.deepEqual(z.topics(),topics);
  await z.msg('月亮拍好了');
  assert.deepEqual(z.topics(),topics.slice(1));
});

test('a multi-topic call merges into newer QQ plans, even when one shared topic was cancelled mid-review',async()=>{
  const started=Promise.withResolvers(),wait=Promise.withResolvers();
  const x=setup({seed:initial(base),analyse:async()=>{started.resolve();return wait.promise;},
    decide:()=>({out:'好。',followUps:[plans[0],{...plans[1],hours:10}]})});
  const done=x.hangup();
  await started.promise;
  x.now(1);
  await x.msg(statement);
  await x.msg('/取消跟进 1');
  wait.resolve(review([...voice,{...voice[0],topic:'没有依据的事',quote:'别人说的'}]));
  await done;x.boot();
  assert.deepEqual(x.topics(),[topics[2],topics[1]]);
  assert.deepEqual(x.read().followUps.map(f=>f.at),[base+3*hour,base+11*hour]);
  assert.deepEqual(x.read().pendingCalls,[]);
  assert.deepEqual(x.read().followUps.map(f=>f.id),[3,2]);
});

test('call batches accumulate, independently reject invalid evidence and update repeated topics',async()=>{
  const data=initial(base);let i=0;
  const result=await prepareCallReview({data,turns,at:base,signal:new AbortController().signal,
    policy:{...limits,batchTokens:1},reviewCall:async()=>{
      const f={...plans[i++],turn:1};
      return review([f,{...f,topic:'凭空想象',quote:'对方没说过'},{...f,topic:'不可使用',turn:2},
        {...f,topic:'https://example.invalid'},{...f,topic:'错误时间',hours:1},null]);
    }});
  const next=applyCallReview(data,result,true,base);
  assert.equal(i,3);assert.deepEqual(next.followUps.map(f=>f.topic),topics);
  assert.deepEqual(data.followUps,[]);
  assert.deepEqual(applyCallReview(data,result,false,base).followUps,[]);
  learn(next,statement,{followUps:[{...plans[0],topic:' 月亮拍清楚了吗？ ',hours:8}]},base+hour);
  assert.equal(next.followUps.length,3);
  assert.equal(next.followUps.at(-1).id,1);
  assert.equal(next.followUps.at(-1).at,base+9*hour);
});

test('expiry, numbering, pagination, deduplication and disabled outreach are independent',()=>{
  const d=seeded();
  assert.equal(dueFollowUp(d,base+hour),undefined);
  assert.equal(dueFollowUp(d,base+2*hour).id,1);
  assert.ok(!pruneFollowUps(d,base+50*hour-1));
  assert.ok(pruneFollowUps(d,base+50*hour));
  assert.deepEqual(d.followUps.map(f=>f.id),[3]);
  const now=base+50*hour;
  const incoming=Array.from({length:23},(_,i)=>({topic:'观察第'+i+'个星团',at:now+hour*(2+i),createdAt:now}));
  mergeFollowUps(d,incoming,now);
  mergeFollowUps(d,incoming,now);
  restoreFollowUps(d,now);
  assert.equal(d.followUps.length,24);
  assert.match(command(memoryActions(d,now),'/待跟进 3'),/第 3\/3 页.*#26.*第22个星团/s);
  assert.match(command(memoryActions(d,now),'/主动'),/待跟进 24 件/);
  assert.doesNotMatch(command(memoryActions(d,now),'/主动'),/星团/);
  command(memoryActions(d,now),'/主动 关');
  mergeFollowUps(d,incoming,now);
  assert.deepEqual(d.followUps,[]);
  command(memoryActions(d,now),'/主动 开');
  assert.deepEqual(d.followUps,[]);
  mergeFollowUps(d,incoming.slice(0,1),now);
  assert.equal(d.followUps[0].id,27);
});

test('do not retain an ungrounded, sensitive, private or retracted plan',()=>{
  const data=initial(base);
  learn(data,statement,{followUps:[{...plans[0],quote:'她的猜测'},{...plans[0],quote:''},
    {...plans[0],hours:73},{...plans[0],hours:2.5},{...plans[0],topic:'验证码是 876543'},
    {...plans[0],topic:'data:audio/wav;base64,test'},null]},base);
  for(const text of [statement+'别记了',statement+'开玩笑的。',statement+'我的密码是 abcde'])
    learn(data,text,{followUps:plans},base);
  assert.deepEqual(data.followUps,[]);
});

test('a cancelled item cannot be sent by a stale decision, including after restart',async()=>{
  const waiting=Promise.withResolvers(),started=Promise.withResolvers();
  const x=setup({decide:()=>{started.resolve();return waiting.promise;}});
  const tick=x.tick(2);await started.promise;
  await x.msg('/取消跟进 1');
  waiting.resolve({out:'拍到月亮了吗？',followedUp:true});await tick;
  x.boot();
  assert.deepEqual(x.topics(),topics.slice(1));
  assert.equal(x.sent.filter(([reply])=>!reply).length,0);
  await x.msg('/清空');x.boot();
  assert.deepEqual(x.topics(),[]);
});

test('the request contracts allow multiple evidenced items and expose only one due topic at a time',async t=>{
  const bodies=[];
  const replies=[{out:'有几个计划呀。',notes:[],more:[],late:false,followUps:plans},
    review(voice),{out:'月亮拍清楚了吗？',followedUp:true},{out:'说起来，月亮怎么样？',followedUp:true}];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(url,'https://api.openai.com/v1/responses');
    bodies.push(JSON.parse(options.body));
    return Response.json({status:'completed',output:[{type:'message',content:[{text:JSON.stringify(replies.shift())}]}]});
  });
  const chat=await answer('fixture',[],statement,{mode:'chat',notes:[],web:{reason:'off'}});
  assert.deepEqual(chat.followUps,plans);
  const call=await reviewCall('fixture',{turns,notes:[],time:'今天',signal:new AbortController().signal});
  assert.deepEqual(call.followUps,voice);
  for(const [i,body] of bodies.entries()){
    const schema=body.text.format.schema;
    assert.ok(schema.required.includes('followUps'));
    assert.equal(schema.properties.followUps.type,'array');
    const keys=schema.properties.followUps.items.required;
    assert.equal(keys.includes('turn'),i===1);
    assert.ok(keys.includes('quote')&&keys.includes('hours')&&keys.includes('topic'));
  }
  for(const mode of ['active','chat']){
    const ctx=context(seeded(),base+4*hour,mode);
    const result=await answer('fixture',[],mode==='chat'?'晚安':'',ctx);
    assert.equal(result.followedUp,true);
    const body=bodies.at(-1);
    assert.ok(body.text.format.schema.required.includes('followedUp'));
    const payload=JSON.stringify(body.input);
    assert.ok(payload.includes(topics[0]));
    assert.ok(!payload.includes(topics[1])&&!payload.includes(topics[2]));
  }
});
