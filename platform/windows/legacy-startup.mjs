import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {lstatSync,mkdirSync,readFileSync,realpathSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import {basename,dirname,join,relative,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const names=['DragonBot.lnk','Astra QQ.lnk'];
const cli=fileURLToPath(new URL('../../scripts/dragonbot.mjs',import.meta.url));
const stat=file=>lstatSync(file,{throwIfNoEntry:false});
const same=(a,b)=>typeof a==='string'&&a.toUpperCase()===b.toUpperCase();
const limit=256*1024;
function requireSafe(ok){
  if(!ok)throw Object.assign(Error('开机入口有冲突，未继续切换。'),{code:'startup-conflict'});
}
function shell(request){
  const env={};
  for(const name of ['SystemRoot','windir','SystemDrive','TEMP','TMP','USERPROFILE','APPDATA','LOCALAPPDATA','ProgramData'])
    if(process.env[name])env[name]=process.env[name];
  env.DRAGONBOT_STARTUP=fileURLToPath(new URL('./legacy-startup.ps1',import.meta.url));
  env.DRAGONBOT_SHORTCUTS=fileURLToPath(new URL('../../desktop/shortcuts.ps1',import.meta.url));
  const reply=spawnSync(join(env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),
    ['-NoLogo','-NoProfile','-NonInteractive','-Command','& ([ScriptBlock]::Create([IO.File]::ReadAllText($env:DRAGONBOT_STARTUP)))'],
    {env,windowsHide:true,timeout:30000,encoding:'utf8',maxBuffer:2*1024*1024,
      input:Buffer.from(JSON.stringify(request)).toString('base64')+'\n'});
  requireSafe(reply.status===0);
  return JSON.parse(Buffer.from(reply.stdout.trim(),'base64').toString('utf8'));
}
function directory(path,optional=false){
  requireSafe(typeof path==='string'&&/^[A-Za-z]:[\\/]/.test(path)&&!/[<>:"|?*\x00-\x1f]/.test(path.slice(2)));
  const full=resolve(path);
  requireSafe(dirname(full)!==full);
  for(let dir=full;dir!==dirname(dir);dir=dirname(dir)){
    const entry=stat(dir);
    if(optional&&!entry)continue;
    requireSafe(entry?.isDirectory()&&same(realpathSync.native(dir),dir));
  }
  return full;
}
function bytes(path,max=limit){
  const info=stat(path);
  if(!info)return null;
  requireSafe(info.isFile()&&info.nlink===1&&info.size>0&&info.size<=max);
  const data=readFileSync(path);
  requireSafe(data.length===info.size);
  return data;
}
function current(folder){
  const entries=names.map(name=>({name,data:bytes(join(folder,name))})).filter(x=>x.data);
  requireSafe(entries.length<=1);
  return entries[0]??null;
}
const matches=(a,b)=>a===b||!!(a&&b&&a.name===b.name&&a.data.equals(b.data));
function atomic(file,data,guard){
  const tmp=join(dirname(file),'.dragonbot-'+randomUUID()+'.tmp');
  writeFileSync(tmp,data,{flag:'wx',flush:true,mode:0o600});
  try{
    guard();
    renameSync(tmp,file);
  }catch(error){
    try{unlinkSync(tmp);}catch{}
    throw error;
  }
}
function unpack(value){
  requireSafe(typeof value==='string');
  const raw=Buffer.from(value,'base64');
  requireSafe(raw.length>0&&raw.length<=limit&&raw.toString('base64')===value);
  return raw;
}

// Called by the local switcher under both ownership locks. Keep the existing
// name (including Explorer's disabled state) and never create an opt-in.
// An explicit startupDir is for isolated hosts/tests, never from a client.
export function createLegacyStartup({root,kind,projectRoot,protection,backupDir,lock,startupDir,env=process.env}){
  let seen,folder;
  function apply(operation,online){
    if(kind==='separate')return {state:'absent',online:false};
    requireSafe(process.platform==='win32'&&['standard','portable'].includes(kind));
    const app=directory(projectRoot),profile=directory(root);
    const portable=kind==='portable',install=portable?dirname(app):app;
    const manifest=stat(join(app,'runtime','portable.json'));
    if(portable)requireSafe(manifest?.isFile()&&same(basename(app),'app')&&same(profile,join(install,'用户数据')));
    else requireSafe(!manifest&&same(profile,join(directory(env.LOCALAPPDATA),'AstraQQ')));
    folder??=startupDir??shell({operation:'folder'}).directory;
    const startup=directory(folder),backup=directory(backupDir,true);
    for(const path of [profile,startup]){
      const rel=relative(path,backup);
      requireSafe(rel==='..'||rel.startsWith('..\\')||/^[A-Z]:/i.test(rel));
    }
    const file=join(backup,'startup.dpapi');
    const existing=current(startup),sealed=bytes(file,limit*6);
    if(typeof lock?.legacyStartup==='boolean')requireSafe(!!existing===lock.legacyStartup);
    if(seen!==undefined)requireSafe(matches(existing,seen));
    if(!existing){
      requireSafe(!sealed);
      seen=null;
      return {state:'absent',online:false};
    }
    const {name,data}=existing,path=join(startup,name);
    const launcher=join(install,'启动 DragonBot.cmd');
    requireSafe(stat(launcher)?.isFile());
    const node=realpathSync.native(process.execPath);
    const args='"'+cli+'" start --root "'+profile+'" --app "'+app+'"';
    const scope=JSON.stringify([1,kind,profile,app,startup,name]);
    const unchanged=()=>requireSafe(matches(existing,current(directory(startup))));
    let record;
    if(sealed){
      const plain=protection.open(sealed);
      try{record=JSON.parse(plain.toString('utf8'));}finally{plain.fill(0);}
      requireSafe(record?.scope===scope);
    }else{
      const original=shell({operation:'inspect',file:path});
      requireSafe(same(original.target,launcher)&&['','--background'].includes(original.arguments));
      unchanged();
    }
    const original=record?unpack(record.original):data;
    const offline=record&&unpack(record.offline),connected=record&&unpack(record.online);
    const active=!data.equals(original);
    const isOnline=active&&data.equals(connected);
    requireSafe(!active||isOnline||data.equals(offline));
    seen=existing;
    if(operation==='check'||operation==='restore'&&!active)
      return {state:active?'active':'legacy',online:isOnline};
    if(operation==='activate'){
      requireSafe(typeof online==='boolean'&&same(basename(node),'node.exe')&&stat(cli)?.isFile());
      if(record)requireSafe(record.node===node&&record.args===args);
      if(active&&online===isOnline)return {state:'active',online};
    }
    let saved=sealed;
    if(!record){
      mkdirSync(backup,{recursive:true,mode:0o700});
      const variants=shell({operation:'render',staging:directory(backup),node,arguments:args});
      record={scope,node,args,original:original.toString('base64'),offline:variants.offline,online:variants.online};
      unpack(record.offline);unpack(record.online);
      const plain=Buffer.from(JSON.stringify(record));
      try{
        saved=protection.seal(plain);
        requireSafe(Buffer.isBuffer(saved)&&!plain.equals(saved)&&saved.length<=limit*6);
        const roundTrip=protection.open(saved);
        try{requireSafe(plain.equals(roundTrip));}finally{roundTrip.fill(0);}
      }finally{plain.fill(0);}
      // Publish recovery data before touching the live link. A crash on
      // either side of the rename can be retried without another backup.
      atomic(file,saved,()=>{unchanged();requireSafe(!stat(file));});
    }
    const next=operation==='restore'?original:unpack(online?record.online:record.offline);
    atomic(path,next,()=>{
      requireSafe(bytes(file,limit*6)?.equals(saved));
      unchanged();
    });
    seen={name,data:next};
    requireSafe(matches(seen,current(startup)));
    return operation==='restore'?{state:'legacy',online:false}:{state:'active',online};
  }
  function run(operation,online=false){
    try{return apply(operation,online);}
    catch(error){
      if(error?.code==='locked')throw error;
      requireSafe(false);
    }
  }
  return Object.freeze({check:()=>run('check'),activate:({online=false}={})=>run('activate',online),restore:()=>run('restore')});
}
