import {windows} from '../windows/protection.mjs';
import {createCipheriv,createDecipheriv,randomBytes} from 'node:crypto';
import {closeSync,constants,fstatSync,lstatSync,openSync,readFileSync,readdirSync,realpathSync,writeFileSync} from 'node:fs';
import {dirname,isAbsolute,relative,resolve,sep} from 'node:path';

// These are host-only capabilities. No credentials or per-user filenames are
// arguments to PowerShell, and neither diagnostics nor input are logged.
const locked=()=>Object.assign(Error('Protected storage unavailable'),{code:'locked'});

const magic=Buffer.from('DragonBot:1\0');
function outside(path,root){
  const rel=relative(root,path);
  return rel==='..'||rel.startsWith('..'+sep)||isAbsolute(rel);
}

// No plaintext fallback, auto-generated key beside the data, or attempt to
// interpret a Windows DPAPI record as a portable key. The host provisions a
// 32-byte binary file, readable only by the account running the service.
function fileKey(root,file){
  if(!file||!isAbsolute(file)||!outside(file,resolve(root)))throw locked();
  const path=realpathSync(file);
  if(!outside(path,resolve(root)))throw locked();
  try{if(!outside(path,realpathSync(root)))throw locked();}
  catch(e){if(e.code!=='ENOENT')throw e;}
  const fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const stat=fstatSync(fd);
    if(!stat.isFile()||stat.size!==32||stat.uid!==process.getuid()||stat.nlink!==1||
       ![0o400,0o600].includes(stat.mode&0o777))throw locked();
    const bytes=readFileSync(fd);
    if(bytes.length!==32)throw locked();
    return bytes;
  }finally{closeSync(fd);}
}

// Explicit first use only. Never create, rotate or print a key on startup.
// Resolve both parents before writing: a link into the vault is not a backup.
export function initializeMasterKey({root,env=process.env}){
  if(process.platform==='win32')throw Object.assign(Error('DPAPI'),{code:'windowsKey'});
  const file=env.DRAGONBOT_MASTER_KEY_FILE;
  if(!root||!isAbsolute(root)||!file||!isAbsolute(file))throw locked();
  if(root!==resolve(root)||file!==resolve(file)||!outside(file,root)||!outside(root,file))throw locked();
  if(lstatSync(file,{throwIfNoEntry:false}))throw Object.assign(Error('Already exists'),{code:'keyExists'});
  const dir=dirname(file),owner=lstatSync(dir);
  if(!owner.isDirectory()||owner.uid!==process.getuid()||(owner.mode&0o022)||
     realpathSync.native(dir)!==dir)throw locked();
  const existing=lstatSync(root,{throwIfNoEntry:false});
  if(existing){
    if(!existing.isDirectory()||realpathSync.native(root)!==root||existing.uid!==process.getuid()||
       (existing.mode&0o022)||readdirSync(root).length)throw locked();
  }else if(realpathSync.native(dirname(root))!==dirname(root))throw locked();
  const bytes=randomBytes(32);
  try{
    writeFileSync(file,bytes,{flag:'wx',mode:0o600,flush:true});
    fileKey(root,file).fill(0);
  }finally{bytes.fill(0);}
}

function portable(key){
  function seal(bytes){
    const nonce=randomBytes(12);
    const cipher=createCipheriv('aes-256-gcm',key,nonce);
    cipher.setAAD(magic);
    const ciphertext=Buffer.concat([cipher.update(bytes),cipher.final()]);
    return Buffer.concat([magic,nonce,cipher.getAuthTag(),ciphertext]);
  }
  function open(bytes){
    const n=magic.length;
    if(bytes.length<n+28||!bytes.subarray(0,n).equals(magic))throw locked();
    const decipher=createDecipheriv('aes-256-gcm',key,bytes.subarray(n,n+12));
    decipher.setAAD(magic);
    decipher.setAuthTag(bytes.subarray(n+12,n+28));
    return Buffer.concat([decipher.update(bytes.subarray(n+28)),decipher.final()]);
  }
  return {sealMany:items=>items.map(seal),openMany:items=>items.map(open)};
}

export function createProtection({root,env=process.env}){
  let service;
  try{
    if(!isAbsolute(root))throw locked();
    service=process.platform==='win32'?windows(locked):portable(fileKey(root,env.DRAGONBOT_MASTER_KEY_FILE));
  }catch{throw locked();}
  function run(method,items){
    try{
      if(!Array.isArray(items)||!items.every(Buffer.isBuffer))throw locked();
      return service[method](items);
    }catch{throw locked();}
  }
  return Object.freeze({
    seal:bytes=>run('sealMany',[bytes])[0],
    open:bytes=>run('openMany',[bytes])[0],
    sealMany:items=>run('sealMany',items),
    openMany:items=>run('openMany',items)
  });
}
