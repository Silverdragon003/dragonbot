import {lstatSync,mkdirSync,readFileSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {dataRoot,managedRoot,portableRoot} from '../../platform/paths.mjs';
import {normalizeProxy} from './proxy.mjs';

// Shared by the desktop helper and every companion, including portable installs.
// Store only a user-entered endpoint, never system or environment credentials.
const settingsRoot=()=>managedRoot??(portableRoot||process.env.LOCALAPPDATA?dataRoot():null);
const fileName='subscription-proxy.json';

export function readProxy(root=settingsRoot()){
  if(!root)return normalizeProxy();
  const file=join(root,fileName);
  const meta=lstatSync(file,{throwIfNoEntry:false});
  if(!meta)return normalizeProxy();
  if(!meta.isFile()||meta.size>4096)throw Error('proxy settings');
  return normalizeProxy(JSON.parse(readFileSync(file,'utf8')));
}

export function saveProxy(value,root=settingsRoot()){
  if(!root)throw Error('proxy settings');
  const proxy=normalizeProxy(value);
  mkdirSync(root,{recursive:true});
  const target=join(root,fileName);
  const temp=target+'.'+randomUUID()+'.tmp';
  try{
    writeFileSync(temp,JSON.stringify(proxy)+'\n',{flag:'wx',mode:0o600});
    renameSync(temp,target);
  }catch(error){
    try{unlinkSync(temp);}catch{}
    throw error;
  }
}
