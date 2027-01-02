import {createHash,randomUUID} from 'node:crypto';
import {lstatSync,readFileSync,realpathSync,unlinkSync,writeFileSync} from 'node:fs';
import {basename,dirname,join,relative,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

// Shared by the migration owner and the desktop. Neither callers of the web
// API nor renderer messages choose an executable, a filename or a directory.
const names=['DragonBot.lnk','Astra QQ.lnk'];
export const cli=fileURLToPath(new URL('../../scripts/dragonbot.mjs',import.meta.url));
export const stat=file=>lstatSync(file,{throwIfNoEntry:false});
export const hash=data=>createHash('sha256').update(data).digest('hex');
export const same=(a,b)=>typeof a==='string'&&typeof b==='string'&&a.toUpperCase()===b.toUpperCase();
export const limit=256*1024;
export function requireSafe(ok){
  if(!ok)throw Object.assign(Error('开机入口有冲突，未继续操作。'),{code:'startup-conflict'});
}
export function directory(path,optional=false){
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
export function bytes(path,max=limit){
  const info=stat(path);
  if(!info)return null;
  requireSafe(info.isFile()&&info.nlink===1&&info.size>0&&info.size<=max);
  const data=readFileSync(path);
  requireSafe(data.length===info.size);
  return data;
}
export function current(folder,prefix=''){
  const entries=names.map(name=>({name,data:bytes(join(folder,prefix+name))})).filter(x=>x.data);
  requireSafe(entries.length<=1);
  return entries[0]??null;
}
export const matches=(a,b)=>a===b||!!(a&&b&&a.name===b.name&&a.data.equals(b.data));
export function startupPaths({root,kind,projectRoot,env,folder,backupDir,detached=false}){
  requireSafe(process.platform==='win32'&&['standard','portable'].includes(kind));
  if(detached)requireSafe(kind==='standard'&&typeof projectRoot==='string'&&resolve(projectRoot)===projectRoot&&!/["\r\n\0]/.test(projectRoot));
  const app=detached?projectRoot:directory(projectRoot),profile=directory(root);
  const portable=kind==='portable',install=portable?dirname(app):app;
  const manifest=!detached&&stat(join(app,'runtime','portable.json'));
  if(portable)requireSafe(manifest?.isFile()&&same(basename(app),'app')&&same(profile,join(install,'用户数据')));
  else requireSafe(!manifest&&same(profile,join(directory(env.LOCALAPPDATA),'AstraQQ')));
  const startup=directory(folder),backup=directory(backupDir??join(dirname(profile),'.dragonbot-backups',
    hash(profile.toUpperCase())),true);
  for(const path of [profile,startup]){
    const rel=relative(path,backup);
    requireSafe(rel==='..'||rel.startsWith('..\\')||/^[A-Z]:/i.test(rel));
  }
  const args='"'+cli+'" start --root "'+profile+'" --app "'+app+'"';
  return {app,profile,install,startup,backup,args};
}
export function checkBackendLink(node,args,target,actual){
  requireSafe(same(basename(node),'node.exe')&&same(target,node));
  for(const flags of ['',' --online',' --no-bili',' --no-bili --online']){
    if(actual===args+flags)return flags.endsWith(' --online');
  }
  requireSafe(false);
}

// Existing migrations have a protected receipt with the exact offline and
// online variants. Park the chosen bytes only while off. A first opt-in with
// no 2.x shortcut instead retains a copy as evidence of what 3.0 created.
export const parkingPrefix=sealed=>sealed?'disabled-':'created-';
const failed={supported:false,enabled:false,mode:'backend',reason:'conflict'};
const publish=(path,data)=>writeFileSync(path,data,{flag:'wx',mode:0o600,flush:true});

export function backendLogin({shell,options,kind,entry,env=process.env}){
  let owner,paths,node,last,cache;
  const resolvePaths=()=>startupPaths({root:options.root,kind,projectRoot:entry.originalApp??options.app,detached:!!entry.originalApp,env,
    folder:entry.directory});
  function identity(){
    const {profile,backup}=paths;
    for(const path of [join(profile,'.dragonbot-profiles.dpapi'),join(backup,'switch.dpapi')]){
      const info=stat(path);
      requireSafe(info?.isFile()&&info.nlink===1&&info.size>0);
    }
    const control=bytes(join(profile,'.dragonbot-control'),8192);
    requireSafe(control);
    return control;
  }
  function inspect(path,expected){
    if(cache?.path===path&&cache.data.equals(expected))return cache.online;
    const link=shell.readShortcutLink(path);
    const online=checkBackendLink(node,paths.args,link.target,link.args);
    requireSafe(expected.equals(bytes(path)));
    cache={path,data:expected,online};
    return online;
  }
  function snapshot(){
    const {startup,backup}=paths;
    const active=current(startup);
    const receipt=entry.receipt;
    const prefix=parkingPrefix(receipt),parked=current(backup,prefix);
    if(active&&parked)requireSafe(matches(active,parked));
    if(!receipt&&active)requireSafe(parked);
    const item=active??parked;
    if(receipt)requireSafe(item&&item.name===entry.name&&hash(item.data)===entry.digest);
    const name=item?.name??names[0];
    const link=join(startup,name),saved=join(backup,prefix+name);
    const online=active?inspect(link,active.data):parked?inspect(saved,parked.data):entry.online;
    return {active,parked,receipt,link,saved,online,disabled:entry.disabled.includes(name)};
  }
  function read(){
    try{
      if(!owner){
        requireSafe(Array.isArray(entry?.disabled)&&typeof entry.online==='boolean');
        paths=resolvePaths();
        node=realpathSync.native(entry.node);
        requireSafe(same(basename(node),'node.exe')&&stat(node)?.isFile()&&stat(cli)?.isFile()&&same(paths.args,entry.args));
        paths.args=entry.args;
        owner=identity();
      }else requireSafe(owner.equals(identity()));
      last=snapshot();
      if(last.disabled)return {...failed,reason:'disabled'};
      return {supported:true,enabled:!!last.active,mode:'backend',online:last.online};
    }catch{last=undefined;return {...failed};}
  }
  function unchanged(state){
    const now=resolvePaths();
    requireSafe(now.startup===paths.startup&&now.backup===paths.backup&&owner.equals(identity()));
    const receipt=bytes(join(paths.backup,'startup.dpapi'),limit*6);
    requireSafe(receipt?hash(receipt)===entry.receipt:!entry.receipt);
    const fresh=snapshot();
    requireSafe(matches(state.active,fresh.active)&&matches(state.parked,fresh.parked));
  }
  function render(online){
    const file=join(paths.backup,'.login-'+randomUUID()+'.lnk');
    const args=paths.args+(entry.noBili?' --no-bili':'')+(online?' --online':'');
    requireSafe(!stat(file)&&shell.writeShortcutLink(file,'create',{
      target:node,args,cwd:dirname(node),description:'DragonBot 3.0'
    }));
    const data=bytes(file);
    try{requireSafe(data&&inspect(file,data)===online);return data;}
    finally{if(data?.equals(bytes(file)))unlinkSync(file);}
  }
  function write(enabled){
    if(typeof enabled!=='boolean'||!last||last.disabled)throw Object.assign(Error('unsupported'),{code:'unsupported'});
    const state=last;
    try{
      unchanged(state);
      if(enabled===!!state.active)return;
      if(!state.parked){
        const data=state.active?.data??render(state.online);
        unchanged(state);
        publish(state.saved,data);
        state.parked={name:basename(state.link),data};
      }
      unchanged(state);
      if(enabled){
        publish(state.link,state.parked.data);
        state.active=state.parked;
        unchanged(state);
        if(state.receipt)unlinkSync(state.saved);
      }else unlinkSync(state.link);
      const after=read();
      requireSafe(after.supported&&after.enabled===enabled);
    }catch{
      last=undefined;
      throw Object.assign(Error('startup'),{code:'startup'});
    }
  }
  return {read,write};
}
