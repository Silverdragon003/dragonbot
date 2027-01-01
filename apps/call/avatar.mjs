import {randomBytes} from 'node:crypto';
import {lstatSync,readFileSync,existsSync,mkdirSync,writeFileSync,renameSync,unlinkSync} from 'node:fs';
import {join} from 'node:path';
import {localRoot} from '../../platform/paths.mjs';
import {profile,savedProfile} from '../../sdk/avatar-options.js';
import {cubismRuntime} from './cubism-runtime.mjs';
import {digest,maxBundle,title} from './avatar-package.mjs';

// Executable code shares the call's origin. Never serve a user-selected script
// or a generic local directory. Only this audited, reproducible build can run.
export const localVersion='silver-v1';
export const runtimeDigest='ad4ab030592355c5cd2471933d01c952584d7e83770a2c049893fc9da93271a8';
export const modelDigest='40cad63de08e57ebabe9af2d0b1eb75437ebb03cb2433bfd8e444d92fcb4a4cb';
export const whaleVersion='whale-v1';
export const whaleDigest='f0e2724a568fb25cd929688c1629be20c2a17c47929a0de8fc900a2d7dac7d5a';
const builtIns=new Map([
  ['silver',{version:localVersion,label:'银白龙姬',size:17854899,hash:modelDigest}],
  ['whale',{version:whaleVersion,label:'蓝鲸女仆',size:15536912,hash:whaleDigest,defaults:{
    expressions:{happy:{kind:'expression',index:0}},
    gestures:{tail_wag:{kind:'param',id:'ParamTailSway',value:1,pattern:'swing'}},
    rules:{gestures:{tail_wag:{side:'both',when:'她尝到喜欢的美食，或听到好消息特别开心，忍不住摇摇尾巴。'}}}
  }}]
]);

function checked(path,size,hash){
  const info=lstatSync(path);
  if(!info.isFile()||info.size!==size)throw Error('avatar size');
  const bytes=readFileSync(path);
  if(digest(bytes)!==hash)throw Error('avatar version');
  return bytes;
}

function installed(root,id){
  try{
    const {version,size,hash}=builtIns.get(id);
    const base=join(root,'avatar'),dir=join(base,version);
    if(!lstatSync(base).isDirectory()||!lstatSync(dir).isDirectory())return null;
    const code=checked(join(dir,'runtime.js'),166424,runtimeDigest);
    const model=checked(join(dir,'model.bin'),size,hash);
    return {code,model};
  }catch{return null;}
}

const customId=s=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s);
const libraryName='characters.json';
const libraryLimit=16*1024*1024;
const dataDir=root=>join(root,'avatar','characters');
const checkedDir=path=>{if(!lstatSync(path).isDirectory())throw Error('形象目录不可用');};
function preset(id,settings){
  const {label}=builtIns.get(id);
  return {id,label,kind:'langcore',settings:settings==null?avatarDefaults(id):profile(settings)};
}
export function avatarDefaults(id){
  return profile(builtIns.get(id)?.defaults);
}
function hasDecisions(root,version=localVersion){
  try{
    const dir=join(root,'avatar',version);
    checkedDir(join(root,'avatar'));checkedDir(dir);
    const flag=join(dir,'decisions.enabled'),info=lstatSync(flag);
    return info.isFile()&&info.size<=8&&readFileSync(flag,'utf8').trim()==='on';
  }catch{return false;}
}
export function avatarRuntimes(root=localRoot){
  const js='text/javascript; charset=utf-8',available=new Map();
  for(const {version} of builtIns.values())try{
    const dir=join(root,'avatar',version);
    checkedDir(join(root,'avatar'));checkedDir(dir);
    available.set('/dragon-runtime.js',{bytes:checked(join(dir,'runtime.js'),166424,runtimeDigest),type:js});
    break;
  }catch{}
  const sdk=cubismRuntime(root);
  if(sdk){
    available.set('/cubism-core.js',{bytes:sdk.core,type:js});
    available.set('/cubism-framework.js',{bytes:sdk.framework,type:js});
  }
  return available;
}
function bounded(file,limit){
  const info=lstatSync(file);
  if(!info.isFile()||info.size>limit||info.size===0)throw Error('文件无效');
  return readFileSync(file);
}
function catalog(root){
  const file=join(dataDir(root),libraryName);
  // Only the companion that selected the whale should change on installation.
  if(!existsSync(file))return {revision:0,active:'silver',models:[]};
  checkedDir(join(root,'avatar'));checkedDir(dataDir(root));
  const raw=JSON.parse(bounded(file,libraryLimit));
  if(!Number.isSafeInteger(raw.revision)||!Array.isArray(raw.models)||raw.models.length>64+builtIns.size||
    raw.models.filter(m=>!builtIns.has(m?.id)).length>64)throw Error('形象清单损坏');
  const models=raw.models.map(m=>{
    if(builtIns.has(m.id))return preset(m.id,m.settings);
    if(!customId(m.id)||!['langcore','cubism'].includes(m.kind))throw Error('无效形象');
    return {id:m.id,label:title(m.label),kind:m.kind,settings:profile(m.settings)};
  });
  return {revision:raw.revision,active:builtIns.has(raw.active)||customId(raw.active)?raw.active:'silver',models};
}
export function avatarLibrary(root=localRoot){
  const list=catalog(root);
  for(const [id,{defaults}] of builtIns){
    if(!installed(root,id)){
      list.models=list.models.filter(m=>m.id!==id);
      continue;
    }
    let item=list.models.find(m=>m.id===id);
    if(!item){item=preset(id);list.models.unshift(item);}
    if(defaults)item.defaults=avatarDefaults(id);
  }
  return list;
}
export function readCharacter(root,id){
  if(builtIns.has(id))return installed(root,id)?.model;
  if(!customId(id))throw Error('无效形象');
  checkedDir(join(root,'avatar'));checkedDir(dataDir(root));
  const bytes=bounded(join(dataDir(root),id+'.bin'),maxBundle);
  if(digest(bytes)!==id)throw Error('形象文件已变化，请重新导入');
  return bytes;
}
function atomic(file,data){
  const tmp=file+'.'+randomBytes(8).toString('hex')+'.tmp';
  writeFileSync(tmp,data,{flag:'wx',mode:0o600,flush:true});
  try{renameSync(tmp,file);}catch(e){try{unlinkSync(tmp);}catch{}throw e;}
}
// A pending import is held only by the loopback editor. Commit the verified
// bytes before changing the active id so interrupted saves keep the old model.
export function saveCharacter(root,{id,label,settings,revision,activate},pending){
  const list=catalog(root);
  if(list.revision!==revision)throw Error('形象设置已在别处更新，请重新打开');
  const at=list.models.findIndex(m=>m.id===id);
  const incoming=pending&&id===pending.id&&customId(id)&&digest(pending.bytes)===id;
  const existing=list.models[at]??(builtIns.has(id)?preset(id):undefined);
  if(!existing&&!incoming)throw Error('请重新选择模型');
  const kind=incoming?pending.kind:existing.kind;
  if(!avatarRuntimes(root).has(kind==='cubism'?'/cubism-core.js':'/dragon-runtime.js'))throw Error('请先安装对应的渲染组件');
  if(!incoming&&!readCharacter(root,id))throw Error('形象文件不存在');
  const entry={id,kind,label:builtIns.get(id)?.label??title(label,existing?.label??pending?.label),settings:savedProfile(settings??existing?.settings)};
  if(at<0){
    if(incoming&&list.models.filter(m=>customId(m.id)).length>=64)throw Error('最多保存 64 个自选形象');
    list.models.push(entry);
  }else list.models[at]=entry;
  if(activate===true)list.active=id;
  list.revision++;
  const contents=JSON.stringify(list);
  if(Buffer.byteLength(contents)>libraryLimit)throw Error('形象配置过大，请精简触发条件');
  const base=join(root,'avatar'),dir=dataDir(root);
  checkedDir(base);
  if(!existsSync(dir))mkdirSync(dir);
  checkedDir(dir);
  if(incoming)atomic(join(dir,id+'.bin'),pending.bytes);
  atomic(join(dir,libraryName),contents);
  return avatarLibrary(root);
}

export function loadAvatar(root=localRoot,selection=''){
  if(selection==='off')return null;
  let list;
  try{
    list=catalog(root);
    const picked=list.models.find(m=>m.id===(selection||list.active));
    if(picked&&customId(picked.id)){
      const model=readCharacter(root,picked.id),decisions=hasDecisions(root);
      const scripts=avatarRuntimes(root);
      if(picked.kind==='cubism'&&scripts.has('/cubism-core.js'))
        return {model,decisions,custom:true,kind:'cubism',settings:picked.settings,
          core:scripts.get('/cubism-core.js').bytes,framework:scripts.get('/cubism-framework.js').bytes};
      if(picked.kind==='langcore'&&scripts.has('/dragon-runtime.js'))
        return {model,decisions,custom:true,kind:'langcore',settings:picked.settings,code:scripts.get('/dragon-runtime.js').bytes};
    }
  }catch{} // A broken optional component must not prevent dialling.
  const id=selection||(builtIns.has(list?.active)?list.active:'silver');
  if(!builtIns.has(id))return null;
  const builtIn=installed(root,id);
  if(!builtIn)return null;
  const settings=list?.models.find(m=>m.id===id)?.settings??avatarDefaults(id);
  return {...builtIn,id,kind:'langcore',custom:id!=='silver',decisions:hasDecisions(root,builtIns.get(id).version),settings};
}
