import {spawn} from 'node:child_process';
import {closeSync,lstatSync,mkdirSync,openSync,readdirSync,readFileSync,realpathSync,writeFileSync} from 'node:fs';
import {basename,dirname,isAbsolute,join,parse,resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';

const windows=process.platform==='win32';
const app=fileURLToPath(new URL('../../',import.meta.url));
const marker='.dragonbot-v3',signature='DragonBot 3.0 separate\n',lockFile=marker+'.lock';
const key=path=>windows?path.toUpperCase():path;
const same=(a,b)=>key(a)===key(b);
const identity=stat=>stat.dev+':'+stat.ino;
const stat=path=>lstatSync(path,{bigint:true,throwIfNoEntry:false});
const held=new Set();
function failure(code='unsafe'){
  return Object.assign(new Error(code==='busy'?'数据目录正在使用。':'无法确认数据目录可安全独占。'),{code});
}
function absolute(path){
  if(typeof path!=='string'||!isAbsolute(path)||/[\x00-\x1f]/.test(path))throw failure();
  // UNC paths, drive-relative paths, device namespaces, streams, trailing
  // dots/spaces and DOS devices can name something other than the displayed path.
  if(windows&&(!/^[a-z]:[\\/]/i.test(path)||path.slice(3).split(/[\\/]/).some(p=>
    p!=='.'&&p!=='..'&&(/[<>:"|?*]|[. ]$/.test(p)||/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(p)))))throw failure();
  const full=resolve(path);
  if(full===parse(full).root)throw failure();
  return full;
}
function portable(base){
  return stat(join(base,'app','runtime','portable.json'))?.isFile();
}

// Only inspect names and filesystem metadata. In particular, discovery
// must never open an old encrypted book, create a directory or launch a worker.
export function discoverRoots({projectRoot=app,env=process.env,root}={}){
  const paths=new Map();
  function add(path,kind,explicit=false){
    const full=absolute(path);
    const prior=paths.get(key(full));
    if(prior){if(explicit)prior.explicit=true;return;}
    const info={root:full,kind,exists:false,...(explicit&&{explicit:true})};
    try{
      const st=stat(full);
      info.exists=!!st;
      if(st&&(!st.isDirectory()||!same(realpathSync.native(full),full)))info.unsafe=true;
      else if(st&&kind==='separate')info.marked=!!stat(join(full,marker))?.isFile();
    }catch{info.unsafe=true;}
    paths.set(key(full),info);
  }
  if(env.LOCALAPPDATA&&isAbsolute(env.LOCALAPPDATA))add(join(env.LOCALAPPDATA,'AstraQQ'),'standard');
  const project=absolute(projectRoot);
  if(stat(join(project,'runtime','portable.json'))?.isFile())add(join(dirname(project),'用户数据'),'portable');
  if(portable(project))add(join(project,'用户数据'),'portable');
  if(root!==undefined){
    const full=absolute(root);
    add(full,same(basename(full),'用户数据')&&portable(dirname(full))?'portable':'separate',true);
  }
  return [...paths.values()];
}

function checkDirectory(path,kind,create){
  const ancestors=[];
  for(let dir=path;dirname(dir)!==dir;dir=dirname(dir))ancestors.unshift(dir);
  for(const dir of ancestors){
    const here=dir===path;
    if(kind==='separate'&&(same(basename(dir),'AstraQQ')||same(basename(dir),'用户数据')&&portable(dirname(dir))))throw failure();
    let st=stat(dir);
    if(!st&&create){
      try{mkdirSync(dir,{mode:0o700});}catch(e){if(e.code!=='EEXIST')throw e;}
      st=stat(dir);
    }
    if(!st?.isDirectory()||st.isSymbolicLink()||!same(realpathSync.native(dir),dir))throw failure();
    if(!here&&kind==='separate'&&[marker,'companions.dpapi','memory-key.dpapi','qq.dpapi'].some(name=>stat(join(dir,name))))throw failure();
    if(here&&(!windows&&(st.uid!==BigInt(process.getuid())||(st.mode&0o022n)!==0n)||!st.ino))throw failure();
  }
  return realpathSync.native(path);
}

function plainFile(file,size){
  const st=stat(file);
  if(st&&(!st.isFile()||st.nlink!==1n||st.size!==BigInt(size)))throw failure();
  return st;
}
function independent(root){
  const file=join(root,marker);
  if(plainFile(file,signature.length)){
    if(readFileSync(file,'utf8')!==signature)throw failure();
    return true;
  }
  // Never convert an existing book merely because its path was supplied
  // with the default kind. Only an empty, explicitly chosen root is new.
  if(readdirSync(root).some(name=>name!==lockFile))throw failure();
  return false;
}

// SQLite's native exclusive transaction supplies an OS lock on Windows and
// POSIX. No rows, journal on disk, PID file, stale-lock deletion or listener.
// Import only on acquisition: 2.x and read-only preview still run on older Node.
async function directoryLock(root){
  const {DatabaseSync}=await import('node:sqlite');
  const file=join(root,lockFile);
  if(['-journal','-wal','-shm'].some(suffix=>stat(file+suffix)))throw failure();
  if(!plainFile(file,0)){
    try{closeSync(openSync(file,'wx',0o600));}catch(e){if(e.code!=='EEXIST')throw e;}
  }
  const inode=identity(plainFile(file,0));
  const db=new DatabaseSync(file);
  try{
    db.exec('PRAGMA busy_timeout=0; PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE');
    if(identity(plainFile(file,0))!==inode)throw failure();
    return {close:()=>db.close(),valid:()=>identity(plainFile(file,0))===inode};
  }catch(error){
    db.close();
    throw failure([5,6].includes(error.errcode)?'busy':'unsafe');
  }
}

// A Windows mutex belongs to the acquiring thread. Keep one small helper
// alive on a private pipe; EOF also releases both locks after parent death.
async function legacyLock(root,kind,lost){
  const env={};
  for(const name of ['SystemRoot','windir','SystemDrive','TEMP','TMP','USERPROFILE','LOCALAPPDATA','APPDATA','ProgramData'])
    if(process.env[name])env[name]=process.env[name];
  env.DRAGONBOT_LOCK_ROOT=root;
  env.DRAGONBOT_LOCK_KIND=kind;
  env.DRAGONBOT_LOCK_HELPER=fileURLToPath(new URL('../windows/ownership.ps1',import.meta.url));
  const child=spawn(join(env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),
    ['-NoLogo','-NoProfile','-NonInteractive','-Command','& ([ScriptBlock]::Create([IO.File]::ReadAllText($env:DRAGONBOT_LOCK_HELPER)))'],
    {env,stdio:['pipe','pipe','ignore'],windowsHide:true});
  const ready=Promise.withResolvers(),ended=Promise.withResolvers();
  let releasing=false,started=false;
  const lines=createInterface({input:child.stdout});
  lines.on('line',line=>{
    if(line==='ready'||line==='startup'){started=true;ready.resolve(line);}
    else if(started)lost();
    else ready.reject(failure(line==='busy'?'busy':'unsafe'));
  });
  child.on('error',()=>ready.reject(failure()));
  child.stdin.on('error',()=>{if(started&&!releasing)lost();});
  child.on('close',()=>{
    if(!started)ready.reject(failure());
    else if(!releasing)lost();
    ended.resolve();
  });
  async function release(){
    releasing=true;
    child.stdin.end();
    const limit=setTimeout(()=>child.kill(),3000);
    try{await ended.promise;}finally{clearTimeout(limit);}
  }
  const deadline=setTimeout(()=>ready.reject(failure()),15000);
  try{
    const startup=await ready.promise==='startup';
    return {release,startup,check:()=>child.stdin.write('check\n')};
  }catch(e){await release();throw e;}
  finally{clearTimeout(deadline);}
}

export async function acquireOwnership({root,kind='separate',onLost}={}){
  let id,legacy,lock,timer,releasing,active=false,lost=false;
  const lose=()=>{
    if(lost||releasing)return;
    lost=true;
    clearInterval(timer);
    if(active)onLost?.(failure());
  };
  const release=()=>releasing??=Promise.resolve().then(async()=>{
    clearInterval(timer);
    try{lock?.close();}
    finally{
      try{await legacy?.release();}
      finally{if(id)held.delete(id);}
    }
  });
  try{
    root=absolute(root);
    const info=discoverRoots({root}).find(item=>item.explicit);
    if(info.unsafe||info.kind!==kind||kind!=='separate'&&!windows)throw failure();
    root=checkDirectory(root,kind,kind==='separate');
    const token=identity(stat(root));
    if(held.has(token))throw failure('busy');
    held.add(token);id=token;
    if(kind==='separate')independent(root);
    else legacy=await legacyLock(root,kind,lose);
    lock=await directoryLock(root);
    if(lost||identity(stat(root))!==id)throw failure();
    if(kind==='separate'&&!independent(root))writeFileSync(join(root,marker),signature,{flag:'wx',mode:0o600,flush:true});
    timer=setInterval(()=>{
      try{
        if(identity(stat(root))!==id||!lock.valid()||kind==='separate'&&!independent(root))return lose();
        legacy?.check();
      }catch{lose();}
    },2000);
    timer.unref();
    active=true;
    return {root,release,...(legacy&&{legacyStartup:legacy.startup})};
  }catch(e){
    await release();
    throw failure(e?.code==='busy'?'busy':'unsafe');
  }
}
