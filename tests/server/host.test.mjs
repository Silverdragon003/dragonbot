import test from 'node:test';
import assert from 'node:assert/strict';
import {tmpdir} from 'node:os';
import {basename,dirname,join} from 'node:path';
import {existsSync,linkSync,mkdirSync,mkdtempSync,readFileSync,writeFileSync,realpathSync,readdirSync,renameSync,rmSync,symlinkSync,unlinkSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {projectRoot} from '../../platform/paths.mjs';
import {createProtection} from '../../platform/runtime/protection.mjs';
import {startHost,preview,transition} from '../../apps/server/host.mjs';
import {copyResources} from '../../apps/server/resources.mjs';
import {identityFile,openProfiles} from '../../apps/server/profiles.mjs';
import {sendControl} from '../../apps/server/control.mjs';
import {createLegacyReader} from '../../apps/server/legacy-reader.mjs';
import {stage,exported} from './fixture-legacy.mjs';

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
function isolated(t,kind='standard'){
  const opts=fixture(t,kind),sealed=new Map();
  // Opaque, temporary handles keep this test independent of the user's
  // platform keystore. Only the real bridge workers see their synthetic key.
  const protection={
    seal(data){
      const key=randomBytes(32);
      sealed.set(key.toString('hex'),Buffer.from(data));
      return key;
    },
    open:key=>Buffer.from(sealed.get(key.toString('hex')))
  };
  const acquire=async({root})=>({root,release(){}});
  const none=()=>({state:'none'});
  const legacyStartup=()=>({check:none,activate:none,restore:none});
  return {...opts,protection,acquire,legacyStartup,legacyReader:()=>async()=>({ok:true}),confirm:true};
}

test('resource migration rejects aliases, ambiguous voice paths and linked editable data before publishing files',t=>{
  const {app,root}=fixture(t,'standard');
  const source=join(app,'local'),target=join(dirname(root),'3.0','local');
  mkdirSync(dirname(target));
  const config=join(source,'config.json'),copy=()=>copyResources(source,target);
  assert.throws(()=>copyResources(source,join(source,'nested')),{code:'migration-path'});
  for(const value of ['{','null','[]','{"ttsHome":0}']){
    writeFileSync(config,value);
    assert.throws(copy,{code:'migration-config'});
  }
  for(const path of ['../tts',join(app,'model'),'../../different/../app/local/tts']){
    writeFileSync(config,JSON.stringify({ttsHome:path}));
    assert.throws(copy,{code:'migration-voice-path'});
  }
  writeFileSync(config,JSON.stringify({ttsHome:join(dirname(root),'external')}));
  const linked=join(source,'prompts','linked.md');
  linkSync(config,linked);
  assert.throws(copy,{code:'migration-file'});
  unlinkSync(linked);
  const redirected=join(source,'avatar');
  symlinkSync(root,redirected,process.platform==='win32'?'junction':'dir');
  assert.throws(copy,{code:'migration-file'});
  unlinkSync(redirected);
  assert.equal(existsSync(target),false);
  assert.equal(copy().copied,1);
  const before=readFileSync(config);
  writeFileSync(join(target,'config.json'),'{}');
  assert.deepEqual(readFileSync(config),before);
  assert.throws(copy,{code:'migration-resource-conflict'});
});

test('a detached installation can restart without 2.x, then restore its previous resource binding',async t=>{
  const plan=isolated(t),{root,app}=plan,base=dirname(root);
  const source=join(app,'local'),resourceRoot=join(base,'current'),previous=join(base,'previous');
  const options={...plan,resourceRoot};
  const profiles=openProfiles({...options,create:true}).list();
  const personal=join('prompts','人格设定.md');
  writeFileSync(join(source,personal),'isolated persona');
  writeFileSync(join(source,'skip.log'),'not a runtime asset');
  writeFileSync(join(source,'config.json'),'{}');
  mkdirSync(join(source,'asr'));
  writeFileSync(join(source,'asr','tokens.txt'),'fixture');
  await transition({...options,action:'switch'});
  await assert.rejects(transition({...options,action:'detach',confirm:false}),{code:'confirm'});
  mkdirSync(resourceRoot);
  const config=join(resourceRoot,'config.json');
  writeFileSync(config,'{"custom":true}');
  await assert.rejects(transition({...options,action:'detach'}),{code:'migration-resource-conflict'});
  assert.equal(readFileSync(config,'utf8'),'{"custom":true}');
  assert.equal(existsSync(join(resourceRoot,personal)),false);
  writeFileSync(config,'{}');
  const report=await transition({...options,action:'detach'});
  assert.equal(report.copied,2);assert.equal(report.reused,1);
  assert.equal((await transition({...options,action:'detach'})).copied,0);
  assert.equal(existsSync(join(resourceRoot,'skip.log')),false);
  renameSync(app,previous);
  for(const launch of [options,{...options,app:undefined}]){
    const host=await startHost(launch);
    try{
      assert.equal(host.localRoot,resourceRoot);
      assert.deepEqual(host.profiles.list().map(p=>p.id),profiles.map(p=>p.id));
      assert.equal(readFileSync(join(host.localRoot,personal),'utf8'),'isolated persona');
      assert.equal(JSON.stringify(host.status()).includes(previous),false);
    }finally{await host.stop();}
  }
  await assert.rejects(startHost({...options,resourceRoot:base}),{code:'migration-path'});
  await assert.rejects(startHost({...options,app:previous}),{code:'migration-path'});
  renameSync(previous,app);
  await assert.rejects(transition({...options,action:'rollback',legacyReader:()=>async()=>({ok:false})}),{code:'migration-legacy'});
  const continued=await startHost({...options,app:undefined});
  try{assert.equal(continued.localRoot,resourceRoot);}finally{await continued.stop();}
  assert.equal((await transition({...options,action:'reattach'})).detached,false);
  const linked=await startHost(options);
  try{assert.equal(linked.localRoot,source);}finally{await linked.stop();}
  assert.equal((await transition({...options,action:'rollback'})).to,'2.x');
  assert.equal(readFileSync(join(source,personal),'utf8'),'isolated persona');
});

test('an external journal cannot initialize a replacement directory or authorize a different archive',async t=>{
  const plan=isolated(t),{root}=plan,base=dirname(root);
  const original=openProfiles({...plan,create:true}).list();
  assert.equal(original.length,2);
  await transition({...plan,action:'switch'});
  const book=join(root,'companions.dpapi'),moved=join(base,'saved-book');
  renameSync(book,moved);
  const before=readdirSync(root);
  await assert.rejects(startHost(plan),{code:'migration-profile'});
  await assert.rejects(transition({...plan,action:'rollback'}),{code:'migration-profile'});
  assert.deepEqual(readdirSync(root),before);
  renameSync(moved,book);
  const originalHome=join(base,'other');
  mkdirSync(originalHome);
  const relocated=join(originalHome,'AstraQQ');
  renameSync(root,relocated);
  mkdirSync(root);
  await assert.rejects(startHost({...plan,acquire:()=>assert.fail('lock created in wrong directory')}),{code:'switchRequired'});
  assert.deepEqual(readdirSync(root),[]);
  // The user can explicitly select and verify the moved archive. Its new
  // authorization cannot be silently reused at the old address.
  const other={...plan,env:{...plan.env,LOCALAPPDATA:originalHome},root:relocated};
  await assert.rejects(startHost(other),{code:'switchRequired'});
  await transition({...other,action:'switch'});
  const host=await startHost(other);
  try{assert.deepEqual(host.status().companions.map(p=>p.id),original.map(p=>p.id));}
  finally{await host.stop({force:true});}
  writeFileSync(book,readFileSync(join(relocated,'companions.dpapi')));
  writeFileSync(join(root,identityFile),readFileSync(join(relocated,identityFile)));
  await assert.rejects(startHost(plan),{code:'migration-profile'});
  assert.deepEqual(readdirSync(root).sort(),[identityFile,'companions.dpapi'].sort());
});

test('independent profiles can move but a missing previously used home is not recreated',async t=>{
  const options=isolated(t,'separate');
  const fresh=await startHost(options);
  const ids=fresh.status().companions.map(p=>p.id);
  await fresh.stop();
  const base=dirname(options.root),root=join(base,'moved archive');
  renameSync(options.root,root);
  const reopened=await startHost({...options,root});
  try{assert.deepEqual(reopened.status().companions.map(p=>p.id),ids);}
  finally{await reopened.stop();}
  const home=join(root,'companions',ids[1]);
  renameSync(home,join(base,'waiting'));
  await assert.rejects(startHost({...options,root}),{code:'migration-profile'});
  assert(!existsSync(home));
});

test('a legacy single companion can create its first roster without ever falling back to a blank one',async t=>{
  const plan=isolated(t),{root,protection}=plan;
  mkdirSync(root);
  const key=join(root,'memory-key.dpapi'),book=join(root,'companions.dpapi');
  writeFileSync(key,protection.seal(randomBytes(32)));
  const step=action=>transition({...plan,action});
  await step('switch');
  let host=await startHost(plan);
  const saved=join(dirname(root),'book');
  let single,added;
  try{
    assert.deepEqual(host.status().companions.map(p=>p.id),['astra']);
    assert(!existsSync(book));
    const a=host.profiles.get('astra');
    host.profiles.save(a.id,{name:'Sol'},a.revision);
    single=readFileSync(book);
  }finally{await host.stop({force:true});}
  renameSync(book,saved);
  await assert.rejects(startHost(plan),{code:'migration-profile'});
  renameSync(saved,book);
  host=await startHost(plan);
  try{
    const a=host.profiles.get('astra');
    assert.equal(a.name,'Sol');
    host.profiles.save(a.id,{name:'Luna',enabled:false},a.revision);
    added=host.profiles.add({name:'Sun',enabled:false});
  }finally{await host.stop({force:true});}
  renameSync(book,saved);
  writeFileSync(book,single);
  await assert.rejects(startHost(plan),{code:'migration-profile'});
  renameSync(saved,book);
  // Rewrapping a key, renaming a profile and disabling it are legitimate.
  writeFileSync(key,protection.seal(protection.open(readFileSync(key))));
  await assert.rejects(transition({...plan,action:'rollback',legacyReader:()=>async()=>({ok:false})}),
    {code:'migration-legacy'});
  host=await startHost(plan);
  try{
    assert.deepEqual(host.status().companions.map(p=>[p.id,p.name,p.enabled]),
      [['astra','Luna',false],[added.id,'Sun',false]]);
  }finally{await host.stop({force:true});}
  await step('rollback');
  await assert.rejects(startHost(plan),{code:'switchRequired'});
  await step('switch');
  host=await startHost(plan);
  try{assert.equal(host.profiles.list().length,2);}
  finally{await host.stop({force:true});}
});
test('losing ownership before control is published retires workers immediately',async t=>{
  const options=fixture(t),started=Promise.withResolvers(),finish=Promise.withResolvers();
  let lost,released=0,extensionClosed=false;
  mkdirSync(options.root);
  const opening=startHost({...options,acquire:async({root,onLost})=>{
    lost=onLost;
    return {root,release(){released++;}};
  },extend:async api=>{
    started.resolve(api);
    await finish.promise;
    return {close(){extensionClosed=true;}};
  }});
  const host=await Promise.race([started.promise,opening]);
  try{
    assert(host.service.list().every(s=>s.running));
    lost();
    assert(host.draining());
    for(let i=0;i<200&&host.service.list().some(s=>s.running);i++)await delay(40);
    assert(host.service.list().every(s=>!s.running));
    assert.equal(released,0);
  }finally{
    finish.resolve();
    await assert.rejects(opening,{code:'unsafe'});
  }
  assert.equal(extensionClosed,true);
  assert.equal(released,1);
  assert(!existsSync(join(options.root,'.dragonbot-control')));
});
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
});
