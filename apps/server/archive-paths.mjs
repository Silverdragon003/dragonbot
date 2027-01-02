import {lstatSync,realpathSync} from 'node:fs';
import {dirname,isAbsolute,join,relative,resolve,sep} from 'node:path';

const kinds=new Set(['standard','portable','separate']);
export const optional=file=>lstatSync(file,{throwIfNoEntry:false});
export function check(ok,code='migration-integrity'){
  if(!ok)throw Object.assign(Error(code),{code});
}
export function folder(path,required=false){
  check(typeof path==='string'&&isAbsolute(path),'migration-path');
  path=resolve(path);
  let base=path;
  if(!required)while(!optional(base)&&base!==dirname(base))base=dirname(base);
  check(optional(base)?.isDirectory(),'migration-path');
  return resolve(realpathSync.native(base),relative(base,path));
}
export function outside(dir,file){
  const rel=relative(dir,file);
  return isAbsolute(rel)||rel==='..'||rel.startsWith('..'+sep);
}
export function locations({root,kind,localRoot,backupDir,protection}){
  check(kinds.has(kind),'migration-kind');
  check(protection?.seal&&protection.open,'locked');
  root=folder(root,true);
  backupDir=folder(backupDir);
  localRoot=localRoot==null?null:folder(localRoot);
  for(const source of [root,...(localRoot?[join(localRoot,'prompts')]:[])])
    check(outside(source,backupDir)&&outside(backupDir,source),'migration-path');
  return {root,kind,localRoot,backupDir,protection};
}
