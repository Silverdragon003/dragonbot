import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {createSupervisor} from '../../apps/server/supervisor.mjs';
import {childEnvironment,launchBridge} from '../../apps/server/worker.mjs';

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
test('a removed speaker is absent from public status while the next worker report is pending',async t=>{
  let receive;
  const service=createSupervisor({...fixture(t),bridge:(_opts,_config,observe)=>{
    const done=Promise.withResolvers();
    receive=observe;
    return {ready:Promise.resolve(),exit:done.promise,end:async()=>done.resolve(),request:async()=>({result:'idle'})};
  }});
  t.after(()=>service.close({force:true}));
  await service.start(first);
  const voice={id:'oldclip'},other={id:'active'};
  receive({type:'callMenu',voices:[voice,other]});
  receive({qqState:'online',calls:0,ttsJa:voice.id,qqVoiceId:voice.id,qqTtsJa:'@call',ttsZh:other.id});
  assert.equal(service.status(first).stats.ttsJa,voice.id);
  receive({type:'voiceMenu',voices:[other]});
  assert.doesNotMatch(JSON.stringify(service.list()),/oldclip/);
  assert.equal(service.status(first).stats.qqTtsJa,'@call');
  assert.equal(service.status(first).stats.ttsZh,other.id);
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
  streams[3].observe({type:'liveStatus',phase:'ready',localUrl:'current',matrix:['111']});
  assert.equal(service.menus(first).connection.localUrl,'current');
  assert.doesNotMatch(JSON.stringify(service.status(first)),/current|matrix/);
});
test('an unconfigured OpenAI call route does not pause an independent QQ chat route',async t=>{
  for(const [chatSource,callSource,auxSource,deepKey,online] of [
    ['custom','api',undefined,false,true], // Old local model, before explicit auxiliary routes.
    ['subscription','api','api',false,true],
    ['deepseek','api','deepseek',true,true],
    ['deepseek','api','deepseek',false,false],
    ['subscription','api','deepseek',false,false],
    ['api','api','subscription',false,false],
    ['api','subscription','subscription',false,false]
  ])await t.test([chatSource,callSource,auxSource,deepKey?'key':'no key'].join('/'),async t=>{
    const opts=fixture(t),loaded=[];
    opts.profiles.worker=(id,{offline})=>{
      loaded.push(offline);
      return {
        profile:{...opts.profiles.get(id),chatSource,callSource,auxSource},
        login:{paused:offline,...(!offline?{appSecret:'fake-login'}:{})},
        ...(!offline&&deepKey?{deepseekKey:'fake-ds'}:{})
      };
    };
    let stats;
    const service=createSupervisor({...opts,offline:false,bridge:(_opts,config,observe)=>{
      assert.equal(config.offlineOnly,!online);
      assert.equal(config.login.paused,!online);
      assert.equal(config.login.appSecret,online?'fake-login':undefined);
      assert.equal(config.deepseekKey,online&&deepKey?'fake-ds':undefined);
      assert.equal(!!config.speechSession,online);
      stats=observe;
      const done=Promise.withResolvers();
      return {ready:Promise.resolve(),exit:done.promise,end:async()=>done.resolve(),
        request:async()=>({result:'ok'})};
    }});
    t.after(()=>service.close({force:true}));
    const state=await service.start(first);
    assert.deepEqual(loaded,online?[false]:[false,true]);
    assert.equal(state.issue,online?undefined:'noKey');
    assert.equal(state.offline,!online);
    if(online){
      stats({qqState:'online',calls:0,callAvailable:false});
      assert.equal(service.status(first).stats.callAvailable,false);
      assert.equal((await service.command(first,{type:'qqConnection',action:'pause'})).result,'ok');
    }else await assert.rejects(service.command(first,{type:'qqConnection',action:'resume'}),{code:'unavailable'});
  });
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

test('a busy grace period and a last-moment veto leave both companions available',async t=>{
  const ended=[];
  let busy='activity';
  const service=createSupervisor({...fixture(t),bridge:(_,{profile})=>{
    const done=Promise.withResolvers();
    return {ready:Promise.resolve(),exit:done.promise,
      end:async()=>{ended.push(profile.id);done.resolve();},
      request:async({type})=>({result:profile.id===second&&busy===type?'calling':'idle'})};
  }});
  t.after(()=>service.close({force:true}));
  await service.startAll();
  const original=service.list().map(s=>s.run);
  await assert.rejects(service.close({wait:25}),{code:'calling'});
  assert.deepEqual(ended,[]);
  assert.deepEqual(service.list().map(s=>s.run),original);
  busy='retire';
  await assert.rejects(service.close(),{code:'calling'});
  assert.deepEqual(ended,[first]);
  assert.notEqual(service.status(first).run,original[0]);
  assert.equal(service.status(second).run,original[1]);
  assert(service.list().every(s=>s.phase==='running'));
  busy='activity';
  setTimeout(()=>{busy=false;},25);
  await service.close({wait:1500});
  assert.deepEqual(ended,[first,first,second]);
});

test('lost ownership supersedes a stuck retire and ignores its late veto',async t=>{
  const entered=Promise.withResolvers(),reply=Promise.withResolvers(),ended=[];
  const service=createSupervisor({...fixture(t),bridge:(_,{profile})=>{
    const exited=Promise.withResolvers();
    return {ready:Promise.resolve(),exit:exited.promise,
      request(){entered.resolve();return reply.promise;},
      end(){ended.push(profile.id);exited.resolve();return exited.promise;}};
  }});
  await service.startAll();
  const ordinary=service.stop(first);
  await entered.promise;
  // The retire reply might never arrive. A forced end cannot rely on it.
  await Promise.all([service.close({force:true}),service.close({force:true}),ordinary]);
  assert.deepEqual(ended.sort(),[first,second].sort());
  reply.resolve({result:'calling'});
  await delay(0);
  assert(service.list().every(s=>!s.running&&s.phase==='stopped'));
  assert.throws(()=>service.start(first),{code:'closed'});
});

test('a normal close cannot restore retired peers after forced shutdown',async t=>{
  const closing=Promise.withResolvers(),ack=Promise.withResolvers(),starts=[],ends=[];
  const service=createSupervisor({...fixture(t),bridge:(_,{profile:{id}})=>{
    starts.push(id);
    const exited=Promise.withResolvers();
    return {ready:Promise.resolve(),exit:exited.promise,
      request:async({type})=>({result:type==='retire'&&id===second?'calling':'idle'}),
      async end(){
        ends.push(id);
        if(id===first){closing.resolve();await ack.promise;}
        exited.resolve();
      }};
  }});
  await service.startAll();
  const ordinary=service.close();
  await closing.promise;
  // The second partner has already refused graceful retirement. Let
  // the first one finish only after both have been asked to stop.
  await delay(0);
  const forced=service.close({force:true});
  ack.resolve();
  await Promise.all([ordinary,forced]);
  assert.deepEqual(starts,[first,second]);
  assert.deepEqual(ends,[first,second]);
  assert(service.list().every(s=>!s.running));
  assert.throws(()=>service.start(second),{code:'closed'});
});
