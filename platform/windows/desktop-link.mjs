import {execFile} from 'node:child_process';
import {lstatSync,readFileSync,realpathSync} from 'node:fs';
import {basename,isAbsolute,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {projectRoot} from '../paths.mjs';
import {systemShell} from './powershell.mjs';

// Called by setup and the Electron main process only. No renderer-supplied
// paths, shell substitutions, saved credentials or startup-folder writes.
export async function desktopShortcut({root=projectRoot,node=process.execPath,desktop}={}){
  // Windows Installer and runner TEMP can use an 8.3 alias. IShellLink
  // expands it on save, so compare against the same canonical path.
  root=realpathSync.native(resolve(root));
  const dir=join(root,'apps','desktop'),target=join(dir,'node_modules','electron','dist','electron.exe');
  const icon=join(root,'assets','astra.ico');
  const exists=file=>lstatSync(file,{throwIfNoEntry:false})?.isFile();
  if(process.platform!=='win32'||!isAbsolute(node)||basename(node).toLowerCase()!=='node.exe'||
    [root,node].some(v=>/["\0\r\n]/.test(v))||![target,icon,node,join(dir,'main.mjs')].every(exists))
    throw Error('请先安装 Electron 和 Node.js。');
  const request={root,target,icon,desktop,args:'"'+dir+'" "--dragon-node='+node+'" --configured'};
  // An early 3.0 shortcut carried its profile on the command line. Only
  // refresh a matching one. Never take over a different profile's link.
  const config=join(root,'local','desktop-profile.json');
  const saved=lstatSync(config,{throwIfNoEntry:false});
  if(saved?.isFile()&&saved.size<=16384){
    try{
      const profile=JSON.parse(readFileSync(config,'utf8').replace(/^\uFEFF/,''));
      if(typeof profile.root==='string'&&isAbsolute(profile.root)&&!/[\r\n"\0]/.test(profile.root)){
        request.profile=profile.root;
        request.online=profile.online===true;
      }
    }catch{/* A broken profile does not authorize replacing an explicit link. */}
  }
  const env={};
  for(const key of ['SystemRoot','windir','SystemDrive','TEMP','TMP','USERPROFILE','APPDATA','LOCALAPPDATA','ProgramData'])
    if(process.env[key])env[key]=process.env[key];
  env.DRAGONBOT_ENTRY=fileURLToPath(new URL('./desktop-link.ps1',import.meta.url));
  env.DRAGONBOT_LINKS=fileURLToPath(new URL('./shortcuts.ps1',import.meta.url));
  return new Promise((accept,reject)=>{
    const child=execFile(systemShell(),
      ['-NoProfile','-NoLogo','-NonInteractive','-Command','& ([ScriptBlock]::Create([IO.File]::ReadAllText($env:DRAGONBOT_ENTRY)))'],
      {windowsHide:true,timeout:30000,env},(error,out)=>{
        const name=out.trim();
        if(error||!['DragonBot','DragonBot 3.0'].includes(name))reject(Error('无法创建桌面图标。请检查桌面权限和同名快捷方式。'));
        else accept(name);
      });
    child.stdin.on('error',()=>{});
    child.stdin.end(Buffer.from(JSON.stringify(request)).toString('base64')+'\n');
  });
}
