import {canRegisterLogin} from '../../platform/runtime/desktop.mjs';
import {backendLogin} from '../../platform/windows/login.mjs';
import {parseArgs} from 'node:util';
import {createHash} from 'node:crypto';
import {isAbsolute,join,basename} from 'node:path';
import {existsSync,readFileSync,lstatSync} from 'node:fs';
import {spawn} from 'node:child_process';
import {setTimeout as sleep} from 'node:timers/promises';
import {projectRoot} from '../../platform/paths.mjs';
import {fault} from '../server/worker.mjs';

// Optional local shortcut for a profile explicitly selected on this PC.
// An ordinary CLI invocation (including a no-argument preview) ignores it.
export function configuredArgs(file=join(projectRoot,'local','desktop-profile.json')){
  const stat=lstatSync(file,{throwIfNoEntry:false});
  if(!stat)return [];
  if(!stat.isFile()||stat.size>16384)throw Error('请检查 local/desktop-profile.json。');
  const profile=JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/,''));
  if(!profile||typeof profile.root!=='string'||
     (profile.app!==undefined&&typeof profile.app!=='string')||
     (profile.online!==undefined&&typeof profile.online!=='boolean')||
     Object.keys(profile).some(k=>!['root','app','online'].includes(k)))
    throw Error('请检查桌面档案路径和联网设置。');
  const args=['--root',profile.root,...(profile.app===undefined?[]:['--app',profile.app]),...(profile.online?['--online']:[])];
  desktopArgs(args);
  return args;
}

export function desktopArgs(args,inside=false){
  // Desktop links use the same live profile as the double-click launcher.
  // Never combine it with a second set of options from a shortcut.
  if(inside&&args.length===2&&args[0].startsWith('--dragon-node=')&&args[1]==='--configured')
    args=[args[0],...configuredArgs()];
  const {values:v}=parseArgs({args,allowPositionals:false,options:{
    root:{type:'string'},app:{type:'string'},online:{type:'boolean'},attach:{type:'boolean'},
    background:{type:'boolean'},'no-bili':{type:'boolean'},help:{type:'boolean'},
    ...(inside?{'dragon-node':{type:'string'}}:{})
  }});
  if([v.root,v.app].some(x=>x!==undefined&&(!isAbsolute(x)||/[\r\n\0]/.test(x))))throw Error('请指定绝对路径。');
  if(!v.root&&(v.app||v.background||v.online||v.attach))throw Error('请用 --root 明确指定档案。');
  if(v.online&&v.attach)throw Error('--attach 沿用正在运行的后台，不能同时指定 --online。');
  if(inside&&(!isAbsolute(v['dragon-node']||'')||!/^node(?:\.exe)?$/i.test(basename(v['dragon-node']))||
    !existsSync(v['dragon-node'])))throw Error('请使用 node scripts/desktop.mjs 启动。');
  return v;
}

export function cliArgs(options){
  return ['--root',options.root,...(options.app?['--app',options.app]:[]),...(options['no-bili']?['--no-bili']:[]),
    ...(options.online?['--online']:[])];
}

export async function connectDesktop(client,options,{spawnNode=spawn,delay=sleep,root=projectRoot,attempts=150}={}){
  const get=()=>client.send({action:'status'});
  try{return {started:false,status:await get()};}
  catch(e){if(options.attach||e.code!=='offline')throw e;}
  // The Node owner enforces the legacy migration journal, service ownership
  // and vault lock. Never switch, stop an existing owner, or retry a switch.
  const env={...process.env};
  for(const key of Object.keys(env))if(/^(?:ELECTRON_|NODE_OPTIONS|NODE_INSPECT_|NODE_DEBUG)/i.test(key))delete env[key];
  const child=spawnNode(options['dragon-node'],[join(root,'scripts/dragonbot.mjs'),'start',...cliArgs(options)],{
    env,cwd:root,windowsHide:true,detached:true,stdio:['ignore','ignore','pipe']
  });
  let stopped=false,failure='offline',report='';
  child.once('error',()=>{stopped=true;});
  child.once('exit',()=>{stopped=true;});
  child.stderr?.on('error',()=>{});
  child.stderr?.on('data',v=>{
    report=(report+v.toString()).slice(-1000);
    const code=report.match(/\[([a-zA-Z-]+)\]\s*$/)?.[1];
    if(code)failure=code;
  });
  child.unref();child.stderr?.unref?.();
  for(let i=0;i<attempts;i++){
    await delay(350);
    try{return {started:!stopped,status:await get()};}
    catch(e){if(e.code!=='offline')throw e;}
    if(stopped)throw fault(failure);
  }
  throw fault('timeout');
}

// Independent profiles own a separate Electron login item. Migrated profiles
// use only the selected backend's shortcut, never a second Electron entry.
export function loginControl({app,shell,options,kind,entry,env,platform=process.platform,exe=process.execPath}){
  const allowed=canRegisterLogin(kind,platform)&&!options.attach;
  if(allowed&&kind!=='separate'&&(entry?.originalApp||options.app)&&shell?.readShortcutLink&&shell?.writeShortcutLink)
    return backendLogin({shell,options,kind,entry,env});
  const supported=allowed&&kind==='separate';
  const suffix=createHash('sha256').update(options.root.toLowerCase()).digest('hex').slice(0,16);
  const item={name:'DragonBot Preview '+suffix,path:exe,args:[join(projectRoot,'apps','desktop'),
    '--dragon-node='+options['dragon-node'],...cliArgs(options),'--background']};
  function read(){
    if(!supported)return {supported:false,enabled:false};
    try{return {supported:true,enabled:!!app.getLoginItemSettings(item).openAtLogin};}
    catch{return {supported:false,enabled:false};}
  }
  return {read,write(enabled){
    if(!supported||typeof enabled!=='boolean')throw fault('unsupported');
    app.setLoginItemSettings({...item,openAtLogin:enabled});
    const next=read();
    if(!next.supported||next.enabled!==enabled)throw fault('startup');
  }};
}
