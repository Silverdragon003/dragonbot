import {createCipheriv,createDecipheriv,createHash,randomBytes,randomUUID} from 'node:crypto';
import {closeSync,constants,fstatSync,fsyncSync,lstatSync,mkdirSync,openSync,readFileSync,
  readSync,readdirSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {basename,dirname,isAbsolute,join,relative,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {openPrivateJson} from '../memory/vault.mjs';

// Never put volatile runtime credentials, WebView cookies or locks in a
// snapshot. Unknown profile files *are* included, including those from 2.x.
const volatile=new Set(['.dragonbot-control','.dragonbot-v3.lock','status.json',
  'pet-call-cache','preview-cache','preview-lifecycle.jsonl']);
const kinds=new Set(['standard','portable','separate']);
const digest=bytes=>createHash('sha256').update(bytes).digest();
const optional=file=>lstatSync(file,{throwIfNoEntry:false});
export function check(ok,code='migration-integrity'){
  if(!ok)throw Object.assign(Error(code),{code});
}
function folder(path,required=false){
  check(typeof path==='string'&&isAbsolute(path),'migration-path');
  path=resolve(path);
  let base=path;
  if(!required)while(!optional(base)&&base!==dirname(base))base=dirname(base);
  check(optional(base)?.isDirectory(),'migration-path');
  return resolve(realpathSync.native(base),relative(base,path));
}
function outside(dir,file){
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
export function ensureBackup(dir){
  mkdirSync(dir,{recursive:true,mode:0o700});
  check(folder(dir,true)===dir,'migration-path');
}
function cleanup(parent,path,prefix){
  // Only the random directory created by this invocation is removable.
  check(dirname(path)===parent&&basename(path).startsWith(prefix)&&folder(path,true)===path,'migration-path');
  rmSync(path,{recursive:true,maxRetries:4,retryDelay:75});
}
function fileStat(file){
  const stat=optional(file);
  check(stat?.isFile()&&stat.nlink===1,'migration-file');
  return stat;
}
// All archive paths are relative to this fresh directory. No filename from
// another installation can choose an output path or an existing destination.
function safeName(name){
  check(typeof name==='string'&&/^(data|local\/prompts)\//.test(name)&&
    name.split('/').every(s=>s&&s!=='.'&&s!=='..'&&!/[\\:\0]/.test(s)),'migration-path');
  return name;
}
export function inventory({root,localRoot}){
  const rows=[];
  function scan(dir,name){
    check(optional(dir)?.isDirectory(),'migration-path');
    for(const item of readdirSync(dir).sort()){
      if(name==='data'&&volatile.has(item))continue;
      const file=join(dir,item),path=safeName(name+'/'+item);
      const stat=lstatSync(file);
      if(stat.isDirectory()){
        rows.push({path,dir:true,file});
        scan(file,path);
      }else{
        check(stat.isFile()&&stat.nlink===1,'migration-file');
        rows.push({path,size:stat.size,file});
      }
    }
  }
  scan(root,'data');
  if(localRoot&&optional(join(localRoot,'prompts')))scan(join(localRoot,'prompts'),'local/prompts');
  return rows;
}

// Read through one descriptor, in bounded chunks, even for imported WAVs.
// A rename, link or write during backup invalidates the entire rehearsal.
export function fileDigest(file,consume){
  const expected=fileStat(file),hash=createHash('sha256');
  const fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  const buf=Buffer.allocUnsafe(256*1024);
  try{
    const opened=fstatSync(fd);
    check(opened.isFile()&&opened.dev===expected.dev&&opened.ino===expected.ino,'migration-file');
    let total=0,got;
    while((got=readSync(fd,buf,0,buf.length,null))){
      const bytes=buf.subarray(0,got);
      total+=got;hash.update(bytes);consume?.(bytes);
    }
    const end=fstatSync(fd);
    check(total===expected.size&&end.mtimeMs===expected.mtimeMs&&end.ctimeMs===expected.ctimeMs,'migration-changed');
    return hash.digest('hex');
  }finally{buf.fill(0);closeSync(fd);}
}
function transform(input,output,cipher){
  const fd=openSync(output,'wx',0o600);
  const hash=createHash('sha256');
  const write=bytes=>{hash.update(bytes);writeFileSync(fd,bytes);bytes.fill(0);};
  try{
    const original=fileDigest(input,chunk=>write(cipher.update(chunk)));
    write(cipher.final());
    fsyncSync(fd);
    return {original,written:hash.digest('hex')};
  }finally{closeSync(fd);}
}
const aad=(id,index,row)=>Buffer.from(JSON.stringify(['DragonBot/backup/v1',id,index,row.path,row.size]));
const indexId=id=>digest('DragonBot/backup/index/v1/'+id);
const part=(dir,index)=>join(dir,index+'.bin');
const keyFile=dir=>join(dir,'wrapped-key.bin');
const indexFile=dir=>join(dir,'index.enc');
const indexVault=(dir,key,id)=>openPrivateJson(indexFile(dir),key,indexId(id),
  data=>data?.version===1&&data.id===id&&Array.isArray(data.entries));

// Protect only a private, random data key with the platform provider.
// File names, source directories, lengths and hashes live in the sealed index.
export function capture(loc){
  const {root,kind,localRoot,backupDir,protection}=loc;
  const files=inventory(loc),id=randomUUID(),snapshot=join(backupDir,'snapshot-'+id);
  const key=randomBytes(32);
  ensureBackup(backupDir);
  mkdirSync(snapshot,{mode:0o700});
  try{
    const wrapped=protection.seal(key);
    check(wrapped.length>0&&!wrapped.equals(key),'locked');
    writeFileSync(keyFile(snapshot),wrapped,{flag:'wx',flush:true,mode:0o600});
    const entries=files.map(({file,...row},i)=>{
      if(row.dir)return row;
      const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,iv);
      cipher.setAAD(aad(id,i,row));
      const {original,written}=transform(file,part(snapshot,i),cipher);
      return {...row,iv:iv.toString('hex'),tag:cipher.getAuthTag().toString('hex'),sha256:original,sealed:written};
    });
    indexVault(snapshot,key,id).save({version:1,id,root,kind,localRoot,entries,createdAt:Date.now()});
    return snapshot;
  }catch(error){
    cleanup(backupDir,snapshot,'snapshot-');
    throw error;
  }finally{key.fill(0);}
}
function inspect(loc,snapshot,fn){
  check(typeof snapshot==='string'&&dirname(snapshot)===loc.backupDir&&
    /^snapshot-[a-f0-9-]{36}$/.test(basename(snapshot))&&folder(snapshot,true)===snapshot,'migration-snapshot');
  const id=basename(snapshot).slice(9);
  fileStat(keyFile(snapshot));fileStat(indexFile(snapshot));
  const key=loc.protection.open(readFileSync(keyFile(snapshot)));
  try{
    check(key.length===32,'locked');
    const vault=indexVault(snapshot,key,id),index=vault.load();
    check(index&&index.root===loc.root&&index.kind===loc.kind,'migration-snapshot');
    return fn(index,key,vault);
  }finally{key.fill(0);}
}
export function checkSnapshot(loc,snapshot,report){
  return inspect(loc,snapshot,(index,key,vault)=>{
    if(!report)check(index.verifiedAt,'migration-unverified');
    check(index.localRoot===loc.localRoot,'migration-path');
    const rows=inventory({...loc,localRoot:index.localRoot});
    check(rows.length===index.entries.length,'migration-changed');
    for(const [i,row] of rows.entries()){
      const saved=index.entries[i];
      check(row.path===saved.path&&row.dir===saved.dir&&row.size===saved.size,'migration-changed');
      if(row.dir)continue;
      check(fileDigest(row.file)===saved.sha256,'migration-changed');
      check(fileDigest(part(snapshot,i))===saved.sealed,'migration-snapshot');
    }
    if(report)vault.save({...index,verifiedAt:Date.now(),report});
    return {createdAt:index.createdAt,pendingCalls:index.report?.pendingCalls??0};
  });
}

// Extraction has no user-supplied destination. Copies are disposable even
// when the worker, account checks or a disk write fails.
export async function isolatedCopy(loc,snapshot,work){
  const parent=folder(tmpdir(),true),tmp=join(parent,'dragonbot-rehearsal-'+randomUUID());
  const copy={root:join(tmp,'data'),localRoot:join(tmp,'local')};
  mkdirSync(tmp,{mode:0o700});
  try{
    mkdirSync(copy.root,{mode:0o700});
    mkdirSync(copy.localRoot,{mode:0o700});
    const entries=inspect(loc,snapshot,(index,key)=>{
      for(const [i,row] of index.entries.entries()){
        const path=join(tmp,safeName(row.path));
        check(!outside(tmp,path)&&!optional(path),'migration-path');
        mkdirSync(dirname(path),{recursive:true,mode:0o700});
        if(row.dir){mkdirSync(path,{mode:0o700});continue;}
        const decipher=createDecipheriv('aes-256-gcm',key,Buffer.from(row.iv,'hex'));
        decipher.setAAD(aad(index.id,i,row));
        decipher.setAuthTag(Buffer.from(row.tag,'hex'));
        const {original,written}=transform(part(snapshot,i),path,decipher);
        check(original===row.sealed&&written===row.sha256&&fileStat(path).size===row.size);
      }
      return index.entries;
    });
    return await work(copy,entries);
  }finally{cleanup(parent,tmp,'dragonbot-rehearsal-');}
}
