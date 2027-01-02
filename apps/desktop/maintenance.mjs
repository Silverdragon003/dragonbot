import {execFile} from 'node:child_process';
import {lstatSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {projectRoot} from '../../platform/paths.mjs';
import {desktopShortcut} from '../../platform/windows/desktop-link.mjs';

const run=promisify(execFile);
const fail=code=>Object.assign(Error(code),{code});
const regular=file=>lstatSync(file,{throwIfNoEntry:false})?.isFile();

// This bridge can only run a fixed, read-only check. The installer itself
// needs a stopped desktop and explicit confirmation outside the WebView.
export function maintenance({node,shell,root=projectRoot,platform=process.platform,exec=run,shortcut=desktopShortcut}){
  const file=join(root,'scripts','update.mjs'),cmd=join(root,'更新 DragonBot.cmd');
  const version=JSON.parse(readFileSync(join(root,'package.json'),'utf8')).version;
  const checkable=!!(regular(file)&&regular(cmd)&&regular(join(root,'scripts','source-files.json')));
  const windows=platform==='win32';
  const info={version,channel:version.includes('-dev')?'dev':'release',checkable,windows};
  let pending,offer=false,writing;
  async function check(){
    if(!checkable)throw fail('unsupported');
    const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>
      /^(?:PATH|SystemRoot|TEMP|TMP|LOCALAPPDATA|APPDATA|USERPROFILE|HOME|ProgramFiles|ProgramData|LANG|HTTPS?_PROXY|NO_PROXY)$/i.test(k)));
    let result;
    try{
      const {stdout}=await exec(node,[file,'--check','--json'],{cwd:root,env,windowsHide:true,timeout:65000,maxBuffer:32768});
      result=JSON.parse(stdout);
    }catch(e){throw fail(e.code===2?'rateLimit':'updateFailed');}
    if(result?.version!==version||result.channel!==info.channel||!['current','available'].includes(result.result)||
      result.result==='available'&&!/^(?:[0-9a-f]{8}|3\.\d+\.\d+)$/.test(result.target))throw fail('updateFailed');
    offer=result.result==='available';
    return {available:offer,...(offer?{target:result.target}:{})};
  }
  return {
    info,
    async check(){
      pending??=check().finally(()=>{pending=null;});
      return pending;
    },
    locate(){
      if(!offer||!windows||!regular(cmd))throw fail('unsupported');
      shell.showItemInFolder(cmd);
    },
    async shortcut(){
      if(!windows)throw fail('unsupported');
      writing??=shortcut({node,root}).finally(()=>{writing=null;});
      return writing;
    }
  };
}
