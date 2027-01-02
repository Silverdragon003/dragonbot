import {wakeName} from '../../providers/presets.mjs';
import {createHash,randomBytes} from 'node:crypto';
import {lstatSync,readFileSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {desktopPort} from '../call/phone-tunnel.mjs';
import {wakeKey} from '../../providers/asr/desktop-wake.mjs';
import {profileId} from './auth.mjs';
import {fault} from './worker.mjs';

const busyPhases=new Set(['opening','ready','connecting','active']);
const phases=new Set([...busyPhases,'expired','failed','ended','idle']);
const uuid=value=>typeof value==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const object=v=>v!==null&&typeof v==='object'&&[Object.prototype,null].includes(Object.getPrototypeOf(v));
const bool=v=>typeof v==='boolean';
const range=(v,min,max)=>Number.isFinite(v)&&v>=min&&v<=max;
const integer=(min,max)=>v=>Number.isInteger(v)&&range(v,min,max);
const point=v=>v===null||Number.isFinite(v)&&Math.abs(v)<100000;
const offset=v=>v===null||range(v,0,1);
const clean=(v,n)=>typeof v==='string'&&v.length<=n&&v.isWellFormed()&&!/[\p{Cc}\p{Cf}]/u.test(v);
const word=v=>clean(v,20)&&/^[\p{L}\p{N}]{3,20}$/u.test(wakeKey(v));
const fields={
  show:bool,listen:bool,word,top:bool,portrait:bool,x:point,y:point,size:v=>range(v,140,920),
  opacity:v=>integer(20,100)(v)&&v%10===0,captionAutoHide:bool,
  captionWidth:v=>v===null||integer(84,32768)(v),captionSize:integer(14,42),
  captionLines:integer(1,8),captionShade:integer(20,100),
  captionScreen:v=>v===null||clean(v,100),captionX:offset,captionY:offset
};
function need(ok,code='invalid'){if(!ok)throw fault(code);}
function shape(body,keys){need(object(body)&&Object.keys(body).every(k=>keys.includes(k)));}
const positioned=o=>(o.x===null)===(o.y===null);
const anchored=o=>(o.captionScreen===null)===(o.captionX===null)&&(o.captionX===null)===(o.captionY===null);
const revision=(id,options)=>createHash('sha256').update(JSON.stringify([id,options])).digest('hex');

// Keep desktop/desktop-pet.ps1 and pet-captions.ps1 defaults, including
// the distinction between auto-width and a user-resized caption.
function fromDisk(profile,row={}){
  const name=wakeName(profile);
  const options={show:false,listen:false,word:'你好'+(/^[\p{L}\p{N}]{1,18}$/u.test(name)&&name.length<=18?name:'小伙伴'),
    top:true,portrait:false,x:null,y:null,size:336,opacity:100,captionAutoHide:true,
    captionWidth:null,captionSize:22,captionLines:2,captionShade:70,captionScreen:null,captionX:null,captionY:null};
  for(const [key,check] of Object.entries(fields))if(check(row[key]))options[key]=row[key];
  if(!positioned(options))options.x=options.y=null;
  if(!anchored(options))options.captionScreen=options.captionX=options.captionY=null;
  if(!options.show||!word(row.word))options.listen=false;
  return options;
}
function merge(options,patch){
  need(object(patch)&&Object.keys(patch).length);
  for(const [key,value] of Object.entries(patch))need(Object.hasOwn(fields,key)&&fields[key](value));
  const next={...options,...patch};
  need(positioned(next)&&anchored(next));
  if(!next.show){
    need(!patch.listen,'disabled');
    next.listen=false;
  }
  return next;
}

// Only this v1 companion preference file is writable through this bridge.
// WPF and Electron keep each other's unknown fields and orphaned rows.
function petFile({root,protection}){
  const file=join(root,'desktop-pets.dpapi');
  let cached;
  function bytes(){
    const st=lstatSync(file,{throwIfNoEntry:false});
    if(!st)return;
    need(st.isFile()&&st.nlink===1,'locked');
    return readFileSync(file);
  }
  function read(){
    try{
      const sealed=bytes();
      if(!sealed)return cached={data:{version:1,pets:[]}};
      if(cached?.sealed?.equals(sealed))return cached;
      const plain=protection.open(sealed);
      try{
        const data=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(plain));
        need(object(data)&&data.version===1&&Array.isArray(data.pets)&&data.pets.every(object),'locked');
        const ids=data.pets.map(p=>p.id).filter(profileId);
        need(new Set(ids).size===ids.length,'locked');
        return cached={sealed,data};
      }finally{if(plain!==sealed)plain.fill(0);}
    }catch{cached=undefined;throw fault('locked');}
  }
  function save(before,id,options){
    const pets=before.data.pets.slice();
    const index=pets.findIndex(p=>p.id===id);
    if(index===-1)pets.push({id,...options});
    else pets[index]={...pets[index],...options};
    const data={...before.data,pets},plain=Buffer.from(JSON.stringify(data));
    const temp=file+'.'+randomBytes(12).toString('hex')+'.tmp';
    try{
      const sealed=protection.seal(plain);
      writeFileSync(temp,sealed,{flag:'wx',flush:true,mode:0o600});
      const current=bytes();
      need(before.sealed?current&&before.sealed.equals(current):!current,'conflict');
      renameSync(temp,file);
      cached={sealed,data};
    }catch(e){throw fault(e.code==='conflict'?'conflict':'storage');}
    finally{plain.fill(0);try{unlinkSync(temp);}catch{}}
  }
  return {read,save};
}

// The worker also compares the owner with the current inviteSignal. The
// worker UUID alone is insufficient, as a single worker can host many calls.
function matches(grant,status,connection){
  const call=status.call;
  return !!grant&&status.run===grant.run&&connection?.callRun===grant.owner&&
    busyPhases.has(call?.phase)&&call.phase===connection.phase&&
    [call,connection].every(c=>c.desktop===true&&c.video===false&&
      (c.pet===true)===!grant.wake&&(c.wake===true)===grant.wake);
}
function publicCall(call={},grant){
  const state={phase:phases.has(call.phase)?call.phase:'idle'};
  for(const k of ['desktop','video','pet','wake'])if(bool(call[k]))state[k]=call[k];
  if(grant)Object.assign(state,{owner:grant.owner,run:grant.run});
  return state;
}

// Only the authenticated local control pipe calls this service. No renderer,
// remote device or public API receives a path, a wake grant or a pet URL.
export function createDesktopControl(host,{now=Date.now}={}){
  const {profiles,service,localRoot,desktopOpening=new Map()}=host;
  const preferences=petFile(host),issued=new Map(),owners=new Map(),pending=new Set();
  let closed=false;
  const live=()=>!closed&&!host.draining?.();
  function inspect(){
    const before=preferences.read();
    const rows=new Map(before.data.pets.map(p=>[p.id,p]));
    const companions=profiles.list().map(profile=>{
      const {id,name,avatar,enabled}=profile;
      const options=fromDisk(profile,rows.get(id));
      const status=service.status(id),menus=service.menus(id);
      const grant=owners.get(id);
      const owned=matches(grant,status,menus.connection);
      if(grant&&!owned&&!desktopOpening.has(id))owners.delete(id);
      const ready=enabled&&status.running&&status.phase==='running'&&!status.offline&&!host.offline;
      return {id,name,avatar,enabled,ready,callAvailable:ready&&status.stats?.callAvailable===true,
        asr:menus.voice?.engines?.asr===true,...(uuid(status.run)?{run:status.run}:{}),
        call:publicCall(status.call,owned?grant:null),options,revision:revision(id,options)};
    });
    return {before,companions};
  }
  function select(id){
    need(profileId(id));
    const {before,companions}=inspect(),pet=companions.find(p=>p.id===id);
    need(pet,'missing');
    return {before,companions,pet};
  }
  function checkWord(pet,companions,options){
    const listening=companions.filter(p=>p.id!==pet.id&&p.options.listen);
    need(!listening.some(p=>wakeKey(p.options.word)===wakeKey(options.word)),'duplicate');
    if(options.listen)need(listening.length<64,'limit');
  }
  function save(body){
    shape(body,['action','id','revision','patch']);
    const {id,patch}=body,{before,companions,pet}=select(id);
    need(body.revision===pet.revision,'conflict');
    const options=merge(pet.options,patch);
    if(options.listen||options.word!==pet.options.word)checkWord(pet,companions,options);
    if(patch.listen===true&&!pet.options.listen)need(pet.callAvailable&&pet.asr,'unavailable');
    const stamp=revision(id,options);
    if(stamp!==pet.revision)preferences.save(before,id,options);
    return {options,revision:stamp};
  }
  function allowed(grant,starting){
    const {id,run,wake}=grant,{pet,companions}=select(id);
    need(live(),'closed');
    need(pet.enabled&&pet.options.show,'disabled');
    need(pet.callAvailable&&pet.run,'unavailable');
    if(!starting)need(!grant.ending&&pet.run===run&&pet.call.owner===grant.owner,'stale');
    if(wake){
      need(pet.options.listen&&pet.asr,'forbidden');
      checkWord(pet,companions,pet.options);
      if(!starting)need(pet.options.word===grant.word,'stale');
    }
    // A deliberate click may coexist with another partner's mobile call.
    // Voice activation waits for silence across the entire household.
    need(!companions.some(c=>busyPhases.has(c.call.phase)&&
      (c.id===id?starting:wake||c.call.desktop)),'busy');
    return pet;
  }
  async function end(grant){
    if(!grant||owners.get(grant.id)!==grant)return {ended:false};
    if(grant.ending)return grant.ending;
    const {id,owner}=grant;
    if(!matches(grant,service.status(id),service.menus(id).connection))return {ended:false};
    grant.ending=service.command(id,{type:'call',action:'end',owner}).then(reply=>{
      if(reply.result!=='ok')return {ended:false};
      if(owners.get(id)===grant)owners.delete(id);
      return {ended:true};
    });
    try{return await grant.ending;}finally{grant.ending=undefined;}
  }
  async function launch(body){
    shape(body,['action','id','owner','wake','run','revision']);
    const {id,owner,wake}=body;
    need(uuid(owner)&&bool(wake));
    need(!desktopOpening.size,'busy');
    const grant={id,owner,wake},pet=allowed(grant,true);
    if(body.run!==undefined)need(body.run===pet.run,'stale');
    if(body.revision!==undefined)need(body.revision===pet.revision,'conflict');
    grant.run=pet.run;grant.word=pet.options.word;
    // Do not let an old cleanup using the same id, worker and owner end
    // a later call when a client replays a previous launch.
    if(issued.get(id)?.run!==pet.run)issued.set(id,{run:pet.run,used:new Set()});
    const {used}=issued.get(id);
    need(!used.has(owner),'stale');
    used.add(owner);
    desktopOpening.set(id,owner);owners.set(id,grant);
    try{
      const action=wake?'desktop-wake':'desktop-pet';
      const reply=await service.command(id,{type:'call',action,owner},{timeout:35000});
      need(reply.result==='ok','unavailable');
      allowed(grant,false);
      const connection=service.menus(id).connection;
      need(connection?.phase==='ready'&&Number.isSafeInteger(connection.expiresAt)&&connection.expiresAt>now(),'stale');
      const url=connection.localUrl,prefix='http://127.0.0.1:'+desktopPort+'/#';
      need(typeof url==='string'&&url.startsWith(prefix)&&/^[a-f0-9]{48}$/.test(url.slice(prefix.length)),'protocol');
      return {url,owner,run:pet.run};
    }catch(error){
      await end(grant).catch(()=>{});
      throw error;
    }finally{
      if(desktopOpening.get(id)===owner)desktopOpening.delete(id);
    }
  }
  async function dispatch(body){
    need(live(),'closed');
    need(object(body));
    if(body.action==='desktop-state'){
      shape(body,['action']);
      return {offline:host.offline,localRoot,companions:inspect().companions};
    }
    if(body.action==='desktop-save')return save(body);
    let job;
    if(body.action==='desktop-call')job=launch(body);
    else if(body.action==='desktop-end'){
      shape(body,['action','id','owner','run']);
      const {id,owner,run}=body;
      need(profileId(id)&&uuid(owner)&&uuid(run));
      const grant=owners.get(id);
      if(grant?.owner!==owner||grant.run!==run)return {ended:false};
      job=end(grant);
    }else throw fault('invalid');
    pending.add(job);
    try{return await job;}finally{pending.delete(job);}
  }
  async function close(){
    closed=true;
    await Promise.allSettled([...pending]);
    owners.clear();issued.clear();
  }
  return {dispatch,busy:()=>pending.size>0,close};
}
