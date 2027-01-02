import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdirSync,realpathSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import {basename,dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {bytes,checkBackendLink,cli,current,directory,hash,limit,matches,parkingPrefix,requireSafe,same,startupPaths,stat} from './login.mjs';

function shell(request){
  const env={};
  for(const name of ['SystemRoot','windir','SystemDrive','TEMP','TMP','USERPROFILE','APPDATA','LOCALAPPDATA','ProgramData'])
    if(process.env[name])env[name]=process.env[name];
  env.DRAGONBOT_STARTUP=fileURLToPath(new URL('./legacy-startup.ps1',import.meta.url));
  env.DRAGONBOT_SHORTCUTS=fileURLToPath(new URL('./shortcuts.ps1',import.meta.url));
  const reply=spawnSync(join(env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),
    ['-NoLogo','-NoProfile','-NonInteractive','-Command','& ([ScriptBlock]::Create([IO.File]::ReadAllText($env:DRAGONBOT_STARTUP)))'],
    {env,windowsHide:true,timeout:30000,encoding:'utf8',maxBuffer:2*1024*1024,
      input:Buffer.from(JSON.stringify(request)).toString('base64')+'\n'});
  requireSafe(reply.status===0);
  return JSON.parse(Buffer.from(reply.stdout.trim(),'base64').toString('utf8'));
}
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
export function createLegacyStartup({root,kind,projectRoot,protection,backupDir,lock,startupDir,env=process.env,detached=false}){
  let seen,location,verified;
  function apply(operation,online){
    if(kind==='separate')return {state:'absent',online:false};
    requireSafe(process.platform==='win32'&&['standard','portable'].includes(kind));
    location??=startupDir?{directory:startupDir,disabled:[]}:shell({operation:'folder'});
    requireSafe(!detached||operation==='check');
    const {app,profile,install,startup,backup,args}=startupPaths({root,kind,projectRoot,env,folder:location.directory,backupDir,detached});
    const file=join(backup,'startup.dpapi');
    const existing=current(startup),sealed=bytes(file,limit*6);
    if(seen===undefined&&typeof lock?.legacyStartup==='boolean')requireSafe(!!existing===lock.legacyStartup);
    if(seen!==undefined)requireSafe(matches(existing,seen));
    const parked=current(backup,parkingPrefix(sealed));
    function authorize(link){
      // For a migrated item, the desktop must preserve exactly the bytes the
      // owner checked against the protected rollback receipt, even while off.
      verified={directory:startup,disabled:location.disabled,node:realpathSync.native(process.execPath),args,
        ...(detached&&{originalApp:app}),
        ...(sealed&&{receipt:hash(sealed),name:link.name,digest:hash(link.data)})};
    }
    if(!existing&&!sealed){
      seen=null;
      authorize(null);
      return {state:'absent',online:false};
    }
    requireSafe(existing||parked);
    const {name,data}=existing??parked,path=join(startup,name);
    const launcher=join(install,'启动 DragonBot.cmd');
    if(!detached)requireSafe(stat(launcher)?.isFile());
    const node=realpathSync.native(process.execPath);
    const scope=JSON.stringify([1,kind,profile,app,startup,name]);
    const unchanged=()=>requireSafe(matches(existing,current(directory(startup))));
    let record;
    if(sealed){
      const plain=protection.open(sealed);
      try{record=JSON.parse(plain.toString('utf8'));}finally{plain.fill(0);}
      requireSafe(record?.scope===scope);
      if(!existing){
        // Only an explicitly parked, byte-for-byte authenticated variant
        // counts as off. A missing link alone is still a conflict.
        requireSafe(data.equals(unpack(record.online))||data.equals(unpack(record.offline)));
        seen=null;
        authorize(parked);
        return {state:'absent',online:false};
      }
    }else{
      const original=shell({operation:'inspect',file:path});
      if(matches(existing,parked)){
        // The user first opted in on 3.0. There was no 2.x link to restore.
        const enabled=checkBackendLink(node,args,original.target,original.arguments);
        unchanged();
        seen=existing;
        authorize(existing);
        if(operation!=='restore')return {state:'active',online:enabled};
        requireSafe(!stat(file)&&matches(parked,current(directory(backup),parkingPrefix(null))));
        unchanged();
        unlinkSync(path);
        seen=null;
        return {state:'absent',online:false};
      }
      requireSafe(same(original.target,launcher)&&['','--background'].includes(original.arguments));
      unchanged();
    }
    const original=record?unpack(record.original):data;
    const offline=record&&unpack(record.offline),connected=record&&unpack(record.online);
    const active=!data.equals(original);
    const isOnline=active&&data.equals(connected);
    requireSafe(!active||isOnline||data.equals(offline));
    seen=existing;
    if(active)authorize(existing);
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
  return Object.freeze({check:()=>run('check'),details:()=>verified,
    activate:({online=false}={})=>run('activate',online),restore:()=>run('restore')});
}
