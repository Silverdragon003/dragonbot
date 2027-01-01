import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setImmediate as flush} from 'node:timers/promises';
import {createDialogue} from '../../apps/server/dialogue.mjs';
import {createTaskScope} from '../../core/scheduler/tasks.mjs';
import {initial} from '../../core/memory/memory.mjs';
import {openVault} from '../../platform/storage/vault.mjs';
import {callTicket,callTurns} from '../../core/memory/call-review.mjs';

const at=Date.UTC(2026,4,5,10);
const week=7*24*3600000;
const pair=user=>({user,assistant:'那就这么说定啦。'});
const turns=[pair('周六去吃火锅，到时问问我。'),pair('明天问我月亮拍清楚了吗。')];
const saturday='周六去吃火锅',sunday='周日去吃火锅',moon='月亮拍清楚了吗';
const note=text=>({text,pinned:false});
const proposal=(replace=1)=>({
  summary:saturday,
  notes:[{kind:'fact',text:saturday,turn:1,quote:saturday,replace}],
  followUps:[{topic:'周六的火锅',turn:1,quote:saturday,hours:12},{topic:moon,turn:2,quote:moon,hours:24}]
});
const correct=(text,replace=1)=>({out:'收到。',notes:[{text,quote:text,replace}],
  followUps:[{topic:text,quote:text,hours:36}]});
function memory(seed={...initial(at),notes:[note('周五去吃火锅')]}){
  let value=structuredClone(seed);
  return {save:data=>{value=structuredClone(data);},load:()=>structuredClone(value)};
}
const recall={
  mode:'fixture',
  search:async d=>d.notes.map((n,i)=>({...n,ref:i+1})),
  prune(d){
    const valid=new Set(d.notes.map(n=>n.text));
    for(const key of Object.keys(d.vectorIndex?.rows||{}))if(!valid.has(key))delete d.vectorIndex.rows[key];
  },
  async sync(d){
    d.vectorIndex={version:'offline',rows:Object.fromEntries(d.notes.map(n=>[n.text,'vector']))};
  }
};
function setup({storage=memory(),owner='owner',review=()=>proposal(),chat=text=>correct(text),clock=at}={}){
  let hooks,seq=0;
  const requests=[];
  const bot=createDialogue({owner,openStorage:()=>storage,now:()=>clock,recall,
    voiceFactory:h=>{hooks=h;return {stop(){}};},
    send:async()=>{},report(){},
    ask:async(_history,text)=>chat(text),
    reviewCall:async p=>{requests.push(p);return review(p,requests.length);}
  });
  bot.ready();
  return {bot,storage,hooks,requests,read:()=>storage.load(),advance:ms=>{clock+=ms;},
    hangup:async()=>hooks.onCommit(turns,await hooks.readContext({remember:true})),
    qq:content=>{
      const messageId=String(++seq);
      return bot.handle({kind:'c2c',messageId,content,author:{id:owner},
        replyTarget:{scope:'c2c',msgId:messageId,targetId:owner}});
    }};
}

test('task attempts share one promise, recheck ownership in the writer, and release waiters on cancellation',async()=>{
  const barrier=Promise.withResolvers(),late=Promise.withResolvers();
  let current=true,calls=0,writes=0;
  const scope=createTaskScope(write=>barrier.promise.then(write));
  const job={current:()=>current,read:()=>1,prepare:()=>++calls,commit:()=>{writes++;}};
  const first=scope.schedule('same',job);
  assert.equal(scope.schedule('same',job),first);
  await flush();
  assert.equal(calls,1);
  current=false;
  barrier.resolve();
  await first;
  assert.equal(writes,0);
  current=true;
  let settled=false;
  const ignored=scope.schedule('slow',{...job,prepare:()=>late.promise}).then(()=>{settled=true;});
  await flush();
  scope.cancel();
  await flush();
  assert.equal(settled,true);
  await scope.schedule('slow',job);
  late.reject(Error('late provider failure'));
  await ignored;
  assert.equal(writes,1);
});

test('pickup grants are private to the run, respect memory off and can only be consumed once',async()=>{
  const x=setup(),other=setup({owner:'other'});
  const off=await x.hooks.readContext({remember:false});
  assert.equal(off.notes[0].text,'周五去吃火锅');
  const before=x.read(),otherBefore=other.read();
  await x.hooks.onCommit(turns,off);
  assert.deepEqual(x.read(),before);
  assert.equal(x.requests.length,0);
  const on=await x.hooks.readContext({remember:true});
  await other.hooks.onCommit(turns,on);
  await x.hooks.onCommit(turns,{...on});
  assert.deepEqual(other.read(),otherBefore);
  assert.deepEqual(x.read(),before);
  await Promise.all([x.hooks.onCommit(turns,on),x.hooks.onCommit(turns,on)]);
  await x.hooks.onCommit(turns,on);
  assert.deepEqual(x.read().turns,callTurns(turns));
  assert.equal(x.requests.length,1);
  assert.deepEqual(x.read().followUps.map(f=>f.id),[1,2]);
  assert.deepEqual(x.read().pendingCalls,[]);
  x.bot.disconnect();other.bot.disconnect();
});

test('a same-timestamp QQ correction invalidates the late proposal and its vectors, but keeps an independent turn',async()=>{
  const late=Promise.withResolvers();
  const x=setup({review:(_p,n)=>n===1?late.promise:proposal()});
  const done=x.hangup();
  await flush();
  const ticket=x.read().pendingCalls[0];
  assert.deepEqual(ticket,callTicket(0,turns,at,true));
  await x.qq(sunday);
  assert.equal(x.read().pendingCalls[0].retried,true);
  late.resolve(proposal());
  await done;
  const saved=x.read();
  assert.equal(x.requests.length,2);
  assert.deepEqual(x.requests[1].notes.map(n=>n.text),[sunday]);
  assert.equal(x.requests[1].turns[0].user,'');
  assert.equal(x.requests[1].turns[1].user,turns[1].user);
  assert.deepEqual(saved.notes,[note(sunday)]);
  assert.deepEqual(saved.followUps.map(f=>f.topic),[moon,sunday]);
  assert.equal(saved.callSummary,null);
  assert.deepEqual(saved.pendingCalls,[]);
  assert.deepEqual(Object.keys(saved.vectorIndex.rows),[sunday]);
  assert.deepEqual(saved.turns,[...callTurns(turns),{user:sunday,assistant:'收到。'}]);
  assert.equal(saved.version,2);
  x.bot.disconnect();
});

test('a plan split across two utterances cannot restore an obsolete reminder from the second one',async()=>{
  const split=[pair(saturday),pair('到时候提醒我。'),turns[1]];
  const review=proposal();
  review.followUps=[{topic:'记得'+saturday,turn:2,quote:'提醒我',hours:12},{...review.followUps[1],turn:3}];
  const late=Promise.withResolvers();
  const x=setup({review:(_p,n)=>n===1?late.promise:review});
  const done=x.hooks.onCommit(split,await x.hooks.readContext({remember:true}));await flush();
  await x.qq(sunday);
  late.resolve(review);await done;
  assert.deepEqual(x.requests[1].turns.map(t=>t.user),['','',turns[1].user]);
  assert.deepEqual(x.read().followUps.map(f=>f.topic),[moon,sunday]);
  assert.deepEqual(x.read().turns.slice(0,3),callTurns(split));
  x.bot.disconnect();
});

test('a new QQ entry without a resolvable replacement invalidates ambiguous evidence, including after restart',async()=>{
  const storage=memory(initial(at)),late=Promise.withResolvers();
  const x=setup({storage,chat:text=>correct(text,0),review:(_p,n)=>n===1?late.promise:proposal(0)});
  const done=x.hangup();await flush();
  await x.qq(sunday);
  const interrupted=memory(x.read());
  late.resolve(proposal(0));await done;
  assert.equal(x.requests.length,2);
  x.bot.disconnect();
  for(const source of [storage,interrupted]){
    const y=setup({storage:source});
    await flush();
    const saved=y.read();
    assert.equal(y.requests.length,0);
    assert.deepEqual(saved.notes,[note(sunday)]);
    assert.deepEqual(saved.followUps.map(f=>f.topic),[sunday]);
    assert.equal(saved.callSummary,null);
    assert.equal(saved.turns.length,3);
    assert.deepEqual(saved.pendingCalls,[]);
    y.bot.disconnect();
  }
});

test('a retry can use an accepted correction for the recap, but another correction cannot trigger a third try',async()=>{
  for(const again of [false,true]){
    const first=Promise.withResolvers(),second=Promise.withResolvers();
    const x=setup({review:(_p,n)=>n===1?first.promise:second.promise});
    const done=x.hangup();await flush();
    await x.qq(sunday);
    first.resolve(proposal());await flush();
    assert.equal(x.requests.length,2);
    if(again)await x.qq('下周一去吃火锅');
    second.resolve({...proposal(),summary:sunday+'。'});
    await done;
    const saved=x.read();
    assert.equal(x.requests.length,2);
    assert.deepEqual(saved.notes,[note(again?'下周一去吃火锅':sunday)]);
    assert.equal(saved.callSummary?.text,again?undefined:sunday+'。');
    assert.equal(saved.followUps.some(f=>f.topic===moon),!again);
    assert.ok(!saved.followUps.some(f=>f.topic.includes('周六')));
    assert.deepEqual(saved.pendingCalls,[]);
    x.bot.disconnect();
  }
});

test('cancelled topic evidence cannot return under a different name, as a note, a summary or a vector',async()=>{
  const seed={...initial(at),followUps:[{id:1,topic:'周六的火锅',at:at+3600000,createdAt:at}]};
  const late=Promise.withResolvers();
  const renamed=proposal(0);
  renamed.followUps[0].topic='问问火锅怎么样';
  const x=setup({storage:memory(seed),review:(_p,n)=>n===1?late.promise:renamed});
  const done=x.hangup();await flush();
  await x.qq('/取消跟进 1');
  const restart=memory(x.read());
  late.resolve(proposal(0));await done;
  assert.deepEqual(x.read().followUps.map(f=>f.topic),[moon]);
  assert.deepEqual(x.read().notes,[]);
  assert.equal(x.read().callSummary,null);
  assert.equal(x.read().vectorIndex,undefined);
  x.bot.disconnect();
  const y=setup({storage:restart});await flush();
  assert.deepEqual(y.read().followUps,[]);
  assert.equal(y.requests.length,0);
  y.bot.disconnect();
});

test('pausing outreach revokes only reminders, even when existing topics are cleared and outreach resumes',async()=>{
  const late=Promise.withResolvers();
  const seed={...initial(at),followUps:[{id:1,topic:'相机到了吗',at:at+3600000,createdAt:at}]};
  const x=setup({storage:memory(seed),review:()=>late.promise});
  const done=x.hangup();await flush();
  assert.equal(x.bot.configure('proactive',false),'ok');
  assert.equal(x.bot.configure('proactive',true),'ok');
  late.resolve(proposal(0));await done;
  assert.deepEqual(x.read().followUps,[]);
  assert.deepEqual(x.read().notes,[note(saturday)]);
  assert.equal(x.read().callSummary.text,saturday);
  assert.equal(x.requests.length,1);
  x.bot.disconnect();
});

test('recovery checks call provenance, future timestamps and duplicate tickets, expiring only delayed follow-ups',async()=>{
  const entry=callTicket(0,turns,at,true);
  for(const [source,clock,expected] of [[turns,at,0],[callTurns(turns),at-1,0],
    [callTurns(turns),at+week,1],[callTurns(turns),at,1]]){
    const storage=memory({...initial(at),turns:source,pendingCalls:[entry,{...entry}]});
    const x=setup({storage,clock});
    await flush();
    assert.equal(x.requests.length,expected);
    assert.deepEqual(x.read().turns,source);
    assert.deepEqual(x.read().pendingCalls,[]);
    if(clock===at+week){
      assert.equal(x.read().callSummary.text,saturday);
      assert.deepEqual(x.read().followUps,[]);
    }
    x.bot.disconnect();
  }
  const late=Promise.withResolvers(),x=setup({review:()=>late.promise});
  const done=x.hangup();await flush();
  x.advance(week);
  late.resolve(proposal());await done;
  assert.deepEqual(x.read().turns,callTurns(turns));
  assert.equal(x.read().callSummary.text,saturday);
  assert.deepEqual(x.read().notes,[note(saturday)]);
  assert.deepEqual(x.read().followUps,[]);
  assert.deepEqual(x.read().pendingCalls,[]);
  x.bot.disconnect();
});

test('an interrupted run cannot publish to a new QQ binding or overwrite the original vault after recovery',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'dragonbot-v2-review-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const key=randomBytes(32),vault=id=>openVault(dir,key,'fixture',id);
  const late=Promise.withResolvers();
  const x=setup({storage:vault('owner'),review:()=>late.promise});
  const done=x.hangup();await flush();
  x.bot.disconnect();
  assert.equal(x.requests[0].signal.aborted,true);
  const other=setup({owner:'other',storage:vault('other')});
  const resumed=setup({storage:vault('owner'),review:()=>proposal(0)});
  await flush();
  assert.equal(resumed.requests.length,1);
  assert.equal(other.requests.length,0);
  const after=resumed.read();
  assert.deepEqual(after.notes,[note(saturday)]);
  late.resolve({...proposal(0),summary:'不应写入的迟到回答'});await done;
  assert.deepEqual(resumed.read(),after);
  assert.deepEqual(other.read().turns,[]);
  assert.deepEqual(other.read().notes,[]);
  resumed.bot.disconnect();other.bot.disconnect();
});

test('a failed publication keeps the v2 ticket and text together, then recovery commits exactly once',async()=>{
  const storage=memory(),save=storage.save;
  storage.save=data=>{
    if(data.callSummary)throw Error('fixture disk full');
    save(data);
  };
  const x=setup({storage});
  await x.hangup();
  assert.deepEqual(x.read().turns,callTurns(turns));
  assert.equal(x.read().pendingCalls.length,1);
  assert.equal(x.read().callSummary,null);
  assert.deepEqual(x.read().notes,[note('周五去吃火锅')]);
  assert.deepEqual(x.read().followUps,[]);
  x.bot.disconnect();
  storage.save=save;
  const y=setup({storage});await flush();
  assert.equal(y.requests.length,1);
  assert.deepEqual(y.read().pendingCalls,[]);
  assert.deepEqual(y.read().notes,[note(saturday)]);
  assert.deepEqual(y.read().followUps.map(f=>f.id),[1,2]);
  y.bot.disconnect();
  const z=setup({storage});await flush();
  assert.equal(z.requests.length,0);
  assert.deepEqual(z.read().followUps.map(f=>f.id),[1,2]);
  z.bot.disconnect();
});
