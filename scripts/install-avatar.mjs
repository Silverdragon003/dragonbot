import {readFileSync,writeFileSync,lstatSync,existsSync,renameSync,mkdirSync,mkdtempSync,rmSync} from 'node:fs';
import {resolve,join,dirname} from 'node:path';
import {execFileSync} from 'node:child_process';
import {setTimeout as wait} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {tmpdir} from 'node:os';
import {runtimeDigest,modelDigest,localVersion,whaleVersion,whaleDigest} from '../apps/call/avatar.mjs';
import {digest,packFiles} from '../apps/call/avatar-package.mjs';
import {ensureDir,matches,save} from './setup/files.mjs';
import {withProgress} from './setup/progress.mjs';
import {depot,downloadOrder,offlineHint,preferWorking,sourceMode} from './setup/sources.mjs';
import {silverSource,silverFiles} from './setup/silver-lock.mjs';
import {whaleSource,studioSource,whaleFiles,studioFiles} from './setup/whale-lock.mjs';

const githubTree=source=>'https://github.com/'+source.replace(/\/([0-9a-f]{40})\b/,'/tree/$1');
const studio=githubTree(studioSource);
const entry=`export { Live2DWebGLRenderer as Renderer } from './src/engine/webglRenderer.ts';
export { Live2DPhysicsEngine as Physics } from './src/engine/physics.ts';
export { parseRigManifest as parse } from './src/characters/parseRig.ts';
export { createDefaultParams as defaults } from './src/types/live2d.ts';`;
const engineFiles=Object.keys(studioFiles).filter(name=>name.endsWith('.ts'));
const flags=["--bundle","--platform=browser","--target=es2021","--format=esm","--charset=utf8","--legal-comments=inline","--minify","--log-level=warning"];
function file(base,name,max=5*1024*1024){
  let path=base;
  for(const segment of name.split('/')){
    path=join(path,segment);
    if(lstatSync(path).isSymbolicLink())throw Error('不能使用链接 '+name);
  }
  const info=lstatSync(path);
  if(!info.isFile()||info.size>max)throw Error('文件有误 '+name);
  return readFileSync(path);
}
function readObject(path,name){
  return JSON.parse(file(path,name).toString('utf8').replace(/^\uFEFF/,''));
}

// One binary POST, with unchanged textures in rig order. Never send arbitrary local files.
export function packModel(path){
  const rig=readObject(path,'rig.json'),pack=readObject(path,'pack.json');
  if(pack.id!=='astra'||rig.schema!==2||!Array.isArray(rig.parts)||rig.parts.length>200)throw Error('请使用指定的 LangCore 银白龙姬角色包');
  const images=[],sizes={};
  for(const {src} of rig.parts){
    if(typeof src!=='string'||!/^parts\/[a-zA-Z0-9_-]+\.png$/.test(src))throw Error('只能引用本地 PNG 贴图');
    if(Object.hasOwn(sizes,src))continue;
    const bytes=file(path,src);
    if(bytes.readUInt32BE(0)!==0x89504e47)throw Error('贴图格式无效');
    sizes[src]=bytes.length;
    images.push(bytes);
  }
  const header=Buffer.from(JSON.stringify({rig,render:pack.render,sizes}));
  const prefix=Buffer.alloc(4);
  prefix.writeUInt32LE(header.length);
  return Buffer.concat([prefix,header,...images]);
}

function runtime(path,exe){
  if(execFileSync(exe,['--version'],{encoding:'utf8',windowsHide:true}).trim()!=='0.28.2')
    throw Error('需要 esbuild 0.28.2');
  const build=mkdtempSync(join(tmpdir(),'astra-engine-'));
  try{
    const sources=new Map();
    for(const name of engineFiles){
      const b=file(path,name);
      const dest=join(build,name);
      mkdirSync(dirname(dest),{recursive:true});
      writeFileSync(dest,b);
      sources.set(name,b);
    }
    writeFileSync(join(build,'entry.js'),entry);
    execFileSync(exe,['entry.js',...flags,'--outfile=runtime.js'],{cwd:build,windowsHide:true});
    return {sources,code:readFileSync(join(build,'runtime.js'))};
  }finally{rmSync(build,{recursive:true,force:true});}
}

function destination(local,version,hash,manifest){
  const dest=join(local,'avatar',version);
  ensureDir(dirname(dest));
  if(existsSync(dest)){
    if(!lstatSync(dest).isDirectory()||digest(file(dest,'runtime.js'))!==runtimeDigest||digest(file(dest,'model.bin',24*1024*1024))!==hash)
      throw Error('目标目录已有不同文件，未覆盖');
    if(manifest){
      if(digest(file(dest,'LICENSE.md'))!==manifest['LICENSE.md'][1]||!file(dest,'NOTICE.md').length||
        !file(dest,'langcore/entry.js').equals(Buffer.from(entry))||
        Object.entries(studioFiles).some(([name,[,sha]])=>digest(file(dest,'langcore/'+name))!==sha))
        throw Error('已有安装的角色许可或渲染器源码异常，未覆盖');
    }
    console.log('现有模型和渲染器校验通过，已保留原有选项。');
    return;
  }
  return dest;
}
function installPack({dest,model,studioDir,compiler,bytes,hash,credit,decisions}){
  if(digest(bytes)!==hash)throw Error('未通过角色版本校验，请参阅可选组件说明');
  const {code,sources}=runtime(studioDir,compiler);
  if(digest(code)!==runtimeDigest)throw Error('未通过渲染器版本校验，请参阅可选组件说明');
  const tmp=mkdtempSync(join(dirname(dest),'.install-'));
  try{
    writeFileSync(join(tmp,'model.bin'),bytes);
    writeFileSync(join(tmp,'runtime.js'),code);
    writeFileSync(join(tmp,'LICENSE.md'),file(model,'LICENSE.md'));
    const src=join(tmp,'langcore');
    mkdirSync(src);
    writeFileSync(join(src,'LICENSE'),file(studioDir,'LICENSE'));
    for(const [name,b] of sources){
      mkdirSync(dirname(join(src,name)),{recursive:true});
      writeFileSync(join(src,name),b);
    }
    writeFileSync(join(src,'entry.js'),entry);
    const notice=[...credit,
      '渲染器 LangCore Live2D Studio　AGPL-3.0-only　'+studio,
      '保留的源文件和构建入口位于 langcore 目录。使用 esbuild 0.28.2 在该目录重建。',
      'esbuild entry.js '+flags.join(' ')+' --outfile=runtime.js'
    ];
    writeFileSync(join(tmp,'NOTICE.md'),notice.join('\n\n')+'\n');
    if(decisions)writeFileSync(join(tmp,'decisions.enabled'),'on\n');
    renameSync(tmp,dest);
  }catch(err){rmSync(tmp,{recursive:true,force:true});throw err;}
}

function installSilverPack({dest,model,studioDir,compiler,decisions}){
  installPack({dest,model,studioDir,compiler,decisions,hash:modelDigest,bytes:packModel(model),credit:[
    'GPT 娘 · 银白龙姬　非官方同人，仅限个人非商业使用。',
    '原案 ZipZipPipe　https://space.bilibili.com/4168597',
    '模型 Sonata1015　'+githubTree(silverSource),
    'Astra 将原始贴图和绑定合并为本地资源，在通话中加入表情和口型控制。原画与绑定未修改。'
  ]});
  console.log('银龙已安装。下次接听前可以选择动态形象。');
}

export function install({model,studioDir,compiler,local,decisions=false}){
  const dest=destination(local,localVersion,modelDigest);
  if(dest)installSilverPack({dest,model,studioDir,compiler,decisions});
}

// Fetch only locked files, not the other characters or Studio's bundled assets.
// Keep verified files in the download cache so an interruption is resumable.
async function fetchBytes(request,url,size,hash){
  if(request===fetch&&sourceMode()==='offline'){
    const path=join(depot,'files',hash);
    if(!await matches(path,hash,size))throw Error('形象 · '+offlineHint);
    return readFileSync(path);
  }
  const choices=request===fetch?await downloadOrder(url):[url];
  for(let attempt=0;attempt<Math.max(3,choices.length);attempt++){
    const source=choices[attempt%choices.length];
    try{
      const response=await request(source,{redirect:'error',signal:AbortSignal.timeout(16000)});
      if(!response.ok)throw Error('HTTP '+response.status);
      const bytes=Buffer.alloc(size);
      let offset=0;
      for await(const chunk of response.body){
        if(offset+chunk.length>size)throw Error('文件过大');
        bytes.set(chunk,offset);offset+=chunk.length;
      }
      if(offset!==size)throw Error('文件不完整');
      if(digest(bytes)!==hash)throw Error('下载校验失败');
      if(request===fetch)preferWorking(url,source);
      return bytes;
    }catch(error){
      if(attempt+1>=Math.max(3,choices.length)||request!==fetch)throw Error('下载 '+url+' 失败，'+error.message);
      await wait(400*(attempt+1));
    }
  }
}
async function fetchFiles(dir,source,manifest,request,verified){
  ensureDir(dir);
  const queue=Object.entries(manifest);
  let failure;
  async function worker(){
    while(queue.length&&!failure){
      const [name,[size,hash]]=queue.shift();
      const path=join(dir,name);
      let folder=dir;
      for(const part of name.split('/').slice(0,-1)){
        folder=join(folder,part);ensureDir(folder);
      }
      if(existsSync(path)){
        if(await matches(path,hash,size)){verified(size);continue;}
        throw Error('缓存校验失败，未覆盖。请移走后重试 '+path);
      }
      const url='https://raw.githubusercontent.com/'+source+'/'+name;
      const bytes=await fetchBytes(request,url,size,hash);
      if(digest(bytes)!==hash)throw Error('下载校验失败 '+name);
      save(path,bytes);
      verified(size);
    }
  }
  await Promise.all(Array.from({length:6},()=>worker().catch(error=>{failure??=error;})));
  if(failure)throw failure;
}
async function downloadPack(local,version,source,manifest,request){
  const downloads=join(local,'downloads'),cache=join(downloads,version);
  ensureDir(downloads);ensureDir(cache);
  const model=join(cache,'model');
  // Reuse the pinned renderer across both models, including interrupted legacy downloads.
  const legacy=join(cache,'engine');
  const studioDir=existsSync(legacy)?legacy:join(downloads,'langcore-'+studioSource.split('/').at(-1));
  // Six parallel workers share one line. Only count a file after verifying
  // it, so retries cannot inflate the total.
  const total=[...Object.values(manifest),...Object.values(studioFiles)].reduce((sum,[size])=>sum+size,0);
  let ready=0;
  const verified=size=>{ready+=size;};
  console.log('  准备形象与渲染组件 · 按已校验的文件统计');
  await withProgress({total},()=>ready,async()=>{
    await fetchFiles(model,source,manifest,request,verified);
    await fetchFiles(studioDir,studioSource,studioFiles,request,verified);
  });
  return {model,studioDir};
}
export async function installSilver({local,compiler,decisions=false,request=fetch}){
  const dest=destination(local,localVersion,modelDigest,silverFiles);
  if(!dest)return;
  console.log('正在获取并校验银白龙姬与 LangCore 组件，约 19 MB。');
  const {model,studioDir}=await downloadPack(local,localVersion,silverSource,silverFiles,request);
  installSilverPack({dest,model,studioDir,compiler,decisions});
}
export async function installWhale({local,compiler,decisions=false,request=fetch}){
  const dest=destination(local,whaleVersion,whaleDigest,whaleFiles);
  if(!dest)return;
  console.log('正在获取并校验蓝鲸女仆与 LangCore 组件，约 16 MB。');
  const {model,studioDir}=await downloadPack(local,whaleVersion,whaleSource,whaleFiles,request);
  const entries=new Map(Object.keys(whaleFiles).filter(name=>name!=='LICENSE.md').map(name=>[name,file(model,name)]));
  const {bytes}=packFiles('pack.json',entries);
  installPack({dest,model,studioDir,compiler,decisions,hash:whaleDigest,bytes,credit:[
    'DeepSeek 娘 · 蓝鲸女仆　非官方同人，产品和商标属于各自权利人。',
    '原角色「溟月」设计 [上善无形](https://space.bilibili.com/4456176)　女仆造型二次设计 [ZipZipPipe](https://space.bilibili.com/4168597)',
    '模型制作与发布 [Sonata1015]('+githubTree(whaleSource)+')　详见随附的 [角色许可与来源](LICENSE.md)。',
    '美术及其改编按 [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/) 分享。限非商业使用，须保留署名、来源、许可和改动说明，衍生美术以相同许可共享。',
    'DragonBot 合并了本地贴图和绑定，转换表情数据以支持会心和闭眼，并加入通话口型与摆尾控制。原画未修改。'
  ]});
  console.log('蓝鲸女仆已安装，可在形象设置中预览。');
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  const args=process.argv.slice(2),whale=args[0]==='--whale',silver=args[0]==='--silver';
  const [compiler,local,choice,...rest]=args.slice(whale||silver?1:2);
  if(!local||rest.length||(choice!==undefined&&choice!=='--decisions'))throw Error('请指定 --silver、--whale 或角色与 Studio 目录，再指定 esbuild 程序、Astra 的 local 目录。可选 --decisions');
  const options={compiler:resolve(compiler),local:resolve(local),decisions:choice==='--decisions'};
  if(whale)await installWhale(options);
  else if(silver)await installSilver(options);
  else install({...options,model:resolve(args[0]),studioDir:resolve(args[1])});
}
