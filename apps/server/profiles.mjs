import {createHmac,randomBytes} from 'node:crypto';
import {readdirSync,rmdirSync,unlinkSync} from 'node:fs';
import {basename,isAbsolute,join,resolve} from 'node:path';
import {createProtection} from '../../platform/runtime/protection.mjs';
import {profileDir,parseCompanion,endpointOf,primary} from '../../providers/profile.mjs';
import {serviceKey} from '../../sdk/model-routes.mjs';
import {fail,record,digest,stat,directory,read,files,identityRecord,validIdentity,identityFile} from './profile-store.mjs';
import {defaults,keyFields,fields,editable,select,whale,normalize,workerProfile,validate,updateCallMode} from './profile-options.mjs';
export {identityFile};
import {portableRoot} from '../../platform/paths.mjs';
import {voiceUsage,voiceFields} from './voices.mjs';

// Keep the v1 book and login format readable by desktop/companions.ps1.
// Versions are opaque even for a short, guessable user-supplied secret.
const revisionKey=randomBytes(32);
const credential=v=>typeof v==='string'&&/^[\x21-\x7e]{1,4096}$/.test(v);
const appIdOk=id=>typeof id==='string'&&/^[a-zA-Z0-9_-]{1,64}$/.test(id);
const newId=()=>randomBytes(16).toString('hex');

function errorBoundary(fn){
  return (...args)=>{
    try{return fn(...args);}
    catch(e){
      if(['invalid','conflict','locked','missing','duplicateBot','migration-profile','primary','nameConflict','storage'].includes(e?.code))fail(e.code);
      fail('locked');
    }
  };
}
function validateLogin(login,verified){
  if(!record(login)||!appIdOk(login.appId)||!credential(login.appSecret)||
     login.paused!==undefined&&typeof login.paused!=='boolean'||
     (verified||login.userOpenid)&&!(typeof login.userOpenid==='string'&&/^[A-Za-z0-9_-]{1,256}$/.test(login.userOpenid)))fail('invalid');
}

export function adoptProfiles({root,localRoot,kind,protection},owner){
  const store=files(protection),file=join(root,identityFile);
  const [previous]=store.json([file]);
  if(previous&&!validIdentity(previous))fail('migration-profile');
  const profiles=openProfiles({root,localRoot,portable:kind==='portable',protection,env:{}});
  const ids=profiles.list().map(p=>p.id);
  store.write(file,identityRecord(root,owner,!!stat(join(root,'companions.dpapi')),ids,previous,profiles.trash()));
}

// The supervisor owns exclusive access for create:true. Preview never opens
// the chat vault, creates a profile, scans QQ, or provisions memory keys.
export function openProfiles({root,localRoot,env=process.env,create=false,protection=createProtection({root,env}),
    portable=!!portableRoot||basename(root)==='用户数据',owner}){
  if(!isAbsolute(root)||localRoot&&!isAbsolute(localRoot)||typeof create!=='boolean')fail('invalid');
  root=resolve(root);
  const base=defaults(portable),bookFile=join(root,'companions.dpapi'),store=files(protection);
  // 2.x rewrites only version + profiles when saving. Keep the recycle bin
  // separately sealed so a round trip through 2.x cannot discard it.
  const trashFile=join(root,'.dragonbot-trash.dpapi'),epochs=new Map();
  const writeTrash=items=>items.length?store.write(trashFile,{version:1,items}):store.remove(trashFile);
  const trashView=entry=>{
    const {profile:{id,name,enabled=true},deletedAt,qqBound,purging}=entry;
    return {id,name,enabled,deletedAt,qqBound,...(purging?{purging:true}:{}),
      revision:createHmac('sha256',revisionKey).update(entry.ticket).digest('hex')};
  };
  const localDeep=join(root,'deepseek.dpapi');
  const writable=()=>{if(!create)fail('locked');};
  const home=(id,make=false)=>{
    const folder=profileDir(root,id);
    if(id!==primary)directory(join(root,'companions'),make);
    directory(folder,make);
    return folder;
  };
  const loginFile=(id,make=false)=>join(home(id,make),'qq.dpapi');
  const identity=join(root,identityFile);
  let loaded=false,identified=false;
  function snapshot(){
    const present=directory(root);
    let [raw,bin,known]=store.json(owner?[bookFile,trashFile,identity]:[bookFile,trashFile]);
    if(owner){
      if(known){
        if(!validIdentity(known)||known.owner!==owner)fail('migration-profile');
        identified=true;
      }else if(identified||owner!=='separate')fail('migration-profile');
    }
    if(!raw){
      if(known?.book||bin)fail('migration-profile');
      if(loaded)fail('locked');
      const old=present&&readdirSync(root).some(name=>['qq.dpapi','memory-key.dpapi'].includes(name)||/\.enc$/i.test(name));
      const peers=join(root,'companions');
      if(directory(peers)&&readdirSync(peers).some(id=>/^[a-f0-9]{32}$/i.test(id)))fail('migration-profile');
      if((known&&!old)||(owner==='separate'&&old))fail('migration-profile');
      const rows=old||create?[{id:primary,...base}]:[];
      raw={version:1,profiles:rows};
      if(!old&&create){
        rows.push({id:newId(),...base,...whale});
        store.write(bookFile,raw);loaded=true;
      }
    }else{
      loaded=true;
      if(raw.version!==1||!Array.isArray(raw.profiles)||raw.profiles[0]?.id!==primary)fail('locked');
    }
    const rows=new Map();
    for(const stored of raw.profiles){
      const row=normalize(stored,base,localRoot);
      if(rows.has(row.id))fail('locked');
      validate(row,base);
      rows.set(row.id,row);
    }
    const ids=[...rows.keys()];
    if(bin&&(bin.version!==1||!Array.isArray(bin.items)))fail('locked');
    const recycled=new Map();
    for(const entry of bin?.items??[]){
      const id=entry?.profile?.id;
      if(typeof id!=='string'||!/^[a-f0-9]{32}$/.test(id)||recycled.has(id)||
          !Number.isSafeInteger(entry.deletedAt)||typeof entry.qqBound!=='boolean'||
          typeof entry.ticket!=='string'||!/^[a-f0-9]{32}$/.test(entry.ticket)||
          entry.purging!==undefined&&entry.purging!==true)fail('locked');
      // The atomic roster replacement is the commit point for both directions.
      // After an interrupted write a duplicate staged copy is never actionable.
      if(rows.has(id)){
        if(entry.purging)fail('locked');
        continue;
      }
      home(id);
      recycled.set(id,entry);
    }
    const trash=[...recycled.values()];
    const files=ids.map(id=>loginFile(id));
    if([...rows.values()].some(p=>p.useDeepLocal&&!p.deepseekKey))files.push(localDeep);
    const values=store.json(files);
    const logins=new Map(),owners=new Map();
    ids.forEach((id,i)=>{
      const login=values[i];
      if(!login)return;
      validateLogin(login,false);
      if(owners.has(login.appId))fail('duplicateBot');
      owners.set(login.appId,id);logins.set(id,login);
    });
    const deep=values[ids.length];
    if(deep&&(deep.version!==1||!credential(deep.key)))fail('locked');
    if(owner){
      const next=identityRecord(root,owner,loaded,ids,known,trash.map(trashView));
      if(create&&(!known||known.book!==loaded||known.ids.length!==next.ids.length||known.homes.length!==next.homes.length)){
        store.write(identity,next);
        identified=true;
      }
    }
    if(create&&bin&&bin.items.length!==trash.length){
      // The roster already committed. A locked staging file can be retried
      // on the next read, without making unrelated profiles unavailable.
      try{writeTrash(trash);}catch{}
    }
    const lookup=id=>rows.get(id)??fail('missing');
    const checkBinding=(id,appId)=>{
      lookup(id);
      if(!appIdOk(appId))fail('invalid');
      if(owners.has(appId)&&owners.get(appId)!==id)fail('duplicateBot');
      return true;
    };
    function credentialFor(id,type){
      if(typeof type!=='string'||!Object.hasOwn(keyFields,type))fail('invalid');
      const row=lookup(id);
      let value=row[keyFields[type]];
      if(!value&&type==='openai'&&row.useEnv)value=env.OPENAI_API_KEY;
      if(!value&&type==='deepseek'&&row.useDeepLocal)value=deep?.key||env.DEEPSEEK_API_KEY;
      if(!credential(value)||type==='deepseek'&&/^sk-(proj|svcacct|admin)-/i.test(value))return '';
      return value;
    }
    function visible(id){
      const row=lookup(id),login=logins.get(id);
      const revision=createHmac('sha256',revisionKey).update(epochs.get(id)??'').update(JSON.stringify([row,login])).digest('hex');
      return {...select(row,fields),id,revision,qqBound:!!login?.userOpenid,qqPaused:!!login?.paused,
        hasOpenAI:!!credentialFor(id,'openai'),hasDeepSeek:!!credentialFor(id,'deepseek'),hasCustom:!!credentialFor(id,'custom')};
    }
    return {raw,ids,lookup,visible,checkBinding,credentialFor,logins,trash,recycled,owners};
  }

  function worker(id,{offline=false}={}){
    writable();
    if(typeof offline!=='boolean')fail('invalid');
    const state=snapshot(),row=state.lookup(id),login=state.logins.get(id);
    const profile=workerProfile(row);
    const config={profile,confirmBinding:true,scan:false,offlineOnly:offline};
    if(login?.userOpenid){
      config.login={appId:login.appId,userOpenid:login.userOpenid,paused:offline||!!login.paused};
      if(!offline)config.login.appSecret=login.appSecret;
    }
    if(!offline){
      const {chatSource,callSource,auxSource}=parseCompanion(profile);
      for(const source of new Set([chatSource,callSource,auxSource])){
        if(source==='subscription')continue;
        const provider=serviceKey[source];
        config[keyFields[provider]]=state.credentialFor(id,provider);
      }
    }
    const firstHome=owner&&id!==primary&&!stat(profileDir(root,id));
    const folder=home(id,true),keyFile=join(folder,'memory-key.dpapi');
    if(firstHome)snapshot();
    const [usage]=store.json([join(folder,'voice-usage.dpapi')]);
    const patch=voiceUsage(usage)?.changes;
    if(patch)config.voiceChanges=patch;
    const existing=read(keyFile);
    if(!existing&&readdirSync(folder).some(file=>/\.enc$/i.test(file)))fail('locked');
    const bytes=existing?protection.open(existing):randomBytes(32);
    try{
      if(bytes.length!==32)fail('locked');
      if(!existing)store.write(keyFile,bytes);
      config.memoryKey=bytes.toString('base64');
    }finally{bytes.fill(0);}
    return config;
  }

  // Apply a library change to all existing usage records, or acknowledge
  // one worker's report. Do not create a directory for a never-started peer.
  function updateVoiceUsage(id,plan){
    writable();
    const state=snapshot(),failed=[],writes=[];
    if(id!==null)state.lookup(id);
    const archived=state.trash.filter(item=>!item.purging).map(item=>item.profile.id);
    for(const target of id===null?[...state.ids,...archived]:[id]){
      try{
        const file=join(home(target),'voice-usage.dpapi');
        const [prior]=store.json([file]);
        const next=voiceUsage(plan(target,voiceUsage(prior)));
        if(!next)continue;
        const data={...prior,...next,changes:{...prior?.changes}};
        for(const name of voiceFields){
          if(next.changes?.[name])data.changes[name]=next.changes[name];
          else delete data.changes[name];
        }
        if(!Object.keys(data.changes).length)delete data.changes;
        writes.push({id:target,file,data});
      }catch{failed.push(target);}
    }
    return {failed:[...failed,...store.batch(writes)]};
  }

  function update(state,row,patch,adding=false){
    if(!record(patch)||Object.keys(patch).some(k=>!editable.has(k)))fail('invalid');
    const next={...row,...patch};
    if(typeof next.name!=='string'||typeof next.greeting!=='string')fail('invalid');
    next.name=next.name.trim();next.greeting=next.greeting.trim();
    updateCallMode(next,patch);
    if(state.ids.some(k=>k!==row.id&&state.lookup(k).name.trim().toLowerCase()===next.name.toLowerCase()))fail('conflict');
    try{
      validate(next,base);
      if(next.endpoint)next.endpoint=endpointOf(next.customProtocol,next.endpoint);
    }catch{fail('invalid');}
    // An old host's secret must never follow a change of service address.
    if(row.customKey&&row.endpoint&&next.endpoint!==endpointOf(row.customProtocol,row.endpoint))fail('conflict');
    const profiles=adding?[...state.raw.profiles,next]:state.raw.profiles.map(p=>p.id===row.id?next:p);
    store.write(bookFile,{...state.raw,profiles});
    loaded=true;
    return snapshot().visible(row.id);
  }
  function save(id,patch,revision){
    writable();
    const state=snapshot();
    if(state.visible(id).revision!==revision)fail('conflict');
    return update(state,state.lookup(id),patch);
  }
  function add(patch){
    writable();
    if(!record(patch)||!patch.name||!['','whale',undefined].includes(patch.preset))fail('invalid');
    const {preset,...input}=patch;
    return update(snapshot(),{id:newId(),...base,...(preset==='whale'?whale:{})},input,true);
  }
  function vaultStamp(id){
    const dir=home(id);
    return digest(JSON.stringify([directory(dir),...['memory-key.dpapi','qq.dpapi'].map(name=>{
      const bytes=read(join(dir,name));
      return bytes?digest(bytes):null;
    })]));
  }
  function recycle(id,revision){
    writable();
    if(id===primary)fail('primary');
    const state=snapshot(),current=state.visible(id);
    if(current.revision!==revision)fail('conflict');
    const index=state.ids.indexOf(id),profile=state.raw.profiles[index];
    const login=loginFile(id);
    const entry={profile,index,stamp:vaultStamp(id),qqBound:current.qqBound,deletedAt:Date.now(),ticket:newId()};
    writeTrash([entry,...state.trash]);
    store.write(bookFile,{...state.raw,profiles:state.raw.profiles.filter(row=>row.id!==id)});
    store.forget(login);
    epochs.delete(id);
  }
  function archived(state,id,revision){
    if(id===primary)fail('primary');
    const entry=state.recycled.get(id);
    if(!entry)fail('missing');
    if(trashView(entry).revision!==revision)fail('conflict');
    if(!entry.purging&&entry.stamp!==vaultStamp(id))fail('locked');
    return entry;
  }
  function restore(id,revision){
    writable();
    const state=snapshot(),entry=archived(state,id,revision);
    if(entry.purging)fail('locked');
    const row=normalize(entry.profile,base,localRoot);
    validate(row,base);
    if(state.ids.some(k=>state.lookup(k).name.trim().toLowerCase()===row.name.trim().toLowerCase()))fail('nameConflict');
    const [login]=store.json([loginFile(id)]);
    if(login){
      validateLogin(login,false);
      if(state.owners.has(login.appId))fail('duplicateBot');
    }
    const profiles=state.raw.profiles.slice();
    profiles.splice(Math.max(1,entry.index),0,entry.profile);
    store.write(bookFile,{...state.raw,profiles});
    epochs.set(id,entry.ticket); // invalidate pre-deletion forms, even if all fields match
    try{writeTrash(state.trash.filter(item=>item!==entry));}catch{} // retried in snapshot()
    return {enabled:row.enabled};
  }
  function purge(id,revision,name){
    writable();
    const state=snapshot(),entry=archived(state,id,revision);
    if(entry.profile.name!==name)fail('invalid');
    // Never recursively remove a profile folder. Old references/ may still
    // supply shared voices, and users may have put unrelated files beside it.
    const dir=home(id),names=directory(dir)?readdirSync(dir):[];
    const files=names.filter(file=>/^(?:(?:memory-key|voice-usage|qq)\.dpapi|(?:companion-link|(?:memory|outbound|phone-tunnel)-[a-f0-9]{64})\.enc)(?:\.[a-f0-9]{16,24}\.tmp)?$/.test(file));
    for(const file of files){
      const info=stat(join(dir,file));
      if(!info?.isFile()||info.nlink!==1)fail('locked');
    }
    const petsFile=join(root,'desktop-pets.dpapi'),[desktop]=store.json([petsFile]);
    if(desktop&&(desktop.version!==1||!Array.isArray(desktop.pets)||!desktop.pets.every(record)))fail('locked');
    // Make a partial purge retryable, never restorable. Retire the identity
    // before unlinking any files, and erase the memory key last.
    if(!entry.purging)writeTrash(state.trash.map(item=>item===entry?{...entry,purging:true}:item));
    const marked=snapshot();
    if(!marked.recycled.get(id)?.purging)fail('conflict');
    try{
      if(desktop?.pets.some(p=>p.id===id))store.write(petsFile,{...desktop,pets:desktop.pets.filter(p=>p.id!==id)});
      for(const file of files.sort((a,b)=>Number(a==='memory-key.dpapi')-Number(b==='memory-key.dpapi'))){
        const path=join(dir,file);
        unlinkSync(path);store.forget(path);
      }
      if(directory(dir)&&!readdirSync(dir).length)rmdirSync(dir);
      writeTrash(marked.trash.filter(item=>item.profile.id!==id));
    }catch{fail('storage');}
  }
  function setKey(id,type,value){
    writable();
    if(typeof type!=='string'||!Object.hasOwn(keyFields,type)||value!==''&&!credential(value)||
       type==='deepseek'&&/^sk-(proj|svcacct|admin)-/i.test(value))fail('invalid');
    const state=snapshot(),row=state.lookup(id);
    return update(state,{...row,[keyFields[type]]:value},{});
  }
  function bind(id,login){
    writable();validateLogin(login,true);
    const state=snapshot();
    state.checkBinding(id,login.appId);
    const prev=state.logins.get(id);
    const same=prev?.appId===login.appId&&prev.userOpenid===login.userOpenid;
    store.write(loginFile(id,true),{...(same?prev:{}),...select(login,['appId','appSecret','userOpenid']),paused:!!login.paused});
    return snapshot().visible(id);
  }
  function pauseQQ(id,paused){
    writable();
    if(typeof paused!=='boolean')fail('invalid');
    const state=snapshot(),login=state.logins.get(id);
    if(!login?.userOpenid)fail('missing');
    if(login.paused!==paused)store.write(loginFile(id),{...login,paused});
    return snapshot().visible(id);
  }
  function removeBinding(id){
    writable();
    const state=snapshot();
    if(state.logins.has(id)){
      // A local namespace may already belong to a verified QQ pair. Never
      // reinterpret that namespace as an unbound account. Offer pause instead.
      if(stat(join(home(id),'companion-link.enc')))fail('locked');
      store.remove(loginFile(id));
    }
    return snapshot().visible(id);
  }
  errorBoundary(()=>{directory(root,create&&(!owner||owner==='separate'));snapshot();})();
  const api={worker,save,add,bind,pauseQQ,removeBinding,setKey,updateVoiceUsage,recycle,restore,purge,
    trash:()=>snapshot().trash.map(trashView),
    get:id=>snapshot().visible(id),
    list:()=>{const state=snapshot();return state.ids.map(state.visible);},
    checkBinding:(id,appId)=>snapshot().checkBinding(id,appId),
    isBoundTo:(id,appId)=>{
      writable();
      const state=snapshot();
      state.lookup(id);
      const login=state.logins.get(id);
      return !!login?.userOpenid&&login.appId===appId;
    },
    credentialsFor:(id,type)=>{writable();return snapshot().credentialFor(id,type);}};
  return Object.freeze(Object.fromEntries(Object.entries(api).map(([key,fn])=>[key,errorBoundary(fn)])));
}
