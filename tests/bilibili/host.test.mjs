import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,readFileSync,readdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setImmediate as flush} from 'node:timers/promises';
import {createDialogue} from '../../apps/server/dialogue.mjs';
import {initial} from '../../core/memory/memory.mjs';
import {learnFollowUps} from '../../core/memory/follow-ups.mjs';
import {createScheduler} from '../../core/scheduler/scheduler.mjs';
import {deliverOnce} from '../../core/events/delivery.mjs';
import {openReceipts} from '../../platform/storage/receipts.mjs';
import {createBiliPlugin} from '../../plugins/bilibili/plugin.mjs';

const noon=+new Date(2026,11,30,12);
const url='https://www.bilibili.com/video/BV1pGnn67EC2/';
const result={video:{bvid:'BV1pGnn67EC2',page:1,shots:[],title:'星系旋转'},out:'银河看起来像个大风车。',link:{title:'旋转',url}};
function setup({off=false,wait,send,openReceipts,base={},owner='personal-owner-id'}={}){
  const access=[],started=[],notices=[],polls=[],out=[],jobs=[],receipts=[],timers=new Set(),calls=[],records=[];
  const service={start(key,get){started.push(key);access.push(get());},changed(){},stop(){notices.push('stop');},clear(){},
    summary:()=>'ok',local(){},pulse:async(isActive,{deliver})=>{polls.push({isActive,deliver});},
    async run(mode,job){jobs.push({mode,job});if(wait)await wait;return result;}};
  const scheduler=createScheduler({set:tick=>{timers.add(tick);return tick;},clear:id=>timers.delete(id)});
  const entry=createBiliPlugin({service});
  const discovery=off?undefined:{...entry,plugin:{...entry.plugin,receipt:r=>receipts.push(r)}};
  let db={...initial(noon),checkAt:0,notes:[{text:'私人回忆旗标',pinned:true}],turns:[{user:'私聊旗标',assistant:'收到啦'}],...base};
  const app=createDialogue({owner,scheduler,discovery,now:()=>noon,report(){},openReceipts,
    openStorage:()=>({load:()=>structuredClone(db),save:d=>{db=structuredClone(d);}}),
    voiceFactory:()=>({invite:opts=>calls.push(opts),stop(){},busy:false}),
    recall:{mode:'local',prune(){},search:async()=>[],sync:async()=>{}},
    send:async(target,text)=>{out.push({target,text});if(send)await send(text);},
    ask:async(history,question,ctx)=>{records.push({question,ctx});return {out:ctx.topic?'昨晚拍到月亮了吗？':'知道啦。',followedUp:true};}
  });
  const say=(text,id='m')=>app.handle({author:{id:owner},kind:'c2c',content:text,messageId:id,replyTarget:{scope:'c2c',targetId:owner,msgId:id}});
  app.ready();
  return {app,scheduler,timers,access,polls,say,started,jobs,notices,out,records,calls,receipts,db:()=>db};
}

test('without a discovery plugin, QQ chat, memory, calls and follow-ups work independently',async()=>{
  const x=setup({off:true});
  await x.say('/帮助','a');
  assert.doesNotMatch(x.out[0].text,/B站/);
  await x.say('晚上去散散步吧','b');
  await x.say('/记住 喜欢拍星星','c');
  assert.equal(x.db().turns.at(-1).assistant,'知道啦。');
  assert.equal(x.db().notes.at(-1).text,'喜欢拍星星');
  assert.equal(await x.app.localCall('desktop-voice'),true);
  assert.deepEqual(x.calls,[{desktop:true,video:false}]);
  assert.equal(x.app.configure('biliEnabled',true),'invalid');
  const data=initial(noon);
  learnFollowUps(data,'晚上拍月亮',[{topic:'昨晚拍月亮',hours:2,quote:'拍月亮'}],noon-3*3600000);
  const y=setup({off:true,base:{followUps:data.followUps,followSeq:data.followSeq}});
  await y.app.tick();
  assert.equal(y.records[0].ctx.topic,'昨晚拍月亮');
  assert.equal(y.out.length,1);
  assert.equal(y.db().followUps.length,0);
  assert.deepEqual(y.polls,[]);
});

test('repeated start, QQ resume, disable and stop have one scheduler and one active public grant',async()=>{
  const x=setup();
  x.app.ready();x.app.localReady('paused');x.app.ready();
  assert.equal(x.started.length,1);assert.equal(x.timers.size,1);
  await Promise.all([x.app.publicTick(),x.app.publicTick()]);
  assert.equal(x.polls.length,1);
  const {deliver}=x.polls[0];
  let writes=0;
  const action={kind:'comment',allowed:()=>true,reserve:()=>true,dispatch:()=>{writes++;return true;}};
  assert.equal((await deliver(action)).status,'skipped');
  assert.equal(x.app.configure('biliEnabled',false),'ok');
  assert.equal(x.app.configure('biliEnabled',false),'ok');
  assert.equal((await deliver({...action,kind:'reply'})).status,'skipped');
  assert.equal(x.notices.length,1);assert.equal(x.timers.size,1);
  x.app.configure('biliEnabled',true);
  x.app.configure('biliEnabled',true);
  await x.say('/B站 清空');
  x.scheduler.tick();await flush();
  assert.equal(x.polls.length,2);
  assert.equal(x.started.length,2);
  assert.equal((await deliver({...action,kind:'reply'})).status,'skipped');
  assert.equal(writes,0);
  x.app.disconnect();x.app.disconnect();
  assert.equal(x.notices.length,2);
  assert.equal(x.timers.size,0);
  x.app.ready();x.app.ready();
  assert.equal(x.timers.size,1);
  assert.equal(x.started.length,3);
});
test('revoking access mid-selection cancels both a direct request and a scheduled share without extra chat',async()=>{
  for(const direct of [true,false]){
    const waiting=Promise.withResolvers();
    const x=setup({wait:waiting.promise});
    const pending=direct?x.say('/B站'):x.app.tick();
    await flush();
    assert.equal(x.jobs.length,1);
    assert.doesNotMatch(JSON.stringify([x.jobs,x.started,x.access]),/私人回忆旗标|私聊旗标|personal-owner-id/);
    assert.equal(x.app.configure('biliEnabled',false),'ok');
    assert.ok(x.jobs[0].job.signal.aborted);
    await pending;
    x.app.configure('biliEnabled',true);
    waiting.resolve();await flush();
    assert.equal(x.out.length,0);assert.equal(x.records.length,0);
    assert.equal(x.db().turns.length,1);assert.equal(x.db().biliLog,undefined);
  }
});
test('a stale selection cannot cross QQ reconnect or a new owner',async()=>{
  const pending=Promise.withResolvers();
  const x=setup({wait:pending.promise});
  const sent=x.app.tick();await flush();
  x.app.localReady('paused');x.app.ready();
  const next=setup({owner:'second-owner'});
  pending.resolve();await sent;
  assert.equal(x.out.length,0);assert.equal(next.out.length,0);assert.equal(next.db().biliLog,undefined);
  await next.app.tick();
  assert.deepEqual(next.out[0].target,{scope:'c2c',targetId:'second-owner'});
  assert.equal(next.receipts[0].status,'sent');
  assert.match(next.receipts[0].id,/^[0-9a-f-]{36}$/);
});
test('an interrupted lookup or dispatch never turns into a late fallback after a corresponding permission is revoked',async()=>{
  const gate=Promise.withResolvers();
  const x=setup({send:async()=>{await gate.promise;throw Object.assign(Error(),{code:304003});}});
  const send=x.say('/B站');await flush();
  assert.equal(x.out.length,1);
  x.app.configure('biliEnabled',false);
  await send;
  gate.resolve();await flush();
  assert.equal(x.out.length,1);
  assert.equal(x.db().turns.length,1);
  assert.equal(x.db().biliLog,undefined);
});
test('durable reservations distinguish refused, cancelled, and unacknowledged attempts; no replay on restart',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'db-receipts-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const key=randomBytes(32),open=()=>openReceipts(dir,key,'mock','owner');
  const x=setup({openReceipts:open,send:async()=>{throw Error('timeout');}});
  await x.say('/B站','sample-private-message');
  assert.equal(x.receipts[0].status,'unknown');
  x.app.disconnect();
  const y=setup({openReceipts:open});
  await y.say('/B站','sample-private-message');
  assert.equal(y.out.length,0);
  assert.ok(!readFileSync(join(dir,readdirSync(dir)[0])).includes('sample-private-message'));
  const z=setup({openReceipts:()=>openReceipts(dir,key,'mock','other')});
  await z.say('/B站','sample-private-message');
  assert.equal(z.out.length,1);
  assert.equal(z.receipts[0].status,'sent');
  const request={allowed:()=>true,reserve:()=>true,dispatch:async()=>{throw Error('timeout');}};
  assert.equal((await deliverOnce({...request,allowed:()=>false})).status,'skipped');
  assert.equal((await deliverOnce({...request,reserve:()=>false})).status,'failed');
  assert.equal((await deliverOnce({...request,dispatch:async()=>undefined})).status,'unknown');
  assert.equal((await deliverOnce(request)).status,'unknown');
});
