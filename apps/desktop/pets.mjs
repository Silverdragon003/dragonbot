import {randomUUID} from 'node:crypto';
import {openAvatarPreview} from '../call/avatar-studio.mjs';
import {fault} from '../server/worker.mjs';
import {profileId} from '../server/auth.mjs';
import {createSurface} from './surface.mjs';
import {resetStage} from './geometry.mjs';
import {createWake} from './wake.mjs';

const busy=c=>['opening','ready','connecting','active'].includes(c.call.phase);
const fields=new Set(['show','listen','word','top','portrait','size','opacity','captionAutoHide','captionLines','captionSize','captionShade']);
const same=(p,g)=>p?.run===g.run&&p.call.owner===g.owner&&p.call.run===g.run;
const requireState=(ok,code='invalid')=>{if(!ok)throw fault(code);};
export function panelUpdate(body){
  const {action,id,revision,patch}=body??{};
  requireState(profileId(id));
  if(['read','unlock','greet'].includes(action))return {action,id};
  requireState(typeof revision==='string'&&/^[0-9a-f]{64}$/.test(revision));
  if(action==='call'||action==='reset')return {action,id,revision};
  requireState(action==='save'&&patch&&typeof patch==='object'&&!Array.isArray(patch)&&
    Object.keys(patch).length===1&&Object.keys(patch).every(k=>fields.has(k))&&
    Object.entries(patch).every(([k,v])=>k==='word'?typeof v==='string'&&v.length<=20:
      ['size','opacity','captionLines','captionSize','captionShade'].includes(k)?Number.isInteger(v):typeof v==='boolean'));
  return {action,id,revision,patch};
}

// Native actions never enter a web endpoint. A renderer may only edit its
// explicitly selected companion at a known revision. Drag/wheel bursts are
// grouped into one conditional write and never erase a concurrent edit.
export function createPets({electron,client,node,localRoot,consent,hidden=false,notify=()=>{},changed=()=>{},showPanel,
  makeSurface=createSurface,makeWake=createWake,preview=openAvatarPreview}){
  const slots=new Map(),jobs=new Set();
  let instance=0,closed=false,paused=false,offline=true,healthy=false,reading,version=0,clock,deviceId='',devices=[];
  let microphone={phase:'off'};
  const wake=makeWake({electron,node,localRoot,hidden,onWake:id=>call(id,true),
    onState:state=>{microphone=state;changed();},onDevices:items=>{devices=items;changed();}});
  const rows=()=>[...slots.values()].map(s=>s.profile);
  const valid=s=>!closed&&slots.get(s.profile.id)===s;
  const track=p=>{jobs.add(p);p.then(()=>jobs.delete(p),()=>jobs.delete(p));return p;};
  function sync(){
    // Keep call state for every companion, but never arm the microphone on
    // behalf of a failed, hidden or still-loading idle surface.
    const companions=[...slots.values()].map(s=>canListen(s)?s.profile:{...s.profile,ready:false});
    wake.sync({companions,deviceId,paused:closed||paused||offline||!healthy||
      [...slots.values()].some(s=>s.opening||s.surface?.grant||s.saving||s.pending?.listen===false)});
  }
  function get(id){
    requireState(healthy&&!closed,'offline');
    const slot=slots.get(id);
    requireState(slot,'missing');
    return slot;
  }
  function canListen(s){
    return visible(s)&&!s.failed&&!s.loading&&!!s.surface&&!s.surface.grant;
  }
  function visible(s){
    return valid(s)&&healthy&&s.profile.enabled&&s.profile.options.show;
  }
  function current(s){
    return {...s.profile.options,...s.pending};
  }
  function release(s){
    s.loading=null;
    const old=s.surface;
    s.surface=null;
    s.preview?.close();s.preview=null;
    if(old?.grant)void finish(old.grant);
    old?.destroy();
  }
  function finish(grant){
    if(grant.cleanup)return grant.cleanup;
    const {id,owner,run}=grant;
    return grant.cleanup=track(client.send({action:'desktop-end',id,owner,run}).catch(()=>{}));
  }
  function attach(s,source,grant){
    const {id}=s.profile;
    const surface=makeSurface({electron,entry:{...s.profile,options:current(s)},url:source?.url,grant,hidden,index:s.index,locked:s.locked,
      consent:grant?consent:undefined,
      save:patch=>s.surface===surface?queue(s,patch):Promise.resolve(),onState:()=>{if(valid(s))changed();},
      onMenu:win=>{if(valid(s)&&s.surface===surface)electron.Menu.buildFromTemplate(menu(s)).popup({window:win});},
      onMissing:()=>{
        if(!valid(s)||s.surface!==surface||grant||!source)return;
        s.fallback=true;release(s);ensure(s);
      },
      onClose:()=>{
        if(grant)void finish(grant);
        if(!valid(s)||s.surface!==surface)return;
        s.surface=null;s.preview?.close();s.preview=null;
        if(!grant)s.failed=true;
        s.locked=false;sync();changed();
        if(grant){ensure(s);void refresh().catch(()=>{});}
      }});
    s.preview=grant?null:source;
    s.instance=++instance;s.surface=surface;
    return surface;
  }
  function ensure(s){
    if(!visible(s)||s.loading||s.opening||s.surface||s.failed)return;
    const key=s.loading=Symbol();
    const task=async()=>{
      let resource;
      try{
        if(!s.fallback)resource=await preview(localRoot,s.profile.avatar);
        if(!visible(s)||s.loading!==key||s.opening){resource?.close();return;}
        s.fallback=!resource;
        const surface=attach(s,resource);resource=null;
        await surface.load();
      }catch{
        resource?.close();
        if(valid(s)&&s.loading===key){
          s.failed=true;release(s);notify('avatar');
        }
      }finally{
        if(s.loading===key)s.loading=null;
        if(valid(s)){sync();changed();}
      }
    };
    track(task());
  }
  function apply(s,profile){
    const old=s.profile;
    if(s.pending&&!s.saving&&s.pendingAt!==profile.revision){
      clearTimeout(s.timer);s.pending=null;notify('conflict');
    }
    s.profile=profile;
    if(profile.avatar!==old.avatar||profile.options.show!==old.options.show||profile.enabled!==old.enabled){
      s.failed=s.fallback=s.locked=false;
      if(!s.surface?.grant)release(s);
    }
    // Disabling a companion takes effect immediately for new calls and wake.
    // The server lets the existing conversation finish before retiring its worker.
    const grant=s.surface?.grant;
    const finishing=grant&&!profile.enabled&&profile.options.show&&!paused&&healthy&&valid(s)&&
      ['connecting','active'].includes(profile.call.phase);
    if((grant&&!same(profile,grant))||(!visible(s)&&!finishing))release(s);
    else if(s.surface&&(old.revision!==profile.revision||old.name!==profile.name))s.surface.update(current(s));
    ensure(s);
  }
  function reconcile(state){
    if(state.localRoot!==localRoot)throw fault('stale');
    offline=state.offline;healthy=true;
    const owned=new Set(state.companions.map(c=>c.id));
    for(const [id,s] of slots)if(!owned.has(id)){
      slots.delete(id);clearTimeout(s.timer);release(s);
    }
    for(const [index,p] of state.companions.entries()){
      if(!slots.has(p.id))slots.set(p.id,{index,profile:p});
      apply(slots.get(p.id),p);
    }
    sync();changed();
  }
  function refresh(){
    if(reading)return reading;
    if(closed)return Promise.resolve();
    const at=version;
    reading=client.send({action:'desktop-state'}).then(result=>{
      if(!closed&&at===version)reconcile(result);
    }).catch(e=>{
      if(!closed&&at===version){
        healthy=false;sync();
        for(const s of slots.values())release(s);
        changed();
      }
      throw e;
    }).finally(()=>{reading=null;});
    return reading;
  }
  function requireRevision(s,revision){
    requireState(s.profile.revision===revision&&!s.saving&&!s.pending,'conflict');
  }
  function save(s,patch,revision=s.profile.revision){
    requireState(valid(s)&&healthy,'offline');
    requireRevision(s,revision);
    requireState(!s.opening&&!(patch.show===false&&s.surface?.grant),'busy');
    const {id}=s.profile;
    version++;
    const job=client.send({action:'desktop-save',id,patch,revision}).then(result=>{
      if(valid(s)){
        if(s.pending)s.pendingAt=result.revision;
        apply(s,{...s.profile,...result});
      }
    }).catch(error=>{
      if(valid(s)){s.pending=null;s.surface?.update(s.profile.options);}
      throw error;
    }).finally(()=>{
      version++;s.saving=null;
      if(!valid(s))return;
      if(s.pending)schedule(s);
      sync();changed();
    });
    s.saving=job;
    if(patch.listen!==undefined||patch.show===false||patch.word!==undefined)sync();
    return track(job);
  }
  function schedule(s){
    clearTimeout(s.timer);
    if(!s.saving&&!s.opening)s.timer=setTimeout(()=>void flush(s).catch(e=>notify(e.code)),175);
  }
  function queue(s,patch){
    if(!valid(s))return Promise.reject(fault('stale'));
    if(!s.pending)s.pendingAt=s.profile.revision;
    s.pending={...s.pending,...patch};
    schedule(s);
    return Promise.resolve();
  }
  async function flush(s){
    // Moving an idle pet while its call is being prepared must not race the
    // reservation's revision check, or silently lose the drag on shutdown.
    if(s.pending&&s.opening)await s.opening.promise;
    if(s.saving)await s.saving;
    if(!s.pending||!valid(s))return;
    clearTimeout(s.timer);
    const patch=s.pending;s.pending=null;
    await save(s,patch,s.pendingAt);
  }
  function call(id,automatic=false,revision){return track(launch(id,automatic,revision));}
  async function launch(id,automatic,revision){
    const s=get(id),p=s.profile;
    requireRevision(s,revision??p.revision);
    requireState(!paused&&visible(s)&&p.callAvailable&&!s.opening&&!busy(p)&&!s.surface?.grant,'unavailable');
    requireState(!automatic||p.options.listen&&p.asr&&!hidden&&canListen(s),'forbidden');
    requireState(!rows().some(c=>busy(c)&&(c.call.desktop||automatic))&&![...slots.values()].some(t=>t.opening),'busy');
    const grant={id,owner:randomUUID(),wake:automatic,run:p.run};
    const opening=Promise.withResolvers();
    version++;s.opening=opening;sync();changed();
    const idle=s.surface;
    try{
      if(automatic)idle.command('wake');
      const connection=await client.send({action:'desktop-call',...grant,revision:p.revision});
      requireState(visible(s)&&!paused&&!opening.cancelled&&s.profile.run===grant.run&&connection.run===grant.run&&
        connection.owner===grant.owner&&(!automatic||canListen(s)&&s.surface===idle&&s.profile.options.listen&&s.profile.options.word===p.options.word),'stale');
      version++;
      release(s);s.failed=false;s.locked=false;
      s.profile={...s.profile,call:{...grant,phase:'ready',desktop:true}};
      const live=attach(s,connection,grant);
      await live.load();
      requireState(s.surface===live,'stale');
    }catch(error){
      if(s.surface?.grant===grant)release(s);
      await finish(grant);
      throw error;
    }finally{
      version++;s.opening=null;opening.resolve();
      if(valid(s)){
        if(s.pending)schedule(s);
        ensure(s);sync();changed();void refresh().catch(()=>{});
      }
    }
  }
  function menu(s){
    const {profile:p,surface:win}=s;
    const {id,name,options:o}=p;
    const check=(label,value,fn,enabled=true)=>({label,type:'checkbox',checked:!!value,enabled,click:item=>fn(item.checked)});
    const byId=fn=>()=>{if(valid(s)&&win===s.surface)void Promise.resolve().then(fn).catch(e=>notify(e.code));};
    const set=patch=>byId(()=>save(s,patch,p.revision))();
    const live=!!win?.grant,active=win?.state.mode==='active';
    const controls=active?[
      check('麦克风静音',win.state.muted,()=>win.command('mute')),
      check('显示字幕',win.state.captions,()=>win.command('captions')),
      {label:'字幕设置',submenu:win.captionMenu()},
      ...(win.state.camera?[{label:'关闭镜头',click:()=>win.command('stop-camera')}]:[]),
      ...(win.state.sharing?[{label:'停止共享',click:()=>win.command('stop-share')}]:[])
    ]:[];
    return [
      check('显示桌宠',o.show,on=>set({show:on}),p.enabled&&!live&&!s.opening),
      ...(live?[...controls,{label:active?'挂断电话':'取消通话',click:()=>win.end()}]:[
        {label:'和'+name+'通话',enabled:!!win&&p.callAvailable&&!busy(p)&&!s.opening,click:byId(()=>call(id,false,p.revision))},
        {label:'打个招呼',enabled:!!win,click:()=>win?.command('greet')}
      ]),
      {type:'separator'},
      check('保持置顶',o.top,on=>set({top:on})),
      check('半身形象',o.portrait,on=>set({portrait:on})),
      check('鼠标穿透',win?.locked,on=>{if(win&&win===s.surface){win.lock(on);s.locked=on;changed();}},!!win&&(!live||active)),
      {label:'形象不透明度',submenu:Array.from({length:9},(_,i)=>({
        label:20+10*i+'%',type:'radio',checked:o.opacity===20+10*i,click:()=>set({opacity:20+10*i})
      }))},
      {label:'恢复默认位置、大小和不透明度',click:()=>set(resetStage)},
      ...(o.listen?[{label:'关闭语音唤醒',click:()=>set({listen:false})}]:[]),
      {type:'separator'},{label:'打开 DragonBot',click:showPanel}
    ];
  }
  function inspect(id){
    const s=get(id),{options,revision,callAvailable,asr}=s.profile;
    const listening=canListen(s)&&s.profile.ready&&callAvailable&&asr;
    return {options,revision,callAvailable,asr,locked:!!s.surface?.locked,
      missing:s.fallback===true,failed:!!s.failed,
      microphone:!options.listen?{phase:'off'}:listening?microphone:{phase:'paused'},
      busy:!!(s.opening||s.saving||s.pending||busy(s.profile)||s.surface?.grant)};
  }
  async function handle(input,confirm){
    const {action,id,revision,patch}=panelUpdate(input),s=get(id);
    if(action==='read')return inspect(id);
    if(action==='save'||action==='reset'){
      requireRevision(s,revision);
      if(patch?.listen===true||patch?.word!==undefined&&s.profile.options.listen){
        requireState(!hidden&&await confirm(s.profile.name,patch.word??s.profile.options.word),'cancelled');
      }
      await save(s,action==='reset'?resetStage:patch,revision);
    }else if(action==='call')await call(id,false,revision);
    else if(action==='unlock'){s.locked=false;s.surface?.lock(false);changed();}
    else if(action==='greet')s.surface?.command('greet');
    return inspect(id);
  }
  function suspend(on){
    paused=on;
    if(on)for(const s of slots.values()){
      if(s.opening)s.opening.cancelled=true;
      if(s.surface?.grant)release(s);
    }
    sync();
    if(!on)void refresh().catch(()=>{});
  }
  async function close(){
    clearInterval(clock);
    // Closing a still-loading call window settles its navigation. Do it
    // before waiting for a drag queued behind that same launch.
    suspend(true);
    await Promise.allSettled([...slots.values()].map(flush));
    closed=true;version++;
    for(const s of slots.values()){clearTimeout(s.timer);release(s);}
    await wake.close();
    while(jobs.size)await Promise.allSettled([...jobs]);
  }
  return {handle,close,suspend,refresh,flush:()=>Promise.all([...slots.values()].map(flush)),async start(){
    await refresh();
    if(!closed)clock=setInterval(()=>void refresh().catch(()=>{}),1300);
  },get microphone(){return microphone;},get healthy(){return healthy;},
  get active(){return [...slots.values()].some(s=>s.surface?.grant||s.opening);},
  menuKey:()=>[...slots.values()].map(s=>[s.profile.id,s.instance,s.profile.revision,s.profile.run]),
  menu:()=>[...slots.values()].map(s=>({label:s.profile.name.replaceAll('&','&&'),submenu:menu(s)})),
  devices(){
    const item=(id,label)=>({label,type:'radio',checked:deviceId===id,click:()=>{deviceId=id;sync();changed();}});
    return [item('','系统默认'),...devices.map(d=>item(d.id,d.label.replaceAll('&','&&')))];
  }};
}
