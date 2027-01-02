import {spawnSync} from 'node:child_process';
import {gitExecutable} from '../source.mjs';
import {commit,development} from './github.mjs';
import {trustedTree} from './archive.mjs';

const official=/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)Silverdragon003\/dragonbot(?:\.git)?\/?$/i;
const dirty='检测到未提交的文件或本地提交变化。请先提交或另存，更新不会清理工作区。';
export function commands(root){
  const exe=gitExecutable(root);
  return (args,binary=false)=>{
    const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>
      /^(PATH|SystemRoot|ComSpec|windir|SystemDrive|PATHEXT|TEMP|TMP|LOCALAPPDATA|APPDATA|USERPROFILE|HOMEDRIVE|HOMEPATH|HOME|ProgramFiles(?:\(x86\))?|ProgramData|PROCESSOR_ARCHITECTURE|OS|LANG|HTTPS?_PROXY|NO_PROXY|SSH_AUTH_SOCK)$/i.test(k)));
    const result=spawnSync(exe,args,{cwd:root,windowsHide:true,timeout:120000,maxBuffer:32*1024*1024,
      env:{...env,GIT_TERMINAL_PROMPT:'0',GCM_INTERACTIVE:'Never'},stdio:'pipe'});
    if(result.error?.code==='ENOENT')throw Error('找不到 Git，请安装 Git for Windows 后重试。');
    if(result.status!==0||result.error)throw Error('Git '+args[0]+' 未完成，请检查网络、分支和本地文件。');
    return binary?result.stdout:result.stdout.toString('utf8').trimEnd();
  };
}

export function checkout(run,current){
  const branch=current.channel==='dev'?development:'main';
  function head(){
    if(run(['rev-parse','--show-prefix'])!==''||!official.test(run(['remote','get-url','origin'])))
      throw Error('请从官方 DragonBot 仓库根目录更新。不会更换 origin。');
    if(run(['branch','--show-current'])!==branch)throw Error('此渠道只更新 '+branch+'，不会切换当前分支。');
    const sha=run(['rev-parse','--verify','HEAD']);
    if(!commit.test(sha))throw Error('Git 提交编号无效。');
    return sha;
  }
  const before=head();
  function unchanged(){
    if(head()!==before||run(['status','--porcelain=v1','--untracked-files=normal']))throw Error(dirty);
  }
  return {before,prepare({sha,ref}){
    unchanged();
    if(!commit.test(sha)||!(ref==='refs/heads/'+development||/^refs\/tags\/v3\.\d+\.\d+$/.test(ref)))
      throw Error('更新目标无效。');
    run(['fetch','--no-tags','--no-recurse-submodules','origin',ref]);
    if(run(['rev-parse','--verify','FETCH_HEAD^{commit}'])!==sha)throw Error('更新目标已经变化，请重新检查。');
    try{run(['merge-base','--is-ancestor',before,sha]);}
    catch{throw Error('存在本地提交或分支已分叉，不能快进。请自行合并，未重置本机分支。');}
    const tree=trustedTree(run(['ls-tree','-rz',sha]).split('\0').filter(Boolean).map(row=>{
      const [info,path]=row.split('\t'),[mode,type,sha]=info.split(' ');
      return {mode,type,path,sha};
    }));
    // Read repository bytes independently of the machine's autocrlf setting.
    const bytes=run(['-c','core.autocrlf=false','archive','--format=zip','--prefix=dragonbot/',sha],true);
    return {tree,bytes,finish(){
      unchanged();
      run(['merge','--ff-only','--no-overwrite-ignore','--no-edit',sha]);
    }};
  }};
}
