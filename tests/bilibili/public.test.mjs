import {test} from 'node:test';
import assert from 'node:assert/strict';
import {deliverOnce} from '../../core/events/delivery.mjs';
import {createBili} from '../../plugins/bilibili/bili.mjs';
import {BiliError} from '../../plugins/bilibili/bili-web.mjs';

// No browser, network, QQ or user vault. Both partners receive the same
// public mention so a shared account/cache/receipt would be observable.
const now=new Date(2026,11,18,12).getTime();
const ready=()=>true;
const video={bvid:'BV1pGnn67EC2',aid:101,cid:9,title:'机器龙画彩虹',tname:'AI 科技',
  subtitle:{list:[{lan:'zh',subtitle_url:'test-caption'}]}};
function account(mid){
  return {DedeUserID:String(mid),SESSDATA:'test-account-'+mid,bili_jct:'0123456789abcdef'};
}
function signed(mid){
  return {version:2,notes:[],sent:[],seen:[],credentials:account(mid),accountName:'游客'+mid,cutoff:now/1000-30};
}
const mention={user:{mid:567},at_time:now/1000,
  item:{source_id:77,subject_id:101,source_content:'@小龙 你想画什么颜色？',business_id:1}};
function fixture(hooks={}){
  const disks=new Map([['a',signed(42)],['b',signed(43)]]);
  const events=[],posts=[],opened=[],checks=[],reads=[],jobs=[],prefs={};
  const service=createBili({
    open(id){
      opened.push(id);
      return {load:()=>structuredClone(disks.get(id)),save:data=>disks.set(id,structuredClone(data))};
    },
    notify:e=>events.push(e),now:()=>now,sleepFor:async()=>{},
    io:{
      supportsDispatch:hooks.supportsDispatch,
      resolve:async x=>x,asset:async()=>({body:[{from:0,content:'上面是橙色。'}]}),
      qr:hooks.qr,
      async call(path,params,session,write,valid,signal,onDispatch){
        reads.push({path,mid:session?.DedeUserID});
        if(path==='/x/msgfeed/reply')return {items:[]};
        if(path==='/x/msgfeed/at')return {items:[mention]};
        if(path==='/x/web-interface/view')return video;
        if(path==='/x/web-interface/ranking/v2')return {list:[video]};
        if(path==='/x/web-interface/nav')return {isLogin:true,mid:session.DedeUserID,uname:'测试'};
        if(path==='/x/v2/reply/add'){
          const mid=session.DedeUserID;
          const entry=disks.get(mid==='42'?'a':'b')?.sent.at(-1);
          checks.push({entry:structuredClone(entry),write,mid,signal});
          if(hooks.queued)await hooks.queued();
          if(!valid())throw new BiliError('cancelled');
          if(hooks.supportsDispatch)onDispatch();
          posts.push({mid,params});
          return hooks.post?hooks.post():{rpid_str:'234'};
        }
        return {};
      }
    },
    model:async(job,{signal})=>{
      jobs.push(job);
      if(hooks.model)return hooks.model(job,signal);
      return {out:'原来是沿着光谱画的呀。'};
    }
  });
  function start(id='a'){service.start(id,()=>prefs);}
  function change(partial){
    const before={...prefs};
    Object.assign(prefs,partial);
    service.changed(before,prefs);
  }
  return {service,start,change,disks,events,posts,checks,opened,reads,jobs};
}

test('a duplicate start and overlapping ticks share the original poll and one durable reservation',async()=>{
  const entered=Promise.withResolvers(),result=Promise.withResolvers();
  const x=fixture({model:()=>{entered.resolve();return result.promise;}});
  x.start();
  const first=x.service.pulse(ready);
  await entered.promise;
  x.start();
  await x.service.pulse(ready);
  assert.deepEqual(x.opened,['a']);
  assert.equal(x.jobs.length,1);
  result.resolve({out:'橙色得留给晚霞呀。'});
  await first;
  assert.equal(x.posts.length,1);
  const {entry,write,signal}=x.checks[0];
  assert.equal(write,true);
  assert.ok(signal instanceof AbortSignal);
  assert.ok(entry.id&&entry.pending&&!entry.confirmed);
  const saved=x.disks.get('a').sent[0];
  assert.equal(saved.id,entry.id);
  assert.equal(saved.outcome,'sent');
  assert.ok(saved.confirmed&&!saved.pending);
  assert.equal(x.events.at(-1).replyCount,1);
  x.service.stop();x.service.stop();x.start();
  await x.service.pulse(ready);
  assert.equal(x.posts.length,1);
});

test('the host checks reply and comment independently even after queuing for a platform slot',async()=>{
  for(const kind of ['reply','comment']){
    let granted=true;
    const x=fixture({queued:()=>{granted=false;}});
    if(kind==='comment')x.disks.get('a').nextPost=now-1;
    const outcomes=[];
    const deliver=async request=>{
      const result=await deliverOnce({...request,allowed:()=>granted&&request.allowed()});
      outcomes.push([request.kind,result.status]);
      return result;
    };
    x.change({biliReplies:kind==='reply',biliComments:kind==='comment'});
    x.start();
    await x.service.pulse(ready,{deliver});
    assert.deepEqual(outcomes,[[kind,'skipped']]);
    assert.equal(x.posts.length,0);
    assert.equal(x.checks.length,1);
    assert.equal(x.disks.get('a').sent[0].outcome,'skipped');
    assert.equal(x.events.at(-1).replyCount+x.events.at(-1).commentCount,0);
    assert.equal(x.events.at(-1).paused,false);
  }
});

test('a different owner can post immediately while the old model is still pending',async()=>{
  const entered=Promise.withResolvers(),blocked=Promise.withResolvers();
  const x=fixture({model:(_job,signal)=>{
    if(x.jobs.length===1){entered.resolve(signal);return blocked.promise;}
    return {out:'左边那道蓝色真漂亮。'};
  }});
  x.start('a');
  const first=x.service.pulse(ready);
  const old=await entered.promise;
  x.start('b');
  assert.ok(old.aborted);
  await first;
  await x.service.pulse(ready);
  assert.deepEqual(x.posts.map(x=>x.mid),['43']);
  assert.equal(x.disks.get('a').sent.length,0);
  assert.equal(x.events.at(-1).name,'游客43');
  const after=structuredClone([x.events,x.disks]);
  blocked.resolve({out:'迟到的橙色。'});
  await new Promise(r=>setImmediate(r));
  assert.deepEqual([x.events,x.disks],after);
});

test('clear, disable, logout, stop, owner switch and external abort cancel private video reads',async()=>{
  for(const revoke of ['clear','disable','logout','stop','switch','abort']){
    const ctl=new AbortController(),entered=Promise.withResolvers(),blocked=Promise.withResolvers();
    const x=fixture({model:(_job,signal)=>{entered.resolve(signal);return blocked.promise;}});
    x.start();
    const read=x.service.run('watch',{ref:{bvid:video.bvid},signal:ctl.signal});
    const signal=await entered.promise;
    const done=assert.rejects(read,{kind:'cancelled'});
    if(revoke==='abort')ctl.abort();
    else if(revoke==='switch')x.start('b');
    else if(revoke==='logout')await x.service.local('logout');
    else if(revoke==='disable')x.change({biliEnabled:false});
    else x.service[revoke]();
    assert.ok(signal.aborted,revoke);
    await done;
    blocked.resolve({out:'迟到的蓝色。'});
    assert.equal(x.posts.length,0);
  }
});

test('login cancellation does not leave a stale QR or bind credentials to a new owner',async()=>{
  const entered=Promise.withResolvers(),late=Promise.withResolvers();
  const x=fixture({qr:async(key,signal)=>{
    if(!key)return {key:'mock',url:'mock-qr'};
    entered.resolve(signal);return late.promise;
  }});
  x.start('guest');
  const login=x.service.local('login');
  const signal=await entered.promise;
  x.start('b');
  assert.ok(signal.aborted);
  await login;
  late.resolve({credentials:account(42)});
  await new Promise(r=>setImmediate(r));
  assert.equal(x.disks.has('guest'),false);
  assert.deepEqual(x.disks.get('b'),signed(43));
  assert.equal(x.events.at(-1).name,'游客43');
  assert.equal(x.reads.length,0);
});

test('interruption after dispatch preserves unknown delivery only on the original account',async()=>{
  const sent=Promise.withResolvers(),receipt=Promise.withResolvers();
  const x=fixture({post:()=>{sent.resolve();return receipt.promise;}});
  x.start();
  const task=x.service.pulse(ready);
  await sent.promise;
  x.start('b');
  await task;
  assert.equal(x.disks.get('a').sent[0].pending,true);
  assert.deepEqual(x.disks.get('b'),signed(43));
  receipt.resolve({rpid_str:'234'});
  await new Promise(r=>setImmediate(r));
  assert.equal(x.events.at(-1).name,'游客43');
  x.start('a');
  assert.equal(x.events.at(-1).paused,true);
  assert.equal(x.events.at(-1).replyCount,0);
  await x.service.local('resume');
  await x.service.pulse(ready);
  assert.equal(x.posts.length,1);
  assert.equal(x.disks.get('a').sent[0].outcome,'unknown');
});

test('a late acknowledgement cannot revive an aborted public delivery on the same account',async()=>{
  const sent=Promise.withResolvers(),late=Promise.withResolvers(),ctl=new AbortController();
  const x=fixture({supportsDispatch:true,post:()=>{sent.resolve();return late.promise;}});
  x.start();
  const task=x.service.pulse(ready,{signal:ctl.signal});
  await sent.promise;
  ctl.abort();
  await task;
  assert.ok(x.disks.get('a').paused);
  assert.equal(x.disks.get('a').sent[0].outcome,'unknown');
  const before=structuredClone([x.events,x.disks]);
  late.resolve({rpid_str:'12345'});
  await new Promise(r=>setImmediate(r));
  await x.service.pulse(ready);
  assert.deepEqual([x.events,x.disks],before);
  assert.equal(x.posts.length,1);
});

test('renewing an expired login does not transfer a previous Bilibili account’s ledger',async()=>{
  for(const mid of [42,44]){
    const x=fixture({
      post:()=>{throw new BiliError('login',-101);},
      qr:async key=>key?{credentials:account(mid)}:{url:'test-code',key:'code'}
    });
    x.start();
    await x.service.pulse(ready);
    const expired=x.disks.get('a');
    assert.equal(expired.credentials,null);
    assert.equal(expired.sent.length,1);
    assert.equal(expired.sent[0].outcome,'failed');
    x.service.stop();x.start();
    await x.service.local('login');
    const bound=x.disks.get('a');
    assert.equal(bound.credentials.DedeUserID,String(mid));
    assert.deepEqual(bound.sent,mid===42?expired.sent:[]);
    assert.deepEqual(bound.seen,mid===42?expired.seen:[]);
  }
});

test('cancelling in the platform queue never pauses a partner for an unattempted post',async()=>{
  for(const revoke of ['signal','owner']){
    const ctl=new AbortController(),waiting=Promise.withResolvers(),release=Promise.withResolvers();
    const x=fixture({supportsDispatch:true,queued:()=>{waiting.resolve();return release.promise;}});
    x.start();
    const task=x.service.pulse(ready,{signal:ctl.signal});
    await waiting.promise;
    if(revoke==='owner')x.start('b');
    else ctl.abort();
    await task;
    const record=x.disks.get('a').sent[0];
    assert.equal(record.outcome,'skipped');
    assert.ok(!record.pending&&!record.confirmed);
    x.service.stop();x.start();
    assert.equal(x.events.at(-1).paused,false);
    release.resolve();
    await new Promise(r=>setImmediate(r));
    assert.equal(x.posts.length,0);
  }
});

test('a definite API rejection differs from missing confirmation and is never retried as a comment',async()=>{
  for(const [post,outcome] of [
    [()=>{throw new BiliError('unavailable',-400);},'failed'],
    [()=>{throw new BiliError('uncertain');},'unknown'],
    [()=>({rpid:0}),'unknown']
  ]){
    const x=fixture({post});
    x.start();
    await x.service.pulse(ready);
    assert.equal(x.disks.get('a').sent[0].outcome,outcome);
    assert.equal(x.events.at(-1).paused,outcome==='unknown');
    assert.equal(x.events.at(-1).replyCount,0);
    assert.equal(x.posts.length,1);
    assert.ok(x.posts[0].params.parent);
  }
});
