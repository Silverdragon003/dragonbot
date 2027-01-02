import {createHash,randomUUID} from 'node:crypto';
import {constants,copyFileSync,linkSync,mkdirSync,readFileSync,readdirSync,realpathSync,unlinkSync} from 'node:fs';
import {basename,dirname,join,resolve} from 'node:path';
import {manifest} from '../../providers/embedding/manifest.mjs';
import {check,optional as stat,outside} from './archive-paths.mjs';
import {fileDigest} from './migration-snapshot.mjs';

// The profile vault stays where it is. Never copy a virtualenv, download
// cache, history, a user-selected external directory or another launcher.
const names=['config.json','codex-route.txt','codex-ssh.txt','bin/cloudflared.exe','bin/cloudflared-LICENSE.txt',
  'bin/ffmpeg.exe','bin/ffmpeg-LICENSE.txt','assets/astra-ns.jpg','assets/voice-bailin.wav','assets/voice-harema.wav',
  'assets/voice-marin.wav','assets/voice-silver.wav','assets/voice-sugar.wav','assets/voice-frost.wav'];
const folders=['asr','avatar','prompts','tts/references'];
const models=new Map(manifest.map(([key,size,hash])=>['models/bge-small-zh-v1.5/'+basename(key),{size,hash}]));
function directory(dir,create=false){
  if(!stat(dir)&&create)mkdirSync(dir,{mode:0o700});
  check(stat(dir)?.isDirectory()&&realpathSync.native(dir)===dir,'migration-path');
}
function digest(file,key){
  const expected=models.get(key);
  if(!expected)return fileDigest(file);
  // Setup may hard-link pinned BGE assets to its cache. Verify against the
  // public manifest rather than allowing links for editable files.
  check(stat(file)?.isFile()&&stat(file).size===expected.size,'migration-file');
  check(createHash('sha256').update(readFileSync(file)).digest('hex')===expected.hash,'migration-integrity');
  return expected.hash;
}
function checkSettings(file,source,target){
  if(stat(file))check(stat(file).size<=4*1024*1024,'migration-size');
  let values={};
  if(stat(file)){
    try{values=JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/,''));}catch{check(false,'migration-config');}
    check(values&&typeof values==='object'&&!Array.isArray(values),'migration-config');
  }
  for(const key of ['ttsHome','rvcHome','breezeHome','breezeInt4Home']){
    const value=values[key];
    if(value===undefined)continue;
    check(typeof value==='string'&&value.trim()&&!value.includes('\0'),'migration-config');
    const path=resolve(source,value);
    check(path===resolve(target,value)&&outside(dirname(source),path),'migration-voice-path');
    if(stat(path))check(outside(dirname(source),realpathSync.native(path)),'migration-voice-path');
  }
  for(const name of ['tts','rvc']){
    const dir=join(source,name);
    if(stat(dir)){
      directory(dir);
      check(!readdirSync(dir).some(file=>name!=='tts'||file!=='references'),'migration-voice-path');
    }
  }
}
export function copyResources(source,target){
  source=resolve(source);target=resolve(target);
  check(outside(source,target)&&outside(target,source),'migration-path');
  directory(source);directory(dirname(target));
  if(stat(target))directory(target);
  const entries=[];
  let reused=0,copied=0,bytes=0;
  function collect(key,recursive=false){
    const src=join(source,key),dest=join(target,key);
    const parts=key.split('/');
    for(let i=1;i<parts.length;i++){
      const from=join(source,...parts.slice(0,i)),to=join(target,...parts.slice(0,i));
      if(!stat(from))return;
      directory(from);
      if(stat(to))directory(to);
    }
    const info=stat(src);
    if(!info)return;
    if(recursive&&info.isDirectory()){
      directory(src);
      for(const child of readdirSync(src))collect(key+'/'+child,true);
      return;
    }
    check(info.isFile(),'migration-file');
    if(key.startsWith('prompts/')&&!key.endsWith('.md')||
       key.startsWith('tts/references/')&&!/^[a-z][a-z0-9_-]{0,30}\.wav$/.test(basename(key)))return;
    const hash=digest(src,key);
    if(stat(dest)){
      check(digest(dest,key)===hash,'migration-resource-conflict');
      reused++;
    }else entries.push({src,dest,key,hash,size:info.size});
  }
  for(const name of [...names,...models.keys()])collect(name);
  checkSettings(join(source,'config.json'),source,target);
  for(const name of folders)collect(name,true);
  // Check every collision before writing anything. A partial copy can be
  // retried without overwriting either tree. Only bind after full verification.
  directory(target,true);
  for(const {src,dest,key,hash,size} of entries){
    let dir=target;
    for(const sub of key.split('/').slice(0,-1)){dir=join(dir,sub);directory(dir,true);}
    const tmp=join(dir,'.resource-'+randomUUID());
    copyFileSync(src,tmp,constants.COPYFILE_EXCL);
    try{
      check(digest(tmp,key)===hash,'migration-changed');
      linkSync(tmp,dest); // atomic no-overwrite publication, independent of 2.x
    }finally{unlinkSync(tmp);}
    copied++;bytes+=size;
  }
  return {copied,reused,bytes};
}
