import {createHash,createHmac,randomBytes} from 'node:crypto';
import {lstatSync,mkdirSync,readFileSync,readdirSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import {basename,isAbsolute,join,resolve} from 'node:path';
import {createProtection} from '../../platform/runtime/protection.mjs';
import {profileDir,parseCompanion,modelId,endpointOf,defaultModel,flash,deepseekModels,deepseekWindow,primary} from '../../providers/profile.mjs';
import {apiEfforts,subscriptionEfforts,validWindow} from '../../providers/subscription/options.mjs';
import {looksSecret} from '../../core/memory/guards.mjs';
import {portableRoot,projectRoot} from '../../platform/paths.mjs';
import {voiceUsage,voiceFields} from './voices.mjs';

// Keep the v1 book and login format readable by desktop/companions.ps1.
// Versions are opaque even for a short, guessable user-supplied secret.
const revisionKey=randomBytes(32);
const fail=code=>{throw Object.assign(Error('Profile '+code),{code});};
const record=v=>v!==null&&typeof v==='object'&&[Object.prototype,null].includes(Object.getPrototypeOf(v));
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const services=['api','subscription','deepseek','custom'];
const keyFields={openai:'openaiKey',deepseek:'deepseekKey',custom:'customKey'};
const credential=v=>typeof v==='string'&&/^[\x21-\x7e]{1,4096}$/.test(v);
const appIdOk=id=>typeof id==='string'&&/^[a-zA-Z0-9_-]{1,64}$/.test(id);

function defaults(portable){
  return {name:'Astra',enabled:true,avatar:'',personality:'',voiceStyle:'',preset:'',greeting:'',promptVersion:1,
    model:defaultModel,protocol:'openai',endpoint:'',window:0,chatSource:'api',callSource:'api',auxSource:'',localAsr:false,
    apiVoiceModel:'gpt-live-1.2',apiAuxModel:'',apiChatEffort:'',apiVoiceEffort:'',apiCallEffort:'',
    subscriptionChatModel:'',subscriptionVoiceModel:'@live',subscriptionCallModel:'',subscriptionWindow:0,
    subscriptionChatEffort:'low',subscriptionVoiceEffort:'low',subscriptionCallEffort:'low',
    deepseekChatModel:flash,deepseekVoiceModel:flash,deepseekAuxModel:flash,
    deepseekChatEffort:'none',deepseekVoiceEffort:'none',deepseekAuxEffort:'none',deepseekWindow:0,
    customProtocol:'responses',customModel:'',customVoiceModel:'',customAuxModel:'',customWindow:0,
    openaiKey:'',customKey:'',deepseekKey:'',useEnv:!portable,useDeepLocal:!portable};
}
const fields=Object.keys(defaults(false)).filter(f=>!Object.values(keyFields).includes(f));
const editable=new Set(fields.filter(f=>!['promptVersion','protocol','preset'].includes(f)));
const select=(row,names)=>Object.fromEntries(names.map(name=>[name,row[name]]));
const whale={name:'大肥鱼',avatar:'whale',preset:'whale',chatSource:'deepseek',callSource:'deepseek',auxSource:'deepseek',localAsr:true};
const newId=()=>randomBytes(16).toString('hex');
const legacyPrompts={
  personality:['大肥鱼.md','28ace0abf2cfc6b3a3f9912f5c63429e50e67515005694f8af9578ec42863519','bed081df104e66638a799309a3c7e4d084ac337a8fe13a6c1b91261ae261293b'],
  voiceStyle:['大肥鱼语音.md','237ddfb2eea2d7bb9c8510b1c4f9ae550deca74270fcee61efb8fb8957ac1d56','9470b9bbce3410b081c52f00234241e8bb61022a5e2f451dfa576caee928cb43']
};

function normalize(raw,base,localRoot){
  if(!record(raw)||!raw.name||!['openai','responses','chat'].includes(raw.protocol))fail('locked');
  const row={...base,...raw};
  if(!Object.hasOwn(raw,'preset')&&row.name==='大肥鱼'&&row.avatar==='whale')row.preset='whale';
  if(!Object.hasOwn(raw,'promptVersion')&&row.id!==primary&&row.preset==='whale'){
    // As on Windows, only replace an exact stock prompt and only when the
    // replacement file exists. Never bake the installation's text into a book.
    for(const [field,[file,...hashes]] of Object.entries(legacyPrompts)){
      if(typeof row[field]!=='string'||!hashes.includes(digest(row[field].trim().replaceAll('\r\n','\n'))))continue;
      try{
        const local=localRoot&&join(localRoot,'prompts',file);
        const text=readFileSync(local&&stat(local)?local:join(projectRoot,'prompts',file),'utf8').trim();
        if(text&&!/[\0\uFFFD]/.test(text))row[field]='';
      }catch{}
    }
  }
  if(raw.protocol!=='openai'){
    row.customProtocol=raw.protocol;row.customModel=row.model;row.customWindow=row.window;
    row.protocol='openai';row.model=defaultModel;row.window=0;
    if(row.chatSource==='api')row.chatSource='custom';
  }
  if(!Object.hasOwn(raw,'subscriptionVoiceModel')&&row.localAsr&&row.callSource==='subscription'){
    row.subscriptionVoiceModel=row.subscriptionChatModel||'@default';
    row.subscriptionVoiceEffort=row.subscriptionChatEffort;
  }
  return row;
}

// Project only the three selected routes, never a whole roster entry.
function workerProfile(row){
  const p=select(row,['id','name','personality','voiceStyle','avatar','chatSource','callSource','localAsr',
    'subscriptionChatModel','subscriptionCallModel','subscriptionWindow','subscriptionChatEffort','subscriptionCallEffort',
    'apiChatEffort','apiCallEffort','model','protocol','window']);
  if(row.id!==primary&&row.preset==='whale')p.promptPreset='whale';
  const aux=row.auxSource||(p.callSource==='api'?p.chatSource:p.callSource);
  if(row.auxSource)p.auxSource=aux; // Omission preserves the old caption model.
  if(p.callSource==='custom'||aux==='custom'){
    p.customProtocol=row.customProtocol;p.customEndpoint=row.endpoint;
  }
  if(p.chatSource==='custom'){
    p.protocol=row.customProtocol;p.endpoint=row.endpoint;p.model=row.customModel;p.window=row.customWindow;
  }else if(p.chatSource==='deepseek'){
    p.protocol='deepseek';p.model=row.deepseekChatModel;p.window=row.deepseekWindow;p.apiChatEffort=row.deepseekChatEffort;
  }
  if(p.callSource==='custom')p.voiceModel=row.customVoiceModel||row.customModel;
  else if(p.callSource==='deepseek'||p.localAsr){
    p.voiceModel=row[p.callSource+'VoiceModel'];
    if(p.callSource==='subscription'&&p.voiceModel==='@default')p.voiceModel='';
    p.voiceEffort=row[p.callSource+'VoiceEffort'];
  }
  if(aux==='custom')p.auxModel=row.customAuxModel||row.customModel;
  else if(aux==='api')p.auxModel=row.apiAuxModel;
  else if(aux==='deepseek'){p.auxModel=row.deepseekAuxModel;p.apiCallEffort=row.deepseekAuxEffort;}
  return p;
}
function validate(row,base){
  for(const [name,def] of Object.entries(base)){
    const value=row[name];
    if(typeof value!==typeof def)fail('invalid');
    if(name==='model'||name.endsWith('Model')){
      if(value&&!modelId(value)||name.startsWith('deepseek')&&!deepseekModels.includes(value))fail('invalid');
    }else if(name==='window'||name.endsWith('Window')){
      if(value!==0&&!validWindow(value)||name==='deepseekWindow'&&value>deepseekWindow)fail('invalid');
    }else if(name.endsWith('Effort')){
      const levels=name.startsWith('subscription')?subscriptionEfforts:
        name.startsWith('deepseek')?['none','low','high','max']:apiEfforts;
      if(!levels.includes(value))fail('invalid');
    }
  }
  if(!['','whale'].includes(row.preset)||!['chat','responses'].includes(row.customProtocol)||
     !services.includes(row.chatSource)||!services.includes(row.callSource)||row.auxSource&&!services.includes(row.auxSource)||
     !row.greeting.isWellFormed()||row.greeting.length>24||/[\r\n\t\0]/.test(row.greeting)||looksSecret(row.greeting))fail('invalid');
  if(row.endpoint)endpointOf(row.customProtocol,row.endpoint);
  parseCompanion(workerProfile(row));
}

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
  return {json,write,remove,batch};
}

function errorBoundary(fn){
  return (...args)=>{
    try{return fn(...args);}
    catch(e){
      if(['invalid','conflict','locked','missing','duplicateBot','migration-profile'].includes(e?.code))fail(e.code);
      fail('locked');
    }
  };
}
function validateLogin(login,verified){
  if(!record(login)||!appIdOk(login.appId)||!credential(login.appSecret)||
     login.paused!==undefined&&typeof login.paused!=='boolean'||
     (verified||login.userOpenid)&&!(typeof login.userOpenid==='string'&&/^[A-Za-z0-9_-]{1,256}$/.test(login.userOpenid)))fail('invalid');
}

// A path can later refer to a different directory. Bind the host's protected
// journal to a separate protected record in the adopted archive. Remember the
// IDs and which homes have been provisioned, never mutable keys or vaults.
export const identityFile='.dragonbot-profiles.dpapi';
function identityRecord(root,owner,book,ids,previous){
  const homes=ids.slice(1).filter(id=>directory(profileDir(root,id)));
  if(!ids.length||previous&&((previous.book&&!book)||previous.ids.some(id=>!ids.includes(id))||
      previous.homes.some(id=>!homes.includes(id))))fail('migration-profile');
  return {version:1,owner,book,ids:[...ids],homes};
}
function validIdentity(record){
  return record?.version===1&&typeof record.owner==='string'&&!!record.owner&&
    typeof record.book==='boolean'&&Array.isArray(record.ids)&&record.ids[0]===primary&&
    Array.isArray(record.homes)&&record.homes.every(id=>record.ids.includes(id)&&id!==primary)&&
    record.ids.slice(1).every(id=>typeof id==='string'&&/^[a-f0-9]{32}$/.test(id));
}
export function adoptProfiles({root,localRoot,kind,protection},owner){
  const store=files(protection),file=join(root,identityFile);
  const [previous]=store.json([file]);
  if(previous&&!validIdentity(previous))fail('migration-profile');
  const profiles=openProfiles({root,localRoot,portable:kind==='portable',protection,env:{}});
  const ids=profiles.list().map(p=>p.id);
  store.write(file,identityRecord(root,owner,!!stat(join(root,'companions.dpapi')),ids,previous));
}

// The supervisor owns exclusive access for create:true. Preview never opens
// the chat vault, creates a profile, scans QQ, or provisions memory keys.
export function openProfiles({root,localRoot,env=process.env,create=false,protection=createProtection({root,env}),
    portable=!!portableRoot||basename(root)==='用户数据',owner}){
  if(!isAbsolute(root)||localRoot&&!isAbsolute(localRoot)||typeof create!=='boolean')fail('invalid');
  root=resolve(root);
  const base=defaults(portable),bookFile=join(root,'companions.dpapi'),store=files(protection);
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
    let [raw,known]=store.json(owner?[bookFile,identity]:[bookFile]);
    if(owner){
      if(known){
        if(!validIdentity(known)||known.owner!==owner)fail('migration-profile');
        identified=true;
      }else if(identified||owner!=='separate')fail('migration-profile');
    }
    if(!raw){
      if(known?.book)fail('migration-profile');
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
      const next=identityRecord(root,owner,loaded,ids,known);
      if(create&&(!known||known.book!==loaded||known.ids.length!==ids.length||known.homes.length!==next.homes.length)){
        store.write(identity,next);
        identified=true;
      }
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
      const revision=createHmac('sha256',revisionKey).update(JSON.stringify([row,login])).digest('hex');
      return {...select(row,fields),id,revision,qqBound:!!login?.userOpenid,qqPaused:!!login?.paused,
        hasOpenAI:!!credentialFor(id,'openai'),hasDeepSeek:!!credentialFor(id,'deepseek'),hasCustom:!!credentialFor(id,'custom')};
    }
    return {raw,ids,lookup,visible,checkBinding,credentialFor,logins};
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
        const provider=source==='api'?'openai':source;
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
    for(const target of id===null?state.ids:[id]){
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
    // A changed Live route must match the voice model used by the call
    // service. Other saves keep unknown legacy settings untouched.
    if(patch.apiVoiceModel!==undefined&&/^gpt-live/i.test(next.apiVoiceModel)&&next.apiVoiceModel!=='gpt-live-1.2')fail('invalid');
    if((patch.callSource||patch.apiVoiceModel!==undefined&&next.callSource==='api'||
        patch.subscriptionVoiceModel!==undefined&&next.callSource==='subscription')&&patch.localAsr===undefined){
      next.localAsr=next.callSource==='subscription'?next.subscriptionVoiceModel!=='@live':
        next.callSource!=='api'||!/^gpt-live/i.test(next.apiVoiceModel);
    }
    if(next.callSource==='api'&&(patch.apiVoiceModel!==undefined||patch.callSource||patch.localAsr!==undefined)&&
        !next.localAsr&&next.apiVoiceModel!=='gpt-live-1.2')fail('invalid');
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
  const api={worker,save,add,bind,pauseQQ,removeBinding,setKey,updateVoiceUsage,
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
