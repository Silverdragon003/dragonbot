import test from 'node:test';
import assert from 'node:assert/strict';
import {tmpdir} from 'node:os';
import {basename,dirname,join} from 'node:path';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,writeFileSync,realpathSync,rmSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {projectRoot} from '../../src/paths.mjs';
import {createProtection} from '../../src/platform/protection.mjs';
import {startHost,preview,transition} from '../../src/server/host.mjs';
import {openProfiles} from '../../src/server/profiles.mjs';
import {sendControl} from '../../src/server/control.mjs';

function fixture(t,kind='separate'){
  const base=mkdtempSync(join(realpathSync.native(tmpdir()),'db3-host-'));
  const root=join(base,{separate:'archive',standard:'AstraQQ',portable:'用户数据'}[kind]),app=join(base,'app');
  const master=join(base,'master');
  writeFileSync(master,randomBytes(32),{mode:0o600});
  const env={...process.env,LOCALAPPDATA:base,DRAGONBOT_MASTER_KEY_FILE:master};
  for(const k of Object.keys(env))if(/_API_KEY$|^ASTRA_|NODE_OPTIONS/i.test(k))delete env[k];
  mkdirSync(join(app,'local','prompts'),{recursive:true});
  mkdirSync(join(app,'desktop'));mkdirSync(join(app,'src'));
  for(const file of ['desktop/companions.ps1','src/bridge.mjs'])writeFileSync(join(app,file),'');
  if(kind==='portable'){
    mkdirSync(join(app,'runtime'));writeFileSync(join(app,'runtime','portable.json'),'{}');
  }
  t.after(()=>{
    assert.equal(realpathSync.native(base),base);
    assert.equal(dirname(base),realpathSync.native(tmpdir()));
    assert.match(basename(base),/^db3-host-/);
    rmSync(base,{recursive:true,maxRetries:5});
  });
  return {root,app,env};
}
test('CLI preview is read-only, start has no HTTP listener, status, stop, and exclusive ownership work across processes',async t=>{
  const {root,app,env}=fixture(t);
  const base=[join(projectRoot,'scripts','dragonbot.mjs')];
  const args=['--root',root,'--app',app];
  const cli=async(action,...extra)=>{
    const result=await promisify(execFile)(process.execPath,[...base,action,...args,...extra],{env,windowsHide:true,timeout:45000});
    return JSON.parse(result.stdout);
  };
  assert.equal((await cli('preview')).find(i=>i.explicit).exists,false);
  assert.ok(!existsSync(root));
  const child=spawn(process.execPath,[...base,'start',...args],{env,windowsHide:true,stdio:['ignore','pipe','pipe']});
  let output='';
  child.stderr.on('data',v=>output+=v);
  child.stdout.on('data',v=>output+=v);
  const exit=once(child,'close');
  t.after(async()=>{if(child.exitCode===null){child.kill();await exit;}});
  for(let i=0;i<450&&!existsSync(join(root,'.dragonbot-control'))&&child.exitCode===null;i++)await delay(80);
  assert.equal(child.exitCode,null,output);
  const state=await cli('status');
  assert.equal(state.offline,true);
  assert.deepEqual(state.companions.map(p=>p.name),['Astra','大肥鱼']);
  assert.deepEqual(state.companions.map(p=>p.phase),['running','running']);
  assert.ok(state.companions.every(p=>p.offline&&!p.qqBound));
  await assert.rejects(cli('start'),e=>e.stderr.includes('[busy]'));
  const stopped=await cli('stop-companion','--id','astra');
  assert.equal(stopped.companions[0].phase,'stopped');
  const started=await cli('start-companion','--id','astra');
  assert.equal(started.companions[0].phase,'running');
  assert.notEqual(started.companions[0].run,state.companions[0].run);
  assert.equal(started.companions[1].run,state.companions[1].run);
  assert.deepEqual(await cli('stop'),{stopped:true});
  assert.equal((await exit)[0],0,output);
  assert.ok(!existsSync(join(root,'.dragonbot-control')));
  await assert.rejects(cli('status'),e=>e.stderr.includes('[offline]'));
  assert.doesNotMatch(output,/appSecret|memoryKey|userOpenid|localUrl|openaiKey|api_key|:\/\//i);
});
for(const kind of ['standard','portable'])test('real bridges on an isolated '+kind+' copy, switch and rollback keep current memory',async t=>{
  const options=fixture(t,kind);
  const {root,env,app}=options;
  const protection=createProtection({root,env});
  const profiles=openProfiles({...options,protection,create:true,portable:kind==='portable'});
  assert.equal(profiles.list().length,2);
  profiles.bind('astra',{appId:'10001',userOpenid:'fictional',appSecret:'fictional',paused:true});
  const text='测试用的观测日志';
  writeFileSync(join(app,'local','prompts','测试.md'),text);
  const old=readFileSync(join(root,'companions.dpapi'));
  let held=false,owner='legacy',interrupted=true;
  const acquire=async({root,kind:actual})=>{
    assert.equal(actual,kind);if(held)throw Object.assign(Error('busy'),{code:'busy'});
    held=true;return {root,release(){held=false;}};
  };
  // Native exclusion and .lnk behavior have dedicated tests. Never ask for
  // a real user's legacy mutex or shortcuts from this integration fixture.
  const legacyStartup=()=>({
    check:()=>({state:owner}),
    activate(){if(interrupted){interrupted=false;throw Error('interrupt');}return {state:owner='active'};},
    restore(){return {state:owner='legacy'};}
  });
  const plan={...options,protection,acquire,legacyStartup};
  assert.equal(preview(options).find(i=>i.explicit).kind,kind);
  await assert.rejects(startHost(plan),{code:'switchRequired'});
  await assert.rejects(transition({...plan,action:'switch'}),{code:'confirm'});
  const proof=await transition({...plan,action:'rehearse'});
  assert.equal(proof.verified,true);
  assert.equal(proof.companions,2);
  assert.equal(owner,'legacy');
  assert.deepEqual(old,readFileSync(join(root,'companions.dpapi')));
  await assert.rejects(transition({...plan,action:'switch',confirm:true}),/interrupt/);
  await assert.rejects(startHost(plan),{code:'switchRequired'});
  const completed=await transition({...plan,action:'recover',confirm:true});
  assert.equal(completed.phase,'complete');
  assert.equal(owner,'active');
  const host=await startHost(plan);
  t.after(()=>host.stop({force:true}));
  const status=await sendControl(plan,{action:'status'});
  assert.equal(status.companions[0].qqPaused,true);
  const msg={type:'memory',section:'notes',action:'list'};
  const {revision}=await host.service.command('astra',msg);
  const result=await host.service.command('astra',{...msg,revision,action:'add',text,pinned:true});
  assert.equal(result.result,'ok');
  await assert.rejects(transition({...plan,action:'rollback',confirm:true}),{code:'busy'});
  await host.stop();
  const returned=await transition({...plan,action:'rollback',confirm:true});
  assert.equal(returned.to,'2.x');
  assert.equal(owner,'legacy');
  assert.equal(readFileSync(join(app,'local','prompts','测试.md'),'utf8'),text);
  assert.equal((await transition({...plan,action:'rehearse'})).memories,1);
  assert.deepEqual(old,readFileSync(join(root,'companions.dpapi')));
  assert.equal(held,false);
});
