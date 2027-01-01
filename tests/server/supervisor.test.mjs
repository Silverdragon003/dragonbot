import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {createSupervisor} from '../../src/server/supervisor.mjs';
import {childEnvironment,launchBridge} from '../../src/server/worker.mjs';

const first='astra',second='7'.repeat(32);
function fixture(t){
  const root=mkdtempSync(join(tmpdir(),'db3-workers-'));
  t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:3}));
  const list=[{id:first,name:'Astra',enabled:true},{id:second,name:'蓝鲸',enabled:true}];
  const get=id=>list.find(p=>p.id===id)??assert.fail('unexpected ID');
  const profiles={get,list:()=>list,worker:id=>({profile:get(id),memoryKey:Buffer.alloc(32,id===first?6:7).toString('base64')})};
  return {root,localRoot:join(root,'local'),profiles,offline:true,backoff:[15,30]};
}
async function waitFor(condition){
  for(let i=0;i<800;i++){if(condition())return;await delay(15);}
  assert.fail('worker timeout');
}
test('two independent bridge processes, isolated memory, automatic restart and deliberate retirement',async t=>{
  const opts=fixture(t),children=new Map(),events=[];
  const service=createSupervisor({...opts,bridge:(opt,config,observe)=>{
    assert.equal(config.offlineOnly,true);
    assert.equal(config.openaiKey,undefined);
    const child=launchBridge(opt,config,observe);
    children.set(config.profile.id,child);
    return child;
  },onChange:state=>events.push(state)});
  t.after(()=>service.close({force:true}));
  const launched=await service.startAll();
  assert.deepEqual(launched.map(s=>s.phase),['running','running']);
  assert.notEqual(children.get(first).pid,children.get(second).pid);
  const next=service.status(second).run;
  const request={type:'memory',section:'notes',action:'list'};
  const before=await service.command(first,request);
  assert.equal(before.result,'ok');
  const added=await service.command(first,{...request,action:'add',pinned:true,text:'测试纸船是蓝色的',revision:before.revision});
  assert.equal(added.result,'ok');
  assert.equal((await service.command(second,request)).total,0);
  assert.equal((await service.command(second,{...request,action:'delete',revision:added.revision,id:'1'})).result,'conflict');
  await assert.rejects(service.command(first,{type:'call',action:'new'}),{code:'unavailable'});
  await assert.rejects(service.command(first,{type:'confirmBinding',accepted:true}),{code:'invalid'});
  // End only our private child, outside the supervisor's requested stop path.
  const failed=children.get(first);
  await failed.end();
  await waitFor(()=>children.get(first)!==failed&&service.status(first).phase==='running');
  assert.ok(events.some(e=>e.id===first&&e.phase==='retry'));
  assert.equal(service.status(second).run,next);
  assert.equal((await service.command(first,request)).total,1);
  assert.equal((await service.command(second,request)).total,0);
  const clean=JSON.stringify([service.list(),events]);
  assert.doesNotMatch(clean,/纸船|memoryKey|localUrl|openid|login|appSecret/i);
  assert.equal(await service.activity(first),'idle');
  await service.stop(first);
  await delay(75);
  assert.equal(service.status(first).phase,'stopped');
  assert.equal(service.status(second).phase,'running');
  await service.close();
});
test('a repeatedly crashing worker is paused, late packets never change the new generation',async t=>{
  const streams=[];
  const service=createSupervisor({...fixture(t),bridge:(opts,config,observe)=>{
    const done=Promise.withResolvers();
    streams.push({observe,crash:done.resolve});
    return {ready:Promise.resolve(),exit:done.promise,end:async()=>done.resolve(),request:async()=>({result:'idle'})};
  }});
  t.after(()=>service.close({force:true}));
  await Promise.all([service.start(first),service.start(first)]);
  assert.equal(streams.length,1);
  for(let i=0;i<3;i++){
    streams[i].crash();
    await waitFor(()=>i===2?service.status(first).phase==='paused':streams.length>i+1);
  }
  assert.equal(service.status(first).attempts,2);
  await service.start(first);
  streams[0].observe({type:'liveStatus',phase:'active',localUrl:'late'});
  assert.deepEqual(service.status(first).call,{phase:'idle'});
  assert.equal(service.status(first).attempts,0);
  streams[3].observe({type:'liveStatus',phase:'waiting',localUrl:'current',matrix:['111']});
  assert.equal(service.menus(first).connection.localUrl,'current');
  assert.doesNotMatch(JSON.stringify(service.status(first)),/current|matrix/);
});
test('busy veto, secret filtering and absence of credentials fail closed',async t=>{
  const opts=fixture(t);
  const env=childEnvironment({...opts,env:{OPENAI_API_KEY:'x',DEEPSEEK_API_KEY:'y',CODEX_API_KEY:'z',
    DRAGONBOT_MASTER_KEY_FILE:'no',node_options:'bad',LANG:'en_US'}});
  assert.equal(env.LANG,'en_US');
  assert.equal(env.DRAGONBOT_MANAGED_ROOT,opts.root);
  assert.doesNotMatch(JSON.stringify(env),/MASTER_KEY|API_KEY|node_options/i);
  let isBusy=true;
  const service=createSupervisor({...opts,offline:false,bridge:(opts,config)=>{
    assert.ok(config.offlineOnly);
    assert.equal(config.speechSession,undefined);
    const done=Promise.withResolvers();
    return {ready:Promise.resolve(),exit:done.promise,end:async()=>done.resolve(),
      request:async()=>({result:isBusy?'calling':'idle'})};
  }});
  t.after(()=>service.close({force:true}));
  const status=await service.start(first);
  assert.equal(status.issue,'noKey');
  await assert.rejects(service.stop(first),{code:'calling'});
  await assert.rejects(service.close(),{code:'calling'});
  assert.equal(service.status(first).running,true);
  isBusy=false;
  await service.close();
});
