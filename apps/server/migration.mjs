import {createHash,randomUUID} from 'node:crypto';
import {lstatSync,readFileSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import {join,posix} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {openPrivateJson} from '../../platform/storage/vault.mjs';
import {adoptProfiles,identityFile,openProfiles} from './profiles.mjs';
import {capture,check,checkSnapshot,ensureBackup,fileDigest,inventory,isolatedCopy,locations} from './migration-snapshot.mjs';

const hash=value=>createHash('sha256').update(value).digest();
const legacy=/^data\/(?:companions\/([a-f0-9]{32})\/)?([^/]+)$/;
const encrypted=/^(memory|outbound|phone-tunnel)-([a-f0-9]{64})\.enc$/;
const decode=bytes=>JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
const record=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
// Never forward a file path, a parser's input excerpt or a worker exception.
function safeFailure(error){
  const code=error?.code;
  check(false,['locked','duplicateBot','invalid'].includes(code)||/^migration-[a-z-]{1,32}$/.test(code)
    ?code:'migration-integrity');
}
function legacyVault({file,path},keys){
  const [,profile='astra',name]=legacy.exec(path)??[];
  if(!name)return;
  const match=encrypted.exec(name);
  if(!match&&name!=='companion-link.enc')return;
  const bytes=keys.get(posix.dirname(path)+'/memory-key.dpapi');
  check(bytes?.length===32,'locked');
  const id=match?Buffer.from(match[2],'hex'):hash(JSON.stringify(['companion-link-v1',profile]));
  const value=openPrivateJson(file,bytes,id,data=>{
    if(match?.[1]==='memory')return data?.version===2&&Array.isArray(data.notes)&&
      ['turns','pendingCalls','followUps'].every(key=>data[key]==null||Array.isArray(data[key]));
    if(data?.version!==1)return false;
    if(!match)return typeof data.pair==='string'&&/^(?:legacy|[0-9a-f]{64})?$/.test(data.pair);
    if(match[1]==='outbound')return Array.isArray(data.items);
    return ['quick','fixed'].includes(data.mode);
  }).load();
  check(value);
  return value;
}

// Read the old schemas directly as well as through the profile adapter.
// Include inactive vaults: switching accounts must not strand an older one.
function inspectCopy({root,localRoot},{protection,kind}){
  const files=inventory({root,localRoot}),byPath=new Map();
  const wrapped=files.filter(row=>!row.dir&&legacy.test(row.path)&&row.path.endsWith('.dpapi'));
  const input=wrapped.map(row=>readFileSync(row.file));
  const decoded=protection.openMany?protection.openMany(input):input.map(b=>protection.open(b));
  let memories=0,pendingCalls=0,owner;
  try{
    check(decoded.length===wrapped.length,'locked');
    const keys=new Map(),cache=new Map();
    for(const [i,{path}] of wrapped.entries()){
      const bytes=decoded[i];
      cache.set(hash(input[i]).toString('hex'),bytes);
      if(path==='data/'+identityFile){
        const value=decode(bytes);
        check(record(value)&&typeof value.owner==='string'&&value.owner,'migration-profile');
        owner=value.owner;
        byPath.set(path,value);
      }else if(path.endsWith('/memory-key.dpapi')){
        check(bytes.length===32,'locked');
        keys.set(path,bytes);byPath.set(path,hash(bytes).toString('hex'));
      }else if(/\/(?:companions|qq|deepseek|voice-usage|desktop-pets)\.dpapi$/.test(path)){
        const value=decode(bytes);
        check(record(value),'locked');
        byPath.set(path,value);
      }
    }
    // Reuse the batch already unwrapped above. Never hand the legacy worker
    // an adapter capable of creating keys or writing the original registry.
    const cached={open(blob){
      const bytes=cache.get(hash(blob).toString('hex'));
      check(bytes,'locked');
      return Buffer.from(bytes);
    }};
    const profiles=openProfiles({root,localRoot,env:{},portable:kind==='portable',protection:cached,owner}).list();
    check(profiles.length>0,'migration-empty');
    for(const row of files){
      if(byPath.has(row.path))continue;
      const data=row.dir?null:legacyVault(row,keys);
      if(data?.version===2){
        memories+=data.notes.length;
        pendingCalls+=data.pendingCalls?.length??0;
      }
      byPath.set(row.path,row.dir?null:data??fileDigest(row.file));
    }
    return {byPath,revisions:profiles.map(p=>p.revision),companions:profiles.length,memories,pendingCalls};
  }finally{for(const bytes of decoded)bytes.fill(0);}
}
function compare(before,after){
  for(const key of ['companions','memories','pendingCalls'])
    check(before[key]===after[key],'migration-count');
  check(isDeepStrictEqual(before.revisions,after.revisions),'migration-profile');
  for(const [path,old] of before.byPath){
    const next=after.byPath.get(path);
    // Legacy startup fills missing defaults and resets only daily usage
    // counters. Preserve the rest, particularly unknown and nested fields.
    if(old?.version===2&&Array.isArray(old.notes)&&next?.version===2){
      for(const key of Object.keys(old)){
        if(old.day!==next.day&&['day','pushed','checks','browsed'].includes(key)&&
          (key==='day'?typeof next.day==='string':next[key]===0))continue;
        check(Object.hasOwn(next,key)&&isDeepStrictEqual(old[key],next[key]),'migration-memory');
      }
    }else check(isDeepStrictEqual(old,next),'migration-profile');
  }
}

// Caller holds the source locks throughout. Only the new, disposable
// directories go to the host's offline verifier. No rollback path writes an
// older copy over today's chats, credentials or settings.
export async function rehearse(options){
  try{
    check(typeof options?.verify==='function','migration-verifier');
    const loc=locations(options),snapshot=capture(loc);
    const report=await isolatedCopy(loc,snapshot,async(copy,entries)=>{
      const before=inspectCopy(copy,loc);
      let result;
      try{result=await options.verify({...copy});}
      catch(error){
        const allowed=['migration-legacy','migration-legacy-read','migration-pending-invalid'];
        check(false,allowed.includes(error?.code)?error.code:'migration-verifier');
      }
      check(result!==false&&result?.ok!==false,'migration-verifier');
      compare(before,inspectCopy(copy,loc));
      const files=entries.filter(row=>!row.dir);
      const {companions,memories,pendingCalls}=before;
      return {kind:loc.kind,files:files.length,bytes:files.reduce((sum,row)=>sum+row.size,0),
        companions,memories,pendingCalls,verified:true};
    });
    checkSnapshot(loc,snapshot,report);
    return {snapshot,...report};
  }catch(error){safeFailure(error);}
}

const phases=['locked','verified','activating','complete','cancelled'];
const unfinished=row=>row&&['locked','verified','activating'].includes(row.phase);
const opposite=to=>to==='3.0'?'2.x':'3.0';
const expose=row=>{
  if(!row)return null;
  const {id,from,to,phase,startedAt,updatedAt,snapshot,pendingCalls,handoffPending,archiveId}=row;
  return {id,from,to,phase,startedAt,updatedAt,snapshot,pendingCalls,handoffPending,archiveId};
};
function permission({authorized,locked,previousStopped,idle}={}){
  check(authorized===true,'migration-authorization');
  check(locked===true&&previousStopped===true&&idle===true,'migration-busy');
}
// This journal is a gate for the lock-owning host. It never stops a process,
// changes an auto-start entry, schedules work or restores a backup itself.
export function openSwitchJournal(options){
  const loc=locations(options),{protection,backupDir}=loc;
  const file=join(backupDir,'switch.dpapi');
  const scope=hash(JSON.stringify(['DragonBot/switch/v1',loc.kind,loc.root])).toString('hex');
  let lease;
  function read(){
    const stat=lstatSync(file,{throwIfNoEntry:false});
    if(!stat)return null;
    check(stat.isFile()&&stat.nlink===1&&stat.size<=1024*1024,'migration-journal');
    const bytes=protection.open(readFileSync(file));
    try{
      const row=decode(bytes);
      check(row?.version===1&&row.scope===scope&&typeof row.id==='string'&&typeof row.lease==='string'&&
        phases.includes(row.phase)&&['3.0','2.x'].includes(row.to)&&row.from===opposite(row.to),'migration-journal');
      check(row.localRoot===loc.localRoot,'migration-path');
      return row;
    }finally{bytes.fill(0);}
  }
  function persist(row){
    ensureBackup(backupDir);
    const next={...row,updatedAt:Date.now(),lease:randomUUID()};
    const tmp=join(backupDir,'.switch-'+randomUUID()+'.tmp');
    const bytes=Buffer.from(JSON.stringify(next));
    try{
      const sealed=protection.seal(bytes);
      check(sealed.length>0&&!sealed.equals(bytes),'locked');
      writeFileSync(tmp,sealed,{flag:'wx',flush:true,mode:0o600});
      try{renameSync(tmp,file);}
      catch(error){try{unlinkSync(tmp);}catch{}throw error;}
      lease=next.lease;
      return expose(next);
    }finally{bytes.fill(0);}
  }
  function begin(opts){
    permission(opts);
    const old=read();
    check(!unfinished(old),'migration-interrupted');
    const {to}=opts;
    check(['2.x','3.0'].includes(to)&&(!old||(old.phase==='complete'?old.to:old.from)!==to),'migration-direction');
    if(to==='2.x')checkArchive(old);
    return persist({version:1,id:randomUUID(),scope,localRoot:loc.localRoot,to,
      ...(to==='2.x'?{archiveId:old.archiveId}:{}),
      from:opposite(to),phase:'locked',startedAt:Date.now()});
  }
  function checkArchive(row){
    check(row?.archiveId,'migration-profile');
    openProfiles({...loc,portable:loc.kind==='portable',env:{},owner:row.archiveId});
  }
  function current(id,recover=false){
    const row=read();
    check(unfinished(row)&&row.id===id&&(recover||lease===row.lease),'migration-interrupted');
    return row;
  }
  function advance(id,phase,{snapshot,handoffPending}={}){
    const row=current(id);
    const renewing=row.phase==='activating'&&phase==='activating'&&!!snapshot;
    check(renewing||phases[phases.indexOf(row.phase)+1]===phase,'migration-phase');
    if(phase==='verified'||phase==='activating'){
      // Recheck even after a successful verification: a crash may have
      // allowed 2.x to edit its files since then.
      if(phase==='verified'||renewing)row.snapshot=snapshot;
      row.pendingCalls=checkSnapshot(loc,row.snapshot).pendingCalls;
      delete row.handoffPending;
      if(phase==='activating'&&row.to==='2.x'&&row.pendingCalls){
        check(handoffPending===true,'migration-pending');
        row.handoffPending=true;
      }
    }
    if(phase==='complete'&&row.to==='3.0'){
      // Rehearsal never blesses a directory. Issue a new identity only on
      // explicit activation, after the old shell's entry has been handed over.
      adoptProfiles(loc,row.id);
      row.archiveId=row.id;
    }
    return persist({...row,phase});
  }
  function resume(id,opts){
    permission(opts);
    const row=current(id,true);
    if(row.from==='3.0')checkArchive(row);
    return persist(row); // New lease invalidates any stale host instance.
  }
  function cancel(id){
    const row=current(id);
    check(row.phase!=='activating','migration-activated');
    return persist({...row,phase:'cancelled'});
  }
  const safe=fn=>(...args)=>{try{return fn(...args);}catch(error){safeFailure(error);}};
  return Object.freeze({read:safe(()=>expose(read())),begin:safe(begin),advance:safe(advance),
    resume:safe(resume),cancel:safe(cancel)});
}
