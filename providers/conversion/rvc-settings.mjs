import {createHash} from 'node:crypto';
import {lstatSync,readdirSync,realpathSync} from 'node:fs';
import {isAbsolute,join,relative,resolve} from 'node:path';
import {validRvcFile,voicePaths} from '../tts/voice-paths.mjs';

const integer=(n,lo,hi)=>Number.isInteger(n)&&n>=lo&&n<=hi;
const object=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
const lookup=(items,id)=>Array.isArray(items)&&typeof id==='string'&&items.find(item=>item?.id===id);
const lower=value=>typeof value==='string'?value.toLowerCase():'';

// IDs bind user preferences to names, not to absolute paths. Cataloging only
// examines directory entries and metadata. No model or index is deserialized.
function scan(home,folder,extension,prefix,preferred){
  const entries=[];
  try{
    const dir=join(home,'assets',folder);
    for(const path of [home,join(home,'assets'),dir]){
      const stat=lstatSync(path);
      if(!stat.isDirectory()||stat.isSymbolicLink()||relative(path,realpathSync(path)))return [];
    }
    const files=readdirSync(dir).filter(file=>lower(file).endsWith(extension)).sort();
    // A case-sensitive folder can contain two names with the same selector.
    // Avoid picking one arbitrarily when the user's preference is restored.
    const counts=new Map();
    for(const file of files)counts.set(lower(file),(counts.get(lower(file))||0)+1);
    // Show the configured default first.
    const first=files.findIndex(file=>lower(file)===preferred);
    if(first>0)files.unshift(...files.splice(first,1));
    for(const file of files){
      const name=file.slice(0,-extension.length);
      if(counts.get(lower(file))!==1||!validRvcFile(file,extension))continue;
      try{
        const path=join(dir,file),stat=lstatSync(path);
        if(!stat.isFile()||stat.size===0||stat.isSymbolicLink()||stat.nlink!==1||relative(path,realpathSync(path)))continue;
      }catch{continue;} // The file may have disappeared since readdir.
      const id=prefix+createHash('sha256').update(lower(name)).digest('hex').slice(0,16);
      entries.push({id,name,file});
    }
  }catch{} // Optional component or inaccessible directory.
  return entries;
}

export function rvcCatalog(paths=voicePaths){
  const root=paths?.rvcHome;
  if(typeof root!=='string'||!isAbsolute(root)||/^[\\/]{2}|(?:^|[\\/])\.\.(?:[\\/]|$)/.test(root))
    return {models:[],indices:[],defaultId:''};
  const home=resolve(root),weights=lower(paths.rvcWeights),index=lower(paths.rvcIndex);
  const models=scan(home,'weights','.pth','m',weights);
  const selected=models.find(model=>lower(model.file)===weights);
  const indices=scan(home,'indices','.index','i',index||weights.replace(/\.pth$/,'.index'));
  const byFile=new Map(indices.map(i=>[lower(i.file),i.id]));
  // A training export may use an added_IVF..._<name>_v2.index filename.
  // An exact match wins. Never guess among multiple exports of one model.
  const exported=new Map();
  for(const item of indices){
    const name=/^added_ivf\d+_flat_nprobe_\d+_(.+)_v[12]$/i.exec(item.name)?.[1];
    if(name)exported.set(lower(name),exported.has(lower(name))?'none':item.id);
  }
  for(const model of models){
    const name=lower(model.name);
    model.index=(model===selected&&index?byFile.get(index):byFile.get(name+'.index')??exported.get(name))??'none';
    model.rate=model===selected&&model.index!=='none'&&integer(paths.rvcIndexRate,0,100)?paths.rvcIndexRate:0;
  }
  return {models,indices,defaultId:selected?.id??''};
}

export function rvcMenu(catalog){
  const items=list=>Array.isArray(list)?list.map(({id,name})=>({id,name})):[];
  return {models:items(catalog?.models),indices:items(catalog?.indices)};
}

export function rvcOptions(data,catalog){
  // A missing explicit choice must never silently use a different model or
  // enable an unrelated index at the previous selection's strength.
  const id=object(data)&&Object.hasOwn(data,'rvcModel')?data.rvcModel:catalog?.defaultId;
  const model=lookup(catalog?.models,id);
  if(!model)return {rvcModel:'',rvcIndex:'none',rvcIndexRate:0,rvcPitch:0};
  const saved=data?.rvcProfiles?.[id];
  const profile=saved===undefined?model:saved;
  const index=lookup(catalog.indices,profile?.index);
  return {rvcModel:id,rvcIndex:index?.id??'none',
    rvcIndexRate:index&&integer(profile.rate,0,100)?profile.rate:0,
    rvcPitch:integer(saved?.pitch,-24,24)?saved.pitch:0};
}

export function setRvcOption(next,catalog,name,value){
  if(!object(next))return false;
  if(name==='rvcModel'){
    if(!lookup(catalog?.models,value))return false;
    next.rvcModel=value;
    return true;
  }
  const prefs=rvcOptions(next,catalog),id=prefs.rvcModel;
  if(!id)return false;
  const profiles=object(next.rvcProfiles)?next.rvcProfiles:{};
  const prior=object(profiles[id])?profiles[id]:{};
  const profile={...prior,index:prefs.rvcIndex,rate:prefs.rvcIndexRate,pitch:prefs.rvcPitch};
  if(name==='rvcIndex'&&(value==='none'||lookup(catalog.indices,value))){
    profile.index=value;
    if(value==='none')profile.rate=0;
  }else if(name==='rvcIndexRate'&&integer(value,0,100)&&(profile.index!=='none'||value===0)){
    profile.rate=value;
  }else if(name==='rvcPitch'&&integer(value,-24,24)){
    profile.pitch=value;
  }else return false;
  // The caller uses a shallow copy of the vault and may abandon a failed save.
  next.rvcProfiles={...profiles,[id]:profile};
  return true;
}

export function rvcSelection(data,catalog){
  const prefs=rvcOptions(data,catalog);
  const model=lookup(catalog?.models,prefs.rvcModel);
  if(!model?.file)return null;
  const index=lookup(catalog.indices,prefs.rvcIndex);
  return {weights:model.file,index:index?.file??'',rate:prefs.rvcIndexRate,pitch:prefs.rvcPitch};
}
