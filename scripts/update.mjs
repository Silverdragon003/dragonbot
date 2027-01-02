import {createInterface} from 'node:readline/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {projectRoot} from '../platform/paths.mjs';
import {claimInstallation} from '../platform/runtime/install-lock.mjs';
import {github,development,commit} from './update/github.mjs';
import {applyArchive,installation,inspect,matchesTree,planArchive,trustedTree,unpack,workspace} from './update/archive.mjs';
import {checkout,commands} from './update/git.mjs';
import {prepareBuild} from './update/build.mjs';

async function confirm(){
  const terminal=createInterface({input:process.stdin,output:process.stdout});
  try{return /^y(es)?$/i.test((await terminal.question('将更新程序、依赖和管理页，保留个人档案与模型。输入 Y 继续，回车取消  ')).trim());}
  finally{terminal.close();}
}

export async function update(root,{check=false,approve=confirm,log=console.log,client=github(),git,prepare=prepareBuild,
  verify=verifyInstallation}={}){
  root=resolve(root);
  const current=installation(root);
  const repo=current.checkout?checkout(git??commands(root),current):null;
  const before=repo?.before??current.revision;
  const info={version:current.version,channel:current.channel};
  log('正在检查 GitHub · '+(current.channel==='dev'?development:'3.x 正式版'));
  const next=await client.latest(current.version);
  if(next&&!commit.test(next.sha))throw Error('无效的更新目标。');
  let tree;
  if(!repo&&next&&next.sha!==before&&current.channel==='dev'){
    // A downloaded ZIP has no .git metadata. A tree comparison also handles
    // CI-only commits and direct installations with no remembered revision.
    tree=trustedTree(await client.tree(next.sha));
    if(matchesTree(root,current,tree))return {...info,result:'current'};
  }
  if(!next||next.sha===before)return {...info,result:'current'};
  info.target=next.version??next.sha.slice(0,8);
  log('发现更新 · '+(before?.slice(0,8)??current.version)+' → '+info.target);
  if(check)return {...info,result:'available'};
  if(!await approve())return {...info,result:'cancelled'};
  const release=claimInstallation(root,true);
  try{
    if(JSON.stringify(installation(root))!==JSON.stringify(current))throw Error('检查期间安装记录已变化，请重新检查。');
    log('正在获取并校验程序文件…');
    const revision=repo?.prepare(next);
    tree??=revision?.tree??trustedTree(await client.tree(next.sha));
    const files=unpack(revision?.bytes??await client.source(next.sha),tree,current,next);
    const plan=repo?{changes:[]}:planArchive(root,current,files,next.sha);
    const work=workspace(root);
    try{
      const deps=await prepare(root,files,work,{log});
      applyArchive(root,plan,work,{deps,finish:revision?.finish??(()=>verify(root,files))});
    }finally{
      try{work.close();}catch{log('临时文件仍被占用，已保留在 '+work.stage);}
    }
    return {...info,result:'updated'};
  }finally{release();}
}

function verifyInstallation(root,files){
  const current=installation(root);
  if(current.names.length!==files.size||current.names.some(name=>!files.get(name)?.equals(inspect(root,name))))
    throw Error('写入后的源码校验失败。');
}

export async function main(args){
  const json=args.includes('--json'),check=args.includes('--check'),yes=args.includes('--yes');
  if(args.some(a=>!['--check','--yes','--json'].includes(a))||json&&!check||check&&yes||new Set(args).size!==args.length)
    throw Error('请双击更新，或指定 --check 仅检查、--yes 确认安装。');
  if(!check&&(process.platform!=='win32'||process.arch!=='x64'))
    throw Error('自动安装适用于 Windows x64。其他平台请按更新说明重新构建。');
  const result=await update(projectRoot,{check,approve:yes?async()=>true:confirm,log:json?()=>{}:console.log});
  if(json)return console.log(JSON.stringify(result));
  const messages={
    current:result.channel==='dev'?'开发版已与 dev/3.0 同步。':'暂无更新的 3.x 正式版。',
    cancelled:'已取消，原文件未改动。',
    available:'停止后台并退出后，双击「更新 DragonBot.cmd」即可安装。',
    updated:'更新完成。请从桌面图标或「启动 DragonBot.cmd」打开新版。'
  };
  console.log(messages[result.result]);
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url)
  main(process.argv.slice(2)).catch(error=>{
    console.error('未能完成更新。'+error.message);
    process.exitCode=error.code==='rateLimit'?2:1;
  });
