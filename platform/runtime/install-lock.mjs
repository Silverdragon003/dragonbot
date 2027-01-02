import {lstatSync,mkdirSync,readdirSync,unlinkSync,writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {projectRoot} from '../paths.mjs';

const busy=()=>Object.assign(Error('此安装仍在使用。请在托盘选择「停止后台并退出」，并等待安装或更新结束。'),{code:'installBusy'});
// One installation can serve several profiles. Claim before checking so two
// writers (or a late reader) cannot both get in. No process is terminated.
export function claimInstallation(root,write=false){
  let dir=root;
  for(const name of ['local','install-locks']){
    dir=join(dir,name);
    try{mkdirSync(dir,{mode:0o700});}catch(e){if(e.code!=='EEXIST')throw e;}
    if(!lstatSync(dir).isDirectory())throw busy();
  }
  const mine=(write?'edit-':'use-')+process.pid+'-'+randomUUID();
  const file=join(dir,mine);
  writeFileSync(file,'',{flag:'wx',mode:0o600});
  function release(){
    process.off('exit',release);
    try{unlinkSync(file);}catch{/* Stale leases are retired on the next run. */}
  }
  try{
    for(const other of readdirSync(dir)){
      const m=other.match(/^(edit|use)-([1-9]\d{0,9})-[\da-f-]{36}$/);
      if(!m||other===mine)continue;
      try{process.kill(Number(m[2]),0);}catch(e){
        if(e.code==='ESRCH'){
          try{unlinkSync(join(dir,other));}catch{}
          continue;
        }
      }
      if(write||m[1]==='edit')throw busy();
    }
    process.once('exit',release);
    return release;
  }catch(error){release();throw error;}
}

// Preview and read-only server packages have no Windows source updater.
export function holdRuntime(){
  if(process.platform!=='win32'||!lstatSync(join(projectRoot,'更新 DragonBot.cmd'),{throwIfNoEntry:false}))return ()=>{};
  return claimInstallation(projectRoot);
}
