import {createHash,randomBytes} from 'node:crypto';
import {lstatSync,mkdirSync,readFileSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import {profileDir,primary} from '../../providers/profile.mjs';

const fail=code=>{throw Object.assign(Error('Profile '+code),{code});};
const record=v=>v!==null&&typeof v==='object'&&[Object.prototype,null].includes(Object.getPrototypeOf(v));
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
function stat(path){
  try{return lstatSync(path);}
  catch(e){if(e.code!=='ENOENT')fail('locked');}
}
function directory(path,create=false){
  let info=stat(path);
  if(!info&&create){
    mkdirSync(path,{recursive:true,mode:0o700});
    info=stat(path);
  }
  if(info&&!info.isDirectory())fail('locked');
  return !!info;
}
function read(path){
  const info=stat(path);
  if(!info)return;
  if(!info.isFile()||info.nlink!==1)fail('locked');
  return readFileSync(path);
}

// Cache decrypted JSON only while its encrypted bytes still match. A fresh
// snapshot before every mutation catches stale forms and external replacements.
function files(protection){
  const cache=new Map();
  function json(paths){
    const pending=[];
    for(const path of paths){
      const bytes=read(path);
      if(!bytes){cache.delete(path);continue;}
      if(!cache.get(path)?.bytes.equals(bytes))pending.push({path,bytes});
    }
    if(pending.length){
      const blobs=pending.map(item=>item.bytes);
      const decoded=protection.openMany?protection.openMany(blobs):blobs.map(b=>protection.open(b));
      try{
        decoded.forEach((bytes,i)=>{
          const data=JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(bytes));
          if(!record(data))fail('locked');
          cache.set(pending[i].path,{bytes:blobs[i],data});
        });
      }finally{for(const b of decoded)b.fill(0);}
    }
    return paths.map(file=>cache.get(file)?.data);
  }
  function unchanged(file){
    const previous=cache.get(file)?.bytes,current=read(file);
    if(previous?!previous.equals(current):current)fail('conflict');
  }
  function replace(file,bytes,data){
    const tmp=file+'.'+randomBytes(12).toString('hex')+'.tmp';
    try{
      writeFileSync(tmp,bytes,{mode:0o600,flag:'wx',flush:true});
      unchanged(file);
      renameSync(tmp,file);
      if(data)cache.set(file,{bytes,data});
    }finally{
      try{unlinkSync(tmp);}catch{}
    }
  }
  function write(file,data){
    if(Buffer.isBuffer(data))return replace(file,protection.seal(data));
    const raw=Buffer.from(JSON.stringify(data));
    try{replace(file,protection.seal(raw),data);}
    finally{raw.fill(0);}
  }
  function batch(rows){
    const failed=[];
    if(!rows.length)return failed;
    const raw=rows.map(({data})=>Buffer.from(JSON.stringify(data)));
    try{
      const sealed=protection.sealMany?protection.sealMany(raw):raw.map(b=>protection.seal(b));
      rows.forEach(({file,data,id},i)=>{
        try{replace(file,sealed[i],data);}catch{failed.push(id);}
      });
    }catch{return rows.map(({id})=>id);}
    finally{for(const b of raw)b.fill(0);}
    return failed;
  }
  function remove(file){
    unchanged(file);unlinkSync(file);cache.delete(file);
  }
  return {json,write,remove,batch,forget:file=>cache.delete(file)};
}

// A path can later refer to a different directory. Bind the host's protected
// journal to a separate protected record in the adopted archive. Remember the
// IDs and which homes have been provisioned, never mutable keys or vaults.
export const identityFile='.dragonbot-profiles.dpapi';
function identityRecord(root,owner,book,ids,previous,trash=[]){
  // Recycled profiles still own their original vaults. The only exception to
  // the missing-ID check is a confirmed, durably recorded permanent deletion.
  const purging=new Set(trash.filter(item=>item.purging).map(item=>item.id));
  ids=ids.concat(trash.filter(item=>!item.purging).map(item=>item.id));
  const homes=ids.slice(1).filter(id=>directory(profileDir(root,id)));
  if(!ids.length||previous&&((previous.book&&!book)||previous.ids.some(id=>!ids.includes(id)&&!purging.has(id))||
      previous.homes.some(id=>!homes.includes(id)&&!purging.has(id))))fail('migration-profile');
  return {version:1,owner,book,ids:[...ids],homes};
}
function validIdentity(record){
  return record?.version===1&&typeof record.owner==='string'&&!!record.owner&&
    typeof record.book==='boolean'&&Array.isArray(record.ids)&&record.ids[0]===primary&&
    Array.isArray(record.homes)&&record.homes.every(id=>record.ids.includes(id)&&id!==primary)&&
    record.ids.slice(1).every(id=>typeof id==='string'&&/^[a-f0-9]{32}$/.test(id));
}
export {fail,record,digest,stat,directory,read,files,identityRecord,validIdentity};
