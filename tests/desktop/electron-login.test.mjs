// Opt in on Windows with DRAGONBOT_TEST_ELECTRON_LOGIN=1. Electron is used
// only for shell links. No browser window, account, service or real Startup.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {basename,dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {loginControl} from '../../apps/desktop/launcher.mjs';
import {createLegacyStartup} from '../../platform/windows/legacy-startup.mjs';

const prefix='dragonbot-login-',here=fileURLToPath(import.meta.url);
const binary=fileURLToPath(new URL('../../apps/desktop/node_modules/electron/dist/electron.exe',import.meta.url));
const cli=fileURLToPath(new URL('../../scripts/dragonbot.mjs',import.meta.url));
function paths(base,kind){
  const portable=kind==='portable',install=join(base,'旧版 & 安装'),projectRoot=portable?join(install,'app'):install;
  const root=portable?join(install,'用户数据'):join(base,'AstraQQ'),appData=join(base,'Roaming');
  const startupDir=join(appData,'Microsoft','Windows','Start Menu','Programs','Startup');
  const backupDir=join(dirname(root),'.dragonbot-backups',createHash('sha256').update(root.toUpperCase()).digest('hex'));
  return {kind,root,projectRoot,appData,startupDir,backupDir,launcher:join(install,'启动 DragonBot.cmd'),
    link:join(startupDir,portable?'Astra QQ.lnk':'DragonBot.lnk'),env:{LOCALAPPDATA:base}};
}

async function exercise({app,shell}){
  const base=process.cwd(),{KIND,PHASE,NODE_EXE,NONCE}=process.env;
  assert(basename(base).startsWith(prefix)&&base===realpathSync.native(tmpdir()));
  assert.equal(readFileSync(join(base,'nonce'),'utf8'),NONCE);
  const {root,projectRoot,env,link,launcher,startupDir}=paths(base,KIND);
  app.setPath('userData',join(base,'electron'));
  app.setPath('sessionData',join(base,'electron'));
  await app.whenReady();
  if(PHASE==='seed'){
    assert(shell.writeShortcutLink(link,'create',{target:launcher,args:'--background'}));
    return;
  }
  const options={root,app:projectRoot,'dragon-node':NODE_EXE,online:true};
  const entry=JSON.parse(readFileSync(join(base,'entry.json')));
  assert.equal(entry.directory,startupDir);
  const open=()=>loginControl({shell,options,entry,kind:KIND,env});
  const login=open(),migrated=KIND==='portable';
  if(PHASE==='check'){
    assert.equal(login.read().supported,true);
    assert.equal(login.read().enabled,!migrated);
    return;
  }
  assert.equal(login.read().supported,true);
  assert.equal(login.read().enabled,migrated);
  if(!migrated)login.write(true);
  const before=readFileSync(link),shortcut=shell.readShortcutLink(link);
  assert.equal(shortcut.target.toUpperCase(),NODE_EXE.toUpperCase());
  // A migrated offline link stays offline even in an online desktop session.
  assert.equal(shortcut.args,'"'+cli+'" start --root "'+root+'" --app "'+projectRoot+'"'+(migrated?'':' --online'));
  login.write(false);
  assert.deepEqual(readdirSync(startupDir),[]);
  const restarted=open();
  assert.equal(restarted.read().enabled,false);
  restarted.write(true);
  assert.deepEqual(readFileSync(link),before);
  if(migrated)restarted.write(false);
}

if(process.versions.electron){
  const electron=createRequire(import.meta.url)('electron');
  exercise(electron).then(()=>electron.app.exit(0),error=>{console.error(error.stack);electron.app.exit(1);});
}else if(process.platform==='win32'&&process.env.DRAGONBOT_TEST_ELECTRON_LOGIN==='1'&&existsSync(binary)){
  const {test}=await import('node:test');
  for(const kind of ['standard','portable'])test('Electron login toggle and Node rollback for '+kind,t=>{
    const parent=realpathSync.native(tmpdir()),base=mkdtempSync(join(parent,prefix)),nonce=randomUUID();
    t.after(()=>{
      assert.equal(dirname(base),parent);assert(basename(base).startsWith(prefix));
      assert.equal(realpathSync.native(base),base);
      rmSync(base,{recursive:true,maxRetries:10,retryDelay:100});
    });
    const f=paths(base,kind),data=join(base,'electron');
    for(const dir of [f.projectRoot,f.root,f.startupDir,f.backupDir,data])mkdirSync(dir,{recursive:true});
    writeFileSync(f.launcher,'@exit /b 1');
    writeFileSync(join(base,'nonce'),nonce);
    for(const file of ['.dragonbot-control','.dragonbot-profiles.dpapi'])writeFileSync(join(f.root,file),'fixture');
    writeFileSync(join(f.backupDir,'switch.dpapi'),'fixture');
    function run(phase){
      const env={SystemRoot:process.env.SystemRoot,windir:process.env.SystemRoot,PATH:process.env.PATH,
        TEMP:base,TMP:base,USERPROFILE:base,HOME:base,APPDATA:f.appData,LOCALAPPDATA:base,
        KIND:kind,PHASE:phase,NODE_EXE:realpathSync.native(process.execPath),NONCE:nonce};
      const child=spawnSync(binary,['--user-data-dir='+data,'--disable-background-networking','--disable-sync',
        '--disable-default-apps','--no-first-run','--host-resolver-rules=MAP * ~NOTFOUND',here],
        {env,cwd:base,windowsHide:true,encoding:'utf8',timeout:30000});
      assert.equal(child.status,0,child.error?.message||child.stderr);
    }
    const sealed=new Map(),protection={
      seal(raw){const token=randomBytes(32);sealed.set(token.toString('hex'),Buffer.from(raw));return token;},
      open(token){return Buffer.from(sealed.get(token.toString('hex')));}
    };
    const open=()=>createLegacyStartup({...f,protection});
    function withOwner(phase){
      const owner=open();
      owner.check();
      writeFileSync(join(base,'entry.json'),JSON.stringify({...owner.details(),online:true}));
      run(phase);
    }
    if(kind==='portable'){
      mkdirSync(join(f.projectRoot,'runtime'));
      writeFileSync(join(f.projectRoot,'runtime','portable.json'),'{}');
      run('seed');
      assert.deepEqual(open().activate({online:false}),{state:'active',online:false});
    }
    withOwner('toggle');
    withOwner('check');
    const absent={state:'absent',online:false};
    assert.deepEqual(open().check(),kind==='portable'?absent:{state:'active',online:true});
    assert.deepEqual(open().restore(),absent);
    assert.deepEqual(open().activate({online:true}),absent);
    assert.deepEqual(readdirSync(f.startupDir),[]);
    if(kind==='portable'){
      writeFileSync(join(f.backupDir,'disabled-Astra QQ.lnk'),'modified');
      assert.throws(()=>open().check(),{code:'startup-conflict'});
    }
  });
}
