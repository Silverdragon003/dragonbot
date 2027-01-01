import {test} from 'node:test';
import assert from 'node:assert/strict';
import subprocess from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import {EventEmitter} from 'node:events';
import {resolve} from 'node:path';
import {setImmediate as turn} from 'node:timers/promises';
import {createTransport,readVideo} from '../../plugins/bilibili/bili-web.mjs';
import {createReader} from '../../plugins/bilibili/bili-catalog.mjs';

const account={SESSDATA:'test-session',DedeUserID:'42',bili_jct:'0123456789abcdef0123456789abcdef'};
const post='/x/v2/reply/add',form={oid:'101',type:1,message:'窗口那边的颜色变了'};
const video={aid:101,bvid:'BV1pGnn67EC2',title:'AI 机器龙',desc:'会整理书架的机器人'};
const cancelled={kind:'cancelled'};

test('stopping an account cancels QR, redirects, assets and API reads, even with an unresponsive adapter',async()=>{
  for(const run of [
    (io,s)=>io.qr(undefined,s),
    (io,s)=>io.resolve({short:'https://b23.tv/abc'},s),
    (io,s)=>io.asset('https://i0.hdslb.com/preview.jpg','image',s),
    (io,s)=>io.call('/x/web-interface/nav',{},account,false,()=>true,s)
  ]){
    const ctl=new AbortController(),pending=Promise.withResolvers(),requests=[];
    const io=createTransport({request:(url,{signal})=>{requests.push(signal);return pending.promise;}});
    const read=run(io,ctl.signal);
    assert.equal(requests.length,1);
    ctl.abort();
    await assert.rejects(read,cancelled);
    assert.equal(requests[0].aborted,true);
    await assert.rejects(run(io,ctl.signal),cancelled);
    pending.reject(Error('late transport error'));
    await turn();
    assert.equal(requests.length,1);
  }
});

test('revoking a queued post leaves the network untouched, even when eligibility changes during the throttle wait',async()=>{
  for(const abort of [true,false]){
    const ctl=new AbortController(),requests=[];
    const io=createTransport({now:()=>10,interval:abort?4500:1,request:async(url,{method})=>{
      requests.push(method);return Response.json({code:0,data:{}});
    }});
    await io.call('/x/web-interface/view',{aid:101});
    let live=true;
    const queued=io.call(post,form,account,true,()=>live,ctl.signal,()=>requests.push('dispatch'));
    if(abort)ctl.abort();
    else live=false;
    await assert.rejects(queued,cancelled);
    assert.deepEqual(requests,['GET']);
  }
});

test('a dispatch mark occurs once just before the POST, after the throttle and permission check',async()=>{
  const events=[];
  const io=createTransport({interval:1,now:()=>10,request:async(url,{method})=>{
    events.push(method);return Response.json({code:0,data:{rpid_str:'10001'}});
  }});
  assert.equal(io.supportsDispatch,true);
  const mark=()=>events.push('dispatch');
  await io.call('/x/web-interface/view',{aid:101},null,false,()=>true,undefined,mark);
  const sent=io.call(post,form,account,true,()=>true,undefined,mark);
  assert.deepEqual(events,['GET']);
  const receipt=await sent;
  assert.equal(receipt.rpid_str,'10001');
  assert.deepEqual(events,['GET','dispatch','POST']);
});

test('a dispatched post without a receipt stays uncertain, including when cancellation races the response',async()=>{
  for(const reply of [()=>new Promise(()=>{}),()=>new Response(''),()=>Response.json({code:0}),()=>{throw Error('timeout');}]){
    const ctl=new AbortController();
    let posts=0;
    const io=createTransport({request:()=>{posts++;return reply();}});
    const pending=assert.rejects(io.call(post,form,account,true,()=>true,ctl.signal),{kind:'uncertain'});
    assert.equal(posts,1);
    await turn();
    ctl.abort();
    await pending;
    assert.equal(posts,1);
  }
});

test('an explicit platform throttle still blocks later posts without issuing a second request',async()=>{
  let calls=0;
  const io=createTransport({interval:0,request:async()=>{calls++;return new Response('',{status:429});}});
  for(let i=0;i<2;i++)await assert.rejects(io.call(post,form,account,true),{kind:'limited'});
  assert.equal(calls,1);
});

test('stopping during a blocked response body releases the worker and does not downgrade a sent post to cancelled',async()=>{
  for(const write of [false,true]){
    const ctl=new AbortController(),reading=Promise.withResolvers();
    let body;
    const io=createTransport({request:()=>new Response(new ReadableStream({
      start(c){body=c;},
      pull(){reading.resolve();}
    }))});
    const pending=write?io.call(post,form,account,true,()=>true,ctl.signal):
      io.asset('https://i0.hdslb.com/cover.jpg','image',ctl.signal);
    await reading.promise;await turn();
    ctl.abort();
    await assert.rejects(pending,{kind:write?'uncertain':'cancelled'});
    body.error(Error('fixture stream closed'));
    await turn();
  }
});

test('a ranking arriving after an account change cannot repopulate the cleared catalog',async()=>{
  const first=Promise.withResolvers(),fresh={...video,bvid:'BV1pGnn67EC3'};
  let reads=0;
  const io={
    resolve:ref=>ref,
    call(path,params){
      if(path.endsWith('ranking/v2'))return ++reads===1?first.promise:{list:[fresh]};
      if(path.endsWith('/view')){assert.equal(params.bvid,fresh.bvid);return fresh;}
      return {};
    }
  };
  const reader=createReader({io,model:async()=>({out:'这台机器就差会读书了。'})});
  const stale=reader.run('pick');
  reader.clear();
  assert.equal((await reader.run('pick')).video.bvid,fresh.bvid);
  first.resolve({list:[video]});
  await assert.rejects(stale,cancelled);
  assert.equal((await reader.run('pick')).video.bvid,fresh.bvid);
  assert.equal(reads,2);
});

test('stopping midway through subtitle retrieval prevents the next request',async()=>{
  const ctl=new AbortController(),entered=Promise.withResolvers(),calls=[];
  const io={
    resolve(ref,signal){assert.equal(signal,ctl.signal);return ref;},
    call(path,params,who,write,live,signal){
      calls.push(path);
      assert.equal(signal,ctl.signal);
      assert.equal(live(),true);
      if(path.endsWith('/view'))return {...video,cid:20};
      if(path.endsWith('/v2')){
        assert.equal(who,account);
        return {subtitle:{subtitles:[{subtitle_url:'fixture'}]}};
      }
      return {};
    },
    asset(url,type,signal){entered.resolve({type,signal});return new Promise(()=>{});}
  };
  const work=readVideo(io,{bvid:video.bvid},{account,signal:ctl.signal});
  const {type,signal}=await entered.promise;
  assert.equal(type,'caption');assert.equal(signal,ctl.signal);
  ctl.abort();
  await assert.rejects(work,cancelled);
  assert.deepEqual(calls,['/x/web-interface/view','/x/player/videoshot','/x/player/v2']);
});

test('the same cancellation signal stops the storyboard decoder before any more tiles or subtitles',async t=>{
  const ctl=new AbortController(),decoding=Promise.withResolvers(),calls=[];
  const sheet=Buffer.from([255,216,255,192,0,10,8,0,1,0,2,0,0,0,0,0]);
  const io={
    resolve:ref=>ref,asset:()=>sheet,
    call(path){
      calls.push(path);
      if(path.endsWith('/view'))return {...video,cid:20};
      return {img_x_len:2,img_y_len:1,img_x_size:1,img_y_size:1,index:[0,1,2],image:['mock.jpg']};
    }
  };
  const mock=t.mock.method(subprocess,'spawn',(_exe,_args,{signal})=>{
    const proc=Object.assign(new EventEmitter(),{stdin:Object.assign(new EventEmitter(),{end(){}}),stdout:new EventEmitter()});
    signal.addEventListener('abort',()=>proc.emit('error',Error('decoder aborted')),{once:true});
    decoding.resolve(signal);
    return proc;
  });
  syncBuiltinESMExports();
  try{
    const work=readVideo(io,{bvid:video.bvid},{ffmpeg:resolve('fake-decoder'),signal:ctl.signal});
    assert.equal(await decoding.promise,ctl.signal);
    ctl.abort();
    await assert.rejects(work,cancelled);
    assert.equal(mock.mock.callCount(),1);
    assert.deepEqual(calls,['/x/web-interface/view','/x/player/videoshot']);
  }finally{mock.mock.restore();syncBuiltinESMExports();}
});

test('aborting an uncooperative model or search releases the reader without reporting a stale result',async()=>{
  for(const stopAt of ['search','model']){
    const ctl=new AbortController(),entered=Promise.withResolvers(),late=Promise.withResolvers();
    const reports=[];
    const io={resolve:ref=>ref,call:path=>path.endsWith('/view')?video:{}};
    const exa={available:()=>true,search:(q,t,style,{signal})=>{entered.resolve(signal);return late.promise;}};
    const model=(job,{signal})=>{entered.resolve(signal);return late.promise;};
    const reader=createReader({io,model,exa});
    const work=reader.run('pick',{signal:ctl.signal,progress:s=>reports.push(s),
      ...(stopAt==='search'?{allowExa:true,keyword:'机器人'}:{ref:{bvid:video.bvid}})});
    assert.equal(await entered.promise,ctl.signal);
    ctl.abort();
    await assert.rejects(work,cancelled);
    late.resolve(stopAt==='search'?[]:{out:'旧结果'});
    await turn();
    assert.deepEqual(reports,stopAt==='search'?['exa']:['read','model']);
  }
});
