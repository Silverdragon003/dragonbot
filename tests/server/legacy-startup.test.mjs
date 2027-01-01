import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import fs,{existsSync,linkSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,realpathSync,rmSync,unlinkSync,writeFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {basename,dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createLegacyStartup} from '../../platform/windows/legacy-startup.mjs';

const windows={skip:process.platform!=='win32'};
const conflict={code:'startup-conflict'};
const absent={state:'absent',online:false},legacy={state:'legacy',online:false};
const active=online=>({state:'active',online});
function fixture(t,kind='standard'){
  const parent=realpathSync.native(tmpdir()),base=mkdtempSync(join(parent,'dragonbot-entry-'));
  t.after(()=>{
    assert.equal(dirname(base),parent);assert.ok(basename(base).startsWith('dragonbot-entry-'));
    assert.equal(realpathSync.native(base),base);
    rmSync(base,{recursive:true,maxRetries:4,retryDelay:50});
  });
  const portable=kind==='portable';
  const install=join(base,'旧版 & 用户'),projectRoot=portable?join(install,'app'):install;
  const root=portable?join(install,'用户数据'):join(base,'AstraQQ');
  const startupDir=join(base,'虚构启动夹'),backupDir=join(base,'archive');
  for(const path of [root,projectRoot,startupDir])mkdirSync(path,{recursive:true});
  if(portable){
    mkdirSync(join(projectRoot,'runtime'));
    writeFileSync(join(projectRoot,'runtime','portable.json'),'{}');
  }
  const launcher=join(install,'启动 DragonBot.cmd');
  writeFileSync(launcher,'@exit /b 1');
  const path=join(startupDir,portable?'Astra QQ.lnk':'DragonBot.lnk');
  // Opaque, memory-only test provider. No Windows user key or startup folder.
  const rows=new Map();
  const protection={
    seal(plain){
      const token=randomBytes(32);
      rows.set(token.toString('hex'),Buffer.from(plain));
      return token;
    },
    open(token){return Buffer.from(rows.get(token.toString('hex')));}
  };
  const options={kind,root,projectRoot,protection,backupDir,startupDir,env:{LOCALAPPDATA:base}};
  return {base,options,launcher,path,archive:join(backupDir,'startup.dpapi'),open:()=>createLegacyStartup(options)};
}
function shortcut({base,path},target='',args=''){
  assert.equal(dirname(dirname(path)),base);
  const code=[
    "$ErrorActionPreference='Stop'",
    '. ([ScriptBlock]::Create([IO.File]::ReadAllText($env:HELPER)))',
    'if($env:TARGET){',
    '  $link=New-DragonShellLink',
    "  try{$link.Save($env:LINK,$env:TARGET,[string]$env:ARGS,$env:TARGET,'fixture')}finally{$link.Dispose()}",
    '}',
    '$info=Get-DragonShortcut $env:LINK',
    '[Console]::WriteLine([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($info|ConvertTo-Json -Compress))))'
  ].join('\n');
  const env={SystemRoot:process.env.SystemRoot,windir:process.env.SystemRoot,TEMP:base,TMP:base,APPDATA:base,LOCALAPPDATA:base,
    HELPER:fileURLToPath(new URL('../../desktop/shortcuts.ps1',import.meta.url)),LINK:path,TARGET:target,ARGS:args};
  const result=spawnSync(join(env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),
    ['-NoProfile','-NonInteractive','-Command',code],{env,windowsHide:true,encoding:'utf8',timeout:20000});
  assert.equal(result.status,0,result.stderr);
  return JSON.parse(Buffer.from(result.stdout,'base64').toString('utf8'));
}

test('new profiles never participate in legacy startup switching',()=>{
  const entry=createLegacyStartup({kind:'separate'});
  assert.deepEqual(entry.check(),absent);assert.deepEqual(entry.activate(),absent);assert.deepEqual(entry.restore(),absent);
});

test('no existing launcher means no autostart; a new shortcut after preview needs another check',windows,t=>{
  const f=fixture(t),entry=f.open();
  assert.deepEqual(entry.check(),absent);
  assert.deepEqual(entry.activate({online:true}),absent);
  assert.deepEqual(entry.restore(),absent);
  assert.deepEqual(readdirSync(f.options.startupDir),[]);
  writeFileSync(f.path,'user shortcut');
  assert.throws(()=>entry.activate(),conflict);
  assert.equal(existsSync(f.options.backupDir),false);
});

test('portable startup uses the exact original file name and original app, then restores the original bytes',windows,t=>{
  const f=fixture(t,'portable'),entry=f.open();
  shortcut(f,f.launcher,'--background');
  const before=readFileSync(f.path);
  assert.deepEqual(entry.check(),legacy);
  assert.equal(existsSync(f.archive),false);
  assert.deepEqual(entry.activate({online:true}),active(true));
  const current=shortcut(f),saved=readFileSync(f.archive);
  const cli=fileURLToPath(new URL('../../scripts/dragonbot.mjs',import.meta.url));
  assert.equal(current.target.toUpperCase(),realpathSync.native(process.execPath).toUpperCase());
  assert.equal(current.args,'"'+cli+'" start --root "'+f.options.root+'" --app "'+f.options.projectRoot+'" --online');
  assert.deepEqual(readdirSync(f.options.startupDir),['Astra QQ.lnk']);
  assert.deepEqual(readdirSync(f.options.backupDir),['startup.dpapi']);
  assert.ok(!saved.includes(before));
  assert.deepEqual(f.open().check(),active(true));
  assert.deepEqual(entry.activate({online:true}),active(true));
  assert.deepEqual(entry.activate({online:false}),active(false));
  assert.equal(shortcut(f).args,current.args.slice(0,-' --online'.length));
  assert.deepEqual(f.open().restore(),legacy);
  assert.deepEqual(f.open().restore(),legacy);
  assert.deepEqual(readFileSync(f.path),before);
  assert.deepEqual(readFileSync(f.archive),saved);
});

test('restart after the backup was sealed but a shortcut write failed, then respect user changes',windows,t=>{
  const f=fixture(t);
  shortcut(f,f.launcher);
  const original=readFileSync(f.path),rename=fs.renameSync;
  const mock=t.mock.method(fs,'renameSync',(src,dest)=>{
    if(dest===f.path)throw Error('simulated sharing violation');
    return rename(src,dest);
  });
  syncBuiltinESMExports();
  try{assert.throws(()=>f.open().activate(),conflict);}
  finally{mock.mock.restore();syncBuiltinESMExports();}
  assert.deepEqual(readFileSync(f.path),original);
  assert.deepEqual(readdirSync(f.options.startupDir),['DragonBot.lnk']);
  const backup=readFileSync(f.archive);
  const resumed=f.open();
  assert.deepEqual(resumed.activate(),active(false));
  assert.deepEqual(readFileSync(f.archive),backup);
  writeFileSync(f.path,'user-edited link');
  for(const entry of [resumed,f.open()]){
    assert.throws(()=>entry.restore(),conflict);
    assert.throws(()=>entry.activate(),conflict);
    assert.equal(readFileSync(f.path,'utf8'),'user-edited link');
  }
  unlinkSync(f.path);
  assert.throws(()=>f.open().restore(),conflict);
  assert.equal(existsSync(f.path),false);
});

test('reject unknown launcher, additional flags, duplicate names, hard links and a mismatched portable profile',windows,t=>{
  const f=fixture(t);
  const other=join(f.base,'other.cmd');
  writeFileSync(other,'@exit /b 1');
  shortcut(f,other);
  assert.throws(()=>f.open().activate(),conflict);
  unlinkSync(f.path);
  shortcut(f,f.launcher,'--background --unexpected');
  assert.throws(()=>f.open().activate(),conflict);
  const duplicate=join(f.options.startupDir,'Astra QQ.lnk');
  writeFileSync(duplicate,'other');
  assert.throws(()=>f.open().check(),conflict);
  unlinkSync(duplicate);
  linkSync(f.path,join(f.base,'alias'));
  assert.throws(()=>f.open().check(),conflict);
  assert.equal(existsSync(f.archive),false);
  const second=fixture(t,'portable');
  assert.throws(()=>createLegacyStartup({...second.options,root:f.options.root}).activate(),conflict);
});

test('changing the link during sealing or withholding protection never replaces the original',windows,t=>{
  const f=fixture(t),entry=f.open();
  shortcut(f,f.launcher);
  const original=readFileSync(f.path);
  const seal=f.options.protection.seal;
  f.options.protection.seal=bytes=>bytes;
  assert.throws(()=>entry.activate(),conflict);
  assert.deepEqual(readFileSync(f.path),original);
  f.options.protection.seal=bytes=>{
    writeFileSync(f.path,'new user choice');
    return seal(bytes);
  };
  assert.throws(()=>entry.activate(),conflict);
  assert.equal(readFileSync(f.path,'utf8'),'new user choice');
  assert.deepEqual(readdirSync(f.options.backupDir),[]);
});
