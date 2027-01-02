import {createHash} from 'node:crypto';
import {lstatSync,mkdirSync,mkdtempSync,readFileSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {unzipSync} from 'fflate';
import {contained,sha256} from '../setup/files.mjs';
import {ciWorkflow,checkPath} from '../source.mjs';
import {channel,commit} from './github.mjs';

const listFile='scripts/source-files.json',marker='local/github-source.json';
const required=[listFile,'package.json','package-lock.json','启动 DragonBot.cmd','安装环境.cmd','更新 DragonBot.cmd',
  'apps/desktop/main.mjs','apps/server/host.mjs','apps/web/build.mjs','scripts/setup.mjs','scripts/start.ps1',
  'scripts/update.mjs','scripts/update/archive.mjs','scripts/update/github.mjs','scripts/update/git.mjs'];
const limit=8*1024*1024;
const stat=file=>lstatSync(file,{throwIfNoEntry:false});
const invalid=()=>{throw Error('更新包包含无效路径、链接或重复文件。');};
function nameOK(name){
  if(typeof name!=='string'||!name||name.length>350||/[\\:\x00-\x1f*?"<>|]/.test(name)||
    name.split('/').some(s=>!s||s==='.'||/[ .]$/.test(s)||s.toLowerCase()==='.git'||
      /^(?:con|aux|prn|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s)))invalid();
}
function manifest(value){
  if(!Array.isArray(value)||value.length>8000||!required.every(n=>value.includes(n)))throw Error('请使用完整的 DragonBot 3.0 源码。');
  const keys=new Set();
  for(const name of value){
    nameOK(name);checkPath(name);
    const key=name.toLowerCase();
    if(keys.has(key))invalid();
    keys.add(key);
  }
  return value;
}
function json(data){
  try{return JSON.parse(data.toString('utf8').replace(/^\uFEFF/,''));}
  catch{throw Error('无法读取版本或文件清单，请检查安装目录。');}
}

// Never follow junctions or hard-linked files, including local receipts.
export function inspect(root,name,dir=false){
  const dest=contained(root,name);
  let path=root;
  for(const part of name.split('/')){
    path=join(path,part);
    const s=stat(path);
    if(!s)return null;
    if(path!==dest||dir){if(!s.isDirectory())invalid();}
    else if(!s.isFile()||s.nlink!==1||s.size>limit)invalid();
  }
  return dir?dest:readFileSync(dest);
}

export function installation(root){
  if(!stat(root)?.isDirectory())invalid();
  const meta=json(inspect(root,'package.json'));
  if(meta.name!=='dragonbot')throw Error('请在 DragonBot 3.0 完整源码根目录运行。');
  const names=manifest(json(inspect(root,listFile)));
  const checkout=!!stat(join(root,'.git'));
  const raw=checkout?null:inspect(root,marker);
  const data=raw?json(raw):null;
  if(raw&&(!data?.sha256||Object.keys(data.sha256).length!==names.length||
    data.revision!==null&&!commit.test(data.revision)||names.some(n=>!/^[0-9a-f]{64}$/.test(data.sha256[n]))))
    throw Error('本地更新记录与源码不一致，请先检查手动修改。');
  return {names,version:meta.version,channel:channel(meta.version),checkout,
    revision:data?.revision??null,previous:data?.sha256,markerHash:raw?sha256(raw):undefined};
}
function receipt(revision,hashes){
  return Buffer.from(JSON.stringify({revision,sha256:hashes})+'\n');
}
// An initial local baseline protects even the first update. Never re-baseline
// a manually edited checkout when the user re-runs the dependency installer.
export function rememberSource(root){
  const current=installation(root);
  if(current.checkout||current.previous)return;
  const hashes=Object.fromEntries(current.names.map(n=>{
    const file=inspect(root,n);
    if(!file)throw Error('源码不完整，请检查 '+n);
    return [n,sha256(file)];
  }));
  mkdirSync(join(root,'local'),{recursive:true});
  writeFileSync(join(root,marker),receipt(null,hashes),{flag:'wx',mode:0o600});
}

// GitHub ZIP exports and Windows Git archives can have different line endings.
// Compare against the exact Git blob or its LF counterpart for text launchers.
function blob(data){
  return createHash('sha1').update('blob '+data.length+'\0').update(data).digest('hex');
}
function matches(name,data,expected){
  if(!data)return false;
  if(blob(data)===expected)return true;
  return /\.(cmd|ps1)$/.test(name)&&blob(Buffer.from(data.toString('utf8').replaceAll('\r\n','\n')))===expected;
}
export function trustedTree(rows){
  const tree=new Map();
  for(const {type,path,mode,sha} of rows){
    if(type==='tree')continue;
    if(type!=='blob'||!['100644','100755'].includes(mode)||!commit.test(sha)||tree.has(path))invalid();
    if(path===ciWorkflow)continue;
    tree.set(path,sha);
  }
  manifest([...tree.keys()]);
  return tree;
}
export function matchesTree(root,current,tree){
  return tree.size===current.names.length&&current.names.every(name=>matches(name,inspect(root,name),tree.get(name)));
}

export function unpack(bytes,tree,current,latest){
  let prefix,total=0;
  const seen=new Set();
  const zip=unzipSync(bytes,{filter(entry){
    const directory=entry.name.endsWith('/');
    const name=directory?entry.name.slice(0,-1):entry.name;
    nameOK(name);
    const [base,...parts]=name.split('/');
    prefix??=base;
    const key=name.toLowerCase();
    if(base!==prefix||seen.has(key)||seen.size>=10000)invalid();
    seen.add(key);
    if(entry.originalSize>limit||(total+=entry.originalSize)>64*1024*1024)throw Error('更新包超出大小限制。');
    if(directory)return false;
    const file=parts.join('/');
    if(file===ciWorkflow)return false;
    if(!tree.has(file))invalid();
    return true;
  }});
  const files=new Map();
  for(const [path,content] of Object.entries(zip)){
    const name=path.slice(prefix.length+1),bytes=Buffer.from(content);
    if(!matches(name,bytes,tree.get(name)))throw Error('文件与 GitHub 提交不符，已停止更新。请重新下载 '+name);
    files.set(name,bytes);
  }
  const names=manifest(json(files.get(listFile)));
  if(files.size!==tree.size||names.length!==files.size||names.some(n=>!files.has(n)))
    throw Error('更新包与文件清单不一致。');
  const pkg=json(files.get('package.json'));
  if(pkg.name!=='dragonbot'||channel(pkg.version)!==current.channel||
    current.channel==='release'&&pkg.version!==latest.version)
    throw Error('更新包的项目、版本或渠道不符。');
  return files;
}

export function planArchive(root,current,files,revision){
  const changes=[],seen=new Set(),existing=new Set(current.names);
  const next=Object.fromEntries([...files].map(([name,data])=>[name,sha256(data)]));
  for(const name of new Set([...existing,...files.keys()])){
    const key=name.toLowerCase();
    if(seen.has(key))invalid();
    seen.add(key);
    const old=inspect(root,name),actual=old===null?undefined:sha256(old);
    if(actual===next[name])continue;
    if(existing.has(name)?current.previous&&current.previous[name]!==actual:old!==null)
      throw Error('本机文件有改动，未覆盖 '+name+'。请先另存并还原该文件。');
    changes.push({name,actual,data:files.get(name)});
  }
  changes.push({name:marker,data:receipt(revision,next),actual:current.markerHash});
  return {changes,backup:!current.previous};
}

export function workspace(root){
  root=resolve(root);
  if(!stat(root)?.isDirectory())invalid();
  const stage=mkdtempSync(join(root,'.dragonbot-update-'));
  let keep=false;
  return {stage,retain(){keep=true;},close(){
    if(!keep&&dirname(stage)===root&&stat(stage)?.isDirectory())
      rmSync(stage,{recursive:true,force:true,maxRetries:3});
  }};
}

// Replace only named source files and prepared build directories. Until the
// last step, every successful rename has a reverse entry on the same volume.
export function applyArchive(root,plan,work,{move=renameSync,deps=[],finish}={}){
  const saved=join(work.stage,'previous'),pending=join(work.stage,'incoming');
  const operations=plan.changes.map(({name,actual,data})=>{
    const incoming=data===undefined?null:contained(pending,name);
    if(incoming){
      mkdirSync(dirname(incoming),{recursive:true});
      writeFileSync(incoming,data,{flag:'wx'});
    }
    return {name,incoming,actual,backup:contained(saved,name)};
  });
  const undo=[];
  try{
    for(const {name,incoming,actual,backup,dir} of [...operations,...deps]){
      const path=contained(root,name),old=inspect(root,name,dir);
      if(!dir&&(old===null?undefined:sha256(old))!==actual)throw Error('检查后文件发生变化，请重试。');
      if(old!==null){
        mkdirSync(dirname(backup),{recursive:true});
        move(path,backup);undo.push(()=>renameSync(backup,path));
      }
      if(incoming){
        mkdirSync(dirname(path),{recursive:true});
        move(incoming,path);undo.push(()=>renameSync(path,incoming));
      }
    }
    // A Git fast-forward is always the last operation. Never reset a branch.
    finish?.();
    if(plan.backup&&stat(saved)){
      const target='local/update-backups/'+Date.now();
      if(inspect(root,target,true))throw Error('备份已存在。');
      mkdirSync(dirname(join(root,target)),{recursive:true});
      move(saved,join(root,target));
    }
  }catch(error){
    let failed=false;
    for(const revert of undo.reverse())try{revert();}catch{failed=true;}
    if(failed){
      work.retain();
      throw Error('部分文件被占用，已保留恢复文件，请检查 '+work.stage);
    }
    throw Error('更新中止，已恢复原文件。'+(error.code||error.message));
  }
}
