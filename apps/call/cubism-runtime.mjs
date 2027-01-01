import {createHash} from 'node:crypto';
import {readFileSync,lstatSync} from 'node:fs';
import {join} from 'node:path';
export const cubismVersion='cubism-web-5r6';
export const coreHash='425e88dbf502ae3a91c00ea8543c953effe82549490cee34af769bb0389f7d6b';
export const frameworkHash='975127fb61173d59300e9264e6b57a09ea08b701635767a3083170a5c7a7901b';

export function cubismRuntime(root){
  try{
    const base=join(root,'avatar'),dir=join(base,cubismVersion);
    if(!lstatSync(base).isDirectory()||!lstatSync(dir).isDirectory())return null;
    const load=(file,hash)=>{
      const path=join(dir,file),stat=lstatSync(path);
      if(!stat.isFile()||stat.size>2*1024*1024)throw Error('runtime');
      const data=readFileSync(path);
      if(createHash('sha256').update(data).digest('hex')!==hash)throw Error('runtime');
      return data;
    };
    return {core:load('core.js',coreHash),framework:load('framework.js',frameworkHash)};
  }catch{return null;}
}
