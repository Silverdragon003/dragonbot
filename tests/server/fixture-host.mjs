import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename,dirname,join} from 'node:path';
import {createProtection} from '../../platform/runtime/protection.mjs';
import {sendControl} from '../../apps/server/control.mjs';
import {startHost,preview,transition} from '../../apps/server/host.mjs';
import {createLegacyReader} from '../../apps/server/legacy-reader.mjs';
import {openProfiles} from '../../apps/server/profiles.mjs';
import {stage,exported} from './fixture-legacy.mjs';

export function fixture(t,kind='separate'){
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

// Each handoff gets a different temporary home and fake startup/lock. Keep
// the real profile protection, offline workers and rollback in both cases.
export async function verifyHandoff(t,kind){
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
    details:()=>({directory:'test-startup',disabled:[]}),
    activate(){if(interrupted){interrupted=false;throw Error('interrupt');}return {state:owner='active'};},
    restore(){return {state:owner='legacy'};}
  });
  const original={...options,protection,acquire,legacyStartup};
  await assert.rejects(transition({...original,action:'rehearse'}),{code:'migration-legacy'});
  // An optional clean baseline exercises real 2.x readback on the same
  // round trip, including interruptions, without touching an installation.
  if(exported)stage(options);
  const read=exported?createLegacyReader({...options,kind,protection}):null;
  const reads=[];
  const plan={...original,legacyReader:ctx=>async copy=>{
    assert.equal(ctx.app,app);
    assert.notEqual(copy.root,root);
    assert.ok(existsSync(join(copy.root,'companions.dpapi')));
    reads.push(copy.root);
    return read?read(copy):{ok:true};
  }};
  assert.equal(preview(options).find(i=>i.explicit).kind,kind);
  await assert.rejects(startHost(plan),{code:'switchRequired'});
  await assert.rejects(transition({...plan,action:'switch'}),{code:'confirm'});
  const proof=await transition({...plan,action:'rehearse'});
  assert.equal(proof.verified,true);
  assert.equal(proof.legacyReadback,true);
  assert.equal(reads.length,1);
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
  assert.ok(!JSON.stringify(status).includes('test-startup'));
  assert.deepEqual(await sendControl(plan,{action:'desktop-login'}),
    {directory:'test-startup',disabled:[],online:false,noBili:false});
  await assert.rejects(sendControl(plan,{action:'desktop-login',path:'other'}),{code:'unsupported'});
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
  assert.equal(new Set(reads).size,5);
  assert(reads.every(path=>!existsSync(path)));
  assert.deepEqual(old,readFileSync(join(root,'companions.dpapi')));
  assert.equal(held,false);
}
