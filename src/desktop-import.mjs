// File import is an explicit local desktop command. QQ, HTTP and models
// never receive a path or a file-reading tool. Read again at confirmation.
import {closeSync,fstatSync,lstatSync,mkdirSync,openSync,readSync,realpathSync,rmdirSync,unlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {extname,isAbsolute,join,resolve} from 'node:path';
import {createCipheriv,createDecipheriv,createHash,randomBytes} from 'node:crypto';
import {managedRoot} from './paths.mjs';

export function checkImport(ok,code='file'){
  if(!ok)throw new ImportIssue(code);
}
class ImportIssue extends Error {}
export function importFailure(err){
  return {result:err instanceof ImportIssue?err.message:'file'};
}
export const fingerprint=(...parts)=>{
  const hash=createHash('sha256');
  for(const part of parts){
    const bytes=Buffer.isBuffer(part)?part:Buffer.from(JSON.stringify(part));
    hash.update(String(bytes.length)+':').update(bytes);
  }
  return hash.digest('hex');
};

// Browser uploads never supply paths. The parent owns the temporary folder;
// an interrupted import leaves only ciphertext. Its one-use key travels on
// the private worker pipe and is never a field of the browser response.
const uploadDir=id=>join(realpathSync.native(tmpdir()),'dragonbot-upload-'+id);
const uploadScope=(root,{id,extension})=>Buffer.from(JSON.stringify(['DragonBot/upload/1',resolve(root),id,extension]));
export async function withManagedUpload(root,bytes,extension,consume){
  checkImport(isAbsolute(root)&&Buffer.isBuffer(bytes)&&bytes.length&&['.json','.txt','.md','.wav'].includes(extension));
  const id=randomBytes(16).toString('hex'),dir=uploadDir(id),path=join(dir,'content.bin');
  const key=randomBytes(32),iv=randomBytes(12);
  mkdirSync(dir,{mode:0o700});
  try{
    const cipher=createCipheriv('aes-256-gcm',key,iv);
    cipher.setAAD(uploadScope(root,{id,extension}));
    const content=cipher.update(bytes);
    cipher.final();
    writeFileSync(path,content,{flag:'wx',mode:0o600});
    return await consume({id,extension,key:key.toString('hex'),iv:iv.toString('hex'),tag:cipher.getAuthTag().toString('hex')});
  }finally{
    key.fill(0);
    try{if(realpathSync.native(dir)===dir){unlinkSync(path);rmdirSync(dir);}}catch{}
  }
}
function readUpload(file,formats,limit){
  checkImport(managedRoot&&file&&formats.includes(file.extension)&&
    Object.keys(file).every(k=>['id','extension','key','iv','tag'].includes(k)));
  for(const [name,size] of [['id',32],['key',64],['iv',24],['tag',32]])
    checkImport(typeof file[name]==='string'&&file[name].length===size&&/^[a-f0-9]+$/.test(file[name]));
  const dir=uploadDir(file.id),path=join(dir,'content.bin');
  checkImport(lstatSync(dir).isDirectory()&&realpathSync.native(dir)===dir&&lstatSync(path).nlink===1);
  const content=readSelected(path,['.bin'],limit);
  const key=Buffer.from(file.key,'hex');
  try{
    const decipher=createDecipheriv('aes-256-gcm',key,Buffer.from(file.iv,'hex'));
    decipher.setAAD(uploadScope(managedRoot,file));
    decipher.setAuthTag(Buffer.from(file.tag,'hex'));
    const bytes=decipher.update(content);
    decipher.final();
    return bytes;
  }finally{key.fill(0);}
}
export function readSelected(file,formats,limit){
  if(typeof file!=='string')return readUpload(file,formats,limit);
  checkImport(typeof file==='string'&&isAbsolute(file)&&!/^[/\\]{2}/.test(file)&&
    (process.platform!=='win32'||/^[a-z]:[\\/][^:]+$/i.test(file))&&formats.includes(extname(file).toLowerCase()));
  checkImport(lstatSync(file).isFile());
  const fd=openSync(file,'r');
  try{
    const st=fstatSync(fd);
    checkImport(st.isFile()&&st.size>0);
    checkImport(st.size<=limit,'tooLarge');
    const bytes=Buffer.alloc(st.size);
    for(let offset=0;offset<st.size;){
      const size=readSync(fd,bytes,offset,st.size-offset,null);
      checkImport(size>0,'conflict');
      offset+=size;
    }
    checkImport(fstatSync(fd).size===st.size,'conflict');
    return bytes;
  }finally{closeSync(fd);}
}
