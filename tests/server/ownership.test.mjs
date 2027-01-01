import {test} from 'node:test';
import assert from 'node:assert/strict';
import subprocess,{spawn} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {existsSync,linkSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,realpathSync,rmSync,symlinkSync,unlinkSync,writeFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {basename,dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {acquireOwnership,discoverRoots} from '../../platform/runtime/ownership.mjs';

const unsafe={code:'unsafe'},busy={code:'busy'};
const windows=process.platform==='win32';
const marker='.dragonbot-v3',lock=marker+'.lock';
function fixture(t){
  const parent=realpathSync.native(tmpdir()),base=mkdtempSync(join(parent,'dragonbot-owner-'));
  t.after(()=>{
    assert.equal(dirname(base),parent);assert.ok(basename(base).startsWith('dragonbot-owner-'));
    assert.equal(realpathSync.native(base),base);
    rmSync(base,{recursive:true,maxRetries:4,retryDelay:50});
  });
  return base;
}
function portable(base){
  const dir=join(base,'app','runtime');
  mkdirSync(dir,{recursive:true});
  writeFileSync(join(dir,'portable.json'),'{}');
  return join(base,'用户数据');
}
function spawnFixture(t,exe,args,base,extra={}){
  const env={SystemRoot:process.env.SystemRoot,windir:process.env.SystemRoot,TEMP:base,TMP:base,
    APPDATA:base,LOCALAPPDATA:base,HOME:base,...extra};
  const child=spawn(exe,args,{env,windowsHide:true,stdio:['pipe','pipe','pipe']});
  const done=once(child,'close');
  child.stdin.on('error',()=>{});
  t.after(async()=>{child.stdin.end();await done;});
  return {child,done,output:Promise.race([
    once(child.stdout,'data').then(([data])=>data.toString().trim()),done.then(()=>'<closed>')
  ])};
}

test('read-only preview lists the old standard, portable and explicit roots without opening a profile',t=>{
  const base=fixture(t),projectRoot=join(base,'绿 色','app'),env={LOCALAPPDATA:join(base,'local')};
  const bundle=portable(dirname(projectRoot)),standard=join(env.LOCALAPPDATA,'AstraQQ'),other=join(base,'new');
  mkdirSync(standard,{recursive:true});mkdirSync(bundle);
  writeFileSync(join(standard,'companions.dpapi'),'unreadable fixture');
  const before=readdirSync(base,{recursive:true});
  const roots=discoverRoots({projectRoot,env,root:other});
  assert.deepEqual(roots,[
    {root:standard,kind:'standard',exists:true},
    {root:bundle,kind:'portable',exists:true},
    {root:other,kind:'separate',exists:false,explicit:true}
  ]);
  for(const root of [standard,bundle]){
    const list=discoverRoots({projectRoot:dirname(projectRoot),env,root});
    assert.equal(list.length,2);
    assert.equal(list.find(row=>row.explicit)?.root,root);
  }
  assert.equal(existsSync(other),false);
  assert.deepEqual(readdirSync(base,{recursive:true}),before);
});

test('only a fresh explicit root becomes standalone; old standard, portable and unmarked copies never do',async t=>{
  const base=fixture(t),old=join(base,'AstraQQ'),bundle=portable(join(base,'绿色')),copy=join(base,'copy');
  mkdirSync(old);mkdirSync(bundle);mkdirSync(copy);
  writeFileSync(join(copy,'qq.dpapi'),'opaque');
  const before=readdirSync(base,{recursive:true});
  for(const root of [old,bundle,copy,join(old,'companions'),join(bundle,'nested'),join(copy,'nested'),'relative'])
    await assert.rejects(acquireOwnership({root}),unsafe);
  for(const kind of ['standard','portable','unknown'])await assert.rejects(acquireOwnership({root:copy,kind}),unsafe);
  assert.deepEqual(readdirSync(base,{recursive:true}),before);
});

test('one writable owner per directory, independent roots, idempotent release and restart',async t=>{
  const base=fixture(t),root=join(base,'folder','新档'),other=join(base,'other');
  const a=await acquireOwnership({root});
  try{
    assert.equal(a.root,realpathSync.native(root));
    assert.deepEqual(readdirSync(root).sort(),[marker,lock]);
    await assert.rejects(acquireOwnership({root}),busy);
    await assert.rejects(acquireOwnership({root:join(root,'another')}),unsafe);
    await assert.rejects(acquireOwnership({root}),busy);
    const independent=await acquireOwnership({root:other});
    await independent.release();
    writeFileSync(join(root,'companions.dpapi'),'opaque');
  }finally{await Promise.all([a.release(),a.release()]);}
  const b=await acquireOwnership({root});
  await b.release();
  assert.equal(discoverRoots({root,env:{}}).find(x=>x.explicit).marked,true);
});

test('a second process cannot acquire the same root and process exit releases it without stale PID cleanup',async t=>{
  const base=fixture(t),root=join(base,'owner');
  const url=new URL('../../platform/runtime/ownership.mjs',import.meta.url).href;
  const code="const {acquireOwnership}=await import(process.argv[1]);const lease=await acquireOwnership({root:process.argv[2]});"+
    "console.log('owned');process.stdin.once('data',()=>process.exit(17));";
  const {child,output,done}=spawnFixture(t,process.execPath,['--input-type=module','-e',code,url,root],base);
  assert.equal(await output,'owned');
  await assert.rejects(acquireOwnership({root}),busy);
  child.stdin.end('exit');
  assert.equal((await done)[0],17);
  const next=await acquireOwnership({root});await next.release();
});

test('link aliases, redirected parents and shared lock files cannot claim a profile',async t=>{
  const base=fixture(t),root=join(base,'target'),alias=join(base,'link');
  mkdirSync(root);
  symlinkSync(root,alias,windows?'junction':'dir');
  for(const path of [alias,join(alias,'new')])await assert.rejects(acquireOwnership({root:path}),unsafe);
  assert.deepEqual(readdirSync(root),[]);
  const source=join(base,'file');
  writeFileSync(source,'');
  linkSync(source,join(root,lock));
  await assert.rejects(acquireOwnership({root}),unsafe);
  assert.equal(existsSync(join(root,marker)),false);
});

test('revoking the standalone marker reports a lost lease exactly once and retains the lock through shutdown',async t=>{
  const root=join(fixture(t),'owner');
  const events=[];
  let check;
  t.mock.method(globalThis,'setInterval',fn=>{check=fn;return {unref(){}};});
  const lease=await acquireOwnership({root,onLost:error=>events.push(error.code)});
  try{
    check();assert.deepEqual(events,[]);
    unlinkSync(join(root,marker));
    check();check();
    assert.deepEqual(events,['unsafe']);
    await assert.rejects(acquireOwnership({root}),busy);
  }finally{await lease.release();}
});

test('Windows compatibility uses the portable panel digest and the unsuffixed updater lock until EOF',
  {skip:!windows},async t=>{
    const base=fixture(t),root=join(base,'演练','用户数据');
    mkdirSync(root,{recursive:true});
    const name='Local\\DragonBotFixture_'+randomUUID();
    const digest=createHash('sha256').update(root.toUpperCase()).digest('hex').toUpperCase();
    // Use a private namespace and synthetic logon/process status for both
    // sides. Never attempt to acquire the running desktop's real mutex.
    const code=String.raw`
$ErrorActionPreference='Stop'
$body=[IO.File]::ReadAllText($env:TEST_HELPER)
$body=$body.Substring(0,$body.LastIndexOf('Enter-DragonLegacyRoot $env:'))
$body=$body.Replace('Local\AstraQQ_Private_v1',$env:TEST_MUTEX)
if($body.Contains('AstraQQ_Private_v1')){throw 'namespace'}
. ([ScriptBlock]::Create($body))
function Test-DragonOtherSession {return $false}
function Test-DragonOldProcess {return $false}
function Get-DragonLegacyStartup {return $true}
$names=@(Get-DragonOwnershipNames $env:TEST_ROOT 'portable')
if($names[0] -cne ($env:TEST_MUTEX+'_'+$env:TEST_DIGEST) -or $names[1] -cne $env:TEST_MUTEX){throw 'wrong mutex'}
Enter-DragonLegacyRoot $env:TEST_ROOT $env:TEST_KIND
`;
    const guard=kind=>spawnFixture(t,join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),
      ['-NoLogo','-NoProfile','-NonInteractive','-Command',code],base,{TEST_MUTEX:name,TEST_DIGEST:digest,
        TEST_ROOT:root,TEST_KIND:kind,TEST_HELPER:fileURLToPath(new URL('../../platform/windows/ownership.ps1',import.meta.url))});
    const owner=guard('portable');
    assert.equal(await owner.output,'startup');
    assert.equal(await guard('portable').output,'busy');
    assert.equal(await guard('standard').output,'busy');
    owner.child.stdin.end();await owner.done;
    const next=guard('standard');
    assert.equal(await next.output,'startup');
    next.child.stdin.end();await next.done;
});

test('Windows bridge refuses other sessions and orphan writers, retaining the old lock on health-check failure',
  {skip:!windows,timeout:20000},async t=>{
    const base=fixture(t),root=portable(base),helper=join(base,'mock.ps1');
    mkdirSync(root);
    const mutex='Local\\DragonBotFixture_'+randomUUID();
    const body=readFileSync(new URL('../../platform/windows/ownership.ps1',import.meta.url),'utf8')
      .replaceAll('Local\\AstraQQ_Private_v1',mutex);
    const start=body.lastIndexOf('Enter-DragonLegacyRoot $env:');
    assert.ok(start>0&&body.includes(mutex)&&!body.includes('AstraQQ_Private'));
    writeFileSync(helper,body.slice(0,start)+[
      "function Test-DragonOtherSession {",
      "  if([IO.File]::Exists($env:TEST_BROKEN)){throw 'logon information unavailable'}",
      "  return $env:TEST_STATUS -eq 'other'",
      "}",
      "function Test-DragonOldProcess {return $env:TEST_STATUS -eq 'writer'}",
      "function Get-DragonLegacyStartup {return $true}",
      body.slice(start)
    ].join('\n'));
    const original=spawn,broken=join(base,'test-broken');
    let status='other',check,lease;
    const mock=t.mock.method(subprocess,'spawn',(exe,args,options)=>
      original(exe,args,{...options,env:{...options.env,DRAGONBOT_LOCK_HELPER:helper,TEST_STATUS:status,TEST_BROKEN:broken}}));
    syncBuiltinESMExports();
    try{
      assert.equal(spawn,mock);
      const options={root,kind:'portable'};
      await assert.rejects(acquireOwnership(options),unsafe);
      status='writer';
      await assert.rejects(acquireOwnership(options),busy);
      assert.deepEqual(readdirSync(root),[]);
      status='ready';
      const lost=Promise.withResolvers();
      t.mock.method(globalThis,'setInterval',fn=>{check=fn;return {unref(){}};});
      lease=await acquireOwnership({...options,onLost:lost.resolve});
      assert.equal(lease.legacyStartup,true);
      assert.deepEqual(readdirSync(root),[lock]);
      writeFileSync(broken,'');
      check();
      assert.equal((await lost.promise).code,'unsafe');
      // Probe only the synthetic updater mutex from a different process.
      const probe=()=>original(join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),
        ['-NoProfile','-NonInteractive','-Command',"$m=[Threading.Mutex]::new($false,$env:TEST_MUTEX);if($m.WaitOne(0)){$m.ReleaseMutex();exit 1}"],
        {windowsHide:true,env:{SystemRoot:process.env.SystemRoot,TEST_MUTEX:mutex}});
      assert.equal((await once(probe(),'close'))[0],0);
    }finally{
      await lease?.release();
      mock.mock.restore();
      syncBuiltinESMExports();
    }
});
