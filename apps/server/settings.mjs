import {createHash,randomUUID} from 'node:crypto';
import {callRanges} from '../../providers/realtime/call-options.mjs';
import {qwenAsr,senseAsr} from '../../providers/asr/local-asr.mjs';
import {designSpec,parseTuning,knownVoice} from '../../providers/realtime/native-voice.mjs';
import {phoneOrigin,validTunnelToken} from '../call/phone-tunnel.mjs';
import {modelFor,modelsByLanguage,ttsSettings} from '../../providers/tts/tts-models.mjs';
import {voiceStyleFields} from '../../providers/tts/voice-styles.mjs';
import {withManagedUpload} from '../../platform/imports.mjs';
import {modelId} from '../../providers/profile.mjs';
import {looksSecret} from '../../core/memory/guards.mjs';
import {fault} from './worker.mjs';
import {componentReport} from '../../platform/runtime/report.mjs';

const bools=['multiReply','proactive','browsePreference','qqVoice','qqVoiceResident','qqVoiceCaption',
  'callTiming','audioStreaming','topicsEnabled','topicIdeas'];
const biliSwitches=['biliEnabled','biliSharing','biliReplies','biliComments'];
const ongoing=['opening','ready','connecting','active'];
const voiceId=id=>typeof id==='string'&&/^[a-z][a-z0-9_-]{0,30}$/.test(id);
const clean=(s,max=240)=>typeof s==='string'&&s.length<=max&&s.isWellFormed()&&!/[\x00-\x1f]/.test(s)&&!looksSecret(s);
const label=s=>clean(s)&&!/[\\/]/.test(s);
const personalKey=key=>typeof key==='string'&&/^v[a-f0-9]{16}$/.test(key);
const nativeKey=key=>personalKey(key)||voiceId(key)&&knownVoice(key);
const nativeLabel=s=>label(s)&&!/voice[_-][a-z0-9_-]{8,}/i.test(s);
const caption=id=>modelId(id)&&!/(?:^|:)\/|(?:^|\/)\.\.(?:$|\/)/.test(id)&&!looksSecret(id);
const list=v=>Array.isArray(v)?v:[];
const options=values=>Object.entries(values).map(([id,name])=>({id,name}));
const pick=(o,keys)=>Object.fromEntries(keys.filter(k=>Object.hasOwn(o,k)).map(k=>[k,o[k]]));
const scalar=(o,keys)=>pick(o,keys.filter(k=>['boolean','string','number'].includes(typeof o[k])));
const result=o=>typeof o?.result==='string'&&/^[a-zA-Z][a-zA-Z0-9-]{0,45}$/.test(o.result)?o.result:'failed';
function need(ok,reason='invalid'){if(!ok)throw fault(reason);}
function shape(params,keys){
  need(params&&typeof params==='object'&&[Object.prototype,null].includes(Object.getPrototypeOf(params))&&
    (!keys||Object.keys(params).every(key=>keys.includes(key))));
}
function localUrl(value){
  return typeof value==='string'&&/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/#[a-f0-9]{48}$/.test(value)&&
    Number(value.split(':')[2].split('/')[0])<=65535;
}
function phoneUrl(value){
  if(typeof value!=='string'||value.length>384)return false;
  const match=/^https:\/\/([a-z0-9.-]+)\/(?:call\/[a-f0-9]{16}\/)?#[a-f0-9]{48}$/.exec(value);
  return !!match&&(!!phoneOrigin(match[1])||/^[a-z0-9-]{1,63}\.trycloudflare\.com$/.test(match[1]));
}
function matrix(value){
  if(Array.isArray(value)&&value.length&&value.length<=177&&
    value.every(line=>typeof line==='string'&&line.length===value.length&&/^[01]+$/.test(line)))return [...value];
}
function catalog(items,remote){
  return list(items).filter(v=>voiceId(v?.id)&&!v.hidden&&label(v.name)&&[undefined,'both','zh','ja'].includes(v.language)).map(item=>{
    const {id,name,language='both'}=item;
    const clip=item.language==='both'?{...item,language:undefined}:item;
    const ttsModels={};
    for(const lang of ['zh','ja']){
      const engine=modelFor(clip,lang);
      if(engine)ttsModels[lang]=engine;
    }
    const out={id,name,language,ttsModels};
    if(remote)return out;
    for(const k of ['imported','bundled','legacy'])if(typeof item[k]==='boolean')out[k]=item[k];
    if(label(item.originalName))out.originalName=item.originalName;
    for(const k of ['refText','suggestedText'])if(clean(item[k],1000))out[k]=item[k];
    for(const k of ['voiceStyles','presetStyles']){
      if(!item[k])continue;
      try{out[k]=voiceStyleFields(item[k],ttsModels,{retain:true}).voiceStyles;}catch{}
    }
    return out;
  });
}
function metadata(menus,remote){
  const menu=menus.voice??{},enabled=menu.engines??{};
  const engines={models:{}};
  for(const k of ['zh','ja','asr','qwenAsr'])engines[k]=enabled[k]===true;
  for(const engine of Object.values(modelsByLanguage).flat())engines.models[engine]=enabled.models?.[engine]===true;
  const voices=catalog(menu.voices,remote);
  const captionModels=list(menu.captionModels).filter(c=>caption(c?.id)&&clean(c?.name))
    .map(({id,name,hint})=>({id,name,...(label(hint)&&{hint})}));
  // Return only local handles and display labels, never project voice IDs or
  // design records. Old user-defined names can contain paths or IDs. Keep
  // such voices removable under a neutral label.
  const choices=list(menus.native?.choices).filter(c=>nativeKey(c?.key)&&(personalKey(c.key)||nativeLabel(c.name)))
    .map(({key,name,group,hasSample},index)=>({id:key,key,name:nativeLabel(name)?name:'项目声线 '+(index+1),
      ...(!remote&&typeof hasSample==='boolean'&&!personalKey(key)&&{hasSample}),
      ...(nativeLabel(group)&&{group})}));
  const native={choices};
  if(remote)return {voices,engines,captionModels,native};
  native.tuning=parseTuning(menus.native?.tuning);
  const summary=items=>list(items).filter(c=>voiceId(c?.id)&&label(c.name)).map(({id,name})=>({id,name}));
  const rvc={models:summary(menu.rvc?.models),indices:summary(menu.rvc?.indices)};
  const phone=scalar(menus.phone??{},['result','mode','port','external','hasToken']);
  const hostname=menus.phone?.hostname;
  if(hostname===''||phoneOrigin(hostname))phone.hostname=hostname;
  const bili=scalar(menus.bili??{},['phase','signed','paused','replyCount','commentCount']);
  if(label(menus.bili?.name))bili.name=menus.bili.name;
  if(bili.phase==='qr')bili.matrix=matrix(menus.bili.matrix);
  return {voices,engines,captionModels,native,rvc,phone,bili,
    voiceRevision:clean(menu.voiceRevision)?menu.voiceRevision:''};
}
function controls(stats,menu,remote){
  const {voices,engines,captionModels,native,rvc}=menu;
  const local=stats.localAsr===true,subscribed=stats.callSource==='subscription';
  const live=!local&&!subscribed;
  const ranges={...callRanges};
  if(live)for(const name of Object.keys(ranges))if(name.startsWith('sight'))delete ranges[name];
  if(!local)delete ranges.asrPauseMs;
  const choices={
    searchEngine:options({Exa:'Exa',...(stats.chatSource==='api'&&{OpenAI:'OpenAI'})}),
    webMode:options({auto:'自动',manual:'手动',off:'关闭'}),
    qqVoiceLanguage:options({zh:'中文',ja:'日语'}),
    callSound:options({zh:'中文',ja:'日语',...(!local&&{native:subscribed?'订阅原声':'原生'}),...(live&&{vc:'变声'})})
  };
  for(const [key,language] of [['ttsZh','zh'],['ttsJa','ja']]){
    choices[key]=voices.filter(v=>v.ttsModels[language]).map(({id,name})=>({id,name}));
    choices[language==='zh'?'qqTtsZh':'qqTtsJa']=[{id:'@call',name:'跟随通话'},...choices[key]];
  }
  if(local){
    choices.asrModel=[{id:senseAsr,name:'SenseVoice',disabled:!engines.asr},
      {id:qwenAsr,name:'Qwen3-ASR 0.6B INT8',disabled:!engines.qwenAsr}];
    if(stats.asrModel===senseAsr)choices.senseLanguage=options({zh:'中文',auto:'自动'});
  }else choices.captionModel=captionModels;
  if(live)choices.voiceChoice=native.choices;
  if(!remote){
    choices.cameraMode=options({on:'接通时开启',invite:'仅视频邀请',off:'关闭'});
    choices.autoRecord=options({off:'关闭',audio:'只录声音',video:'录通话视频'});
    if(live&&rvc?.models.length){
      choices.rvcModel=rvc.models;
      choices.rvcIndex=[{id:'none',name:'不使用索引'},...rvc.indices];
      ranges.rvcPitch={min:-24,max:24,unit:'半音'};ranges.rvcIndexRate={min:0,max:100,unit:'%'};
    }
  }
  const preferences={};
  for(const name of [...bools,...(!remote?biliSwitches:[]),...(local?['modelStreaming']:[])])
    if(typeof stats[name]==='boolean')preferences[name]=stats[name];
  for(const name of Object.keys(ranges))if(Number.isFinite(stats[name]))preferences[name]=stats[name];
  for(const name of Object.keys(choices)){
    const value=stats[name];
    if(['ttsJa','ttsZh','qqTtsJa','qqTtsZh'].includes(name)&&typeof value==='string'){
      // A worker can report its old selection before it sees the shared library change.
      preferences[name]=choices[name].some(v=>v.id===value)?value:'';
    }else if(name==='captionModel'?caption(value):name==='voiceChoice'?nativeKey(value):label(value))preferences[name]=value;
  }
  return {preferences,choices,ranges};
}
function nativeEdit(p){
  const {action}=p;
  if(action==='save'){
    shape(p,['action','tuning','revision']);
    const tuning=parseTuning(p.tuning);
    need(tuning);
    return {action,tuning};
  }
  if(action==='link'){
    shape(p,['action','revision','name','voiceId','confirmed']);
    const spec=designSpec(p);
    need(p.confirmed===true&&spec&&nativeLabel(spec.name)&&!looksSecret(spec.id));
    return {action,name:spec.name,voiceId:spec.id,confirmed:true};
  }
  shape(p,['action','revision','choice','confirmed']);
  need(action==='remove'&&p.confirmed===true&&personalKey(p.choice));
  return {action,choice:p.choice};
}
function checkPreference({preferences,choices,ranges},params){
  shape(params,['name','value','revision']);
  const {name,value}=params;
  need(typeof name==='string'&&Object.hasOwn(preferences,name));
  if(Object.hasOwn(ranges,name)){
    const {min,max,decimals=0}=ranges[name];
    need(Number.isFinite(value)&&value>=min&&value<=max&&Number.isSafeInteger(value*10**decimals));
  }else if(Object.hasOwn(choices,name)){
    need(choices[name].some(x=>x.id===value&&!x.disabled));
  }else need(typeof value==='boolean');
}

const writeVoice=['name','language','ttsModels','refText','voiceStyles'];
function validateVoice(p){
  need(clean(p.name,80)&&['zh','ja','both'].includes(p.language));
  try{ttsSettings(p,p.language);}catch{throw fault('invalid');}
}
function asBase64(value,limit){
  need(typeof value==='string'&&value.length>0&&value.length<=4*Math.ceil(limit/3));
  const bytes=Buffer.from(value,'base64');
  need(bytes.length>0&&bytes.length<=limit&&bytes.toString('base64')===value);
  return bytes;
}
function exportResult(reply){
  const out={result:result(reply)};
  if(out.result==='ok'){
    asBase64(reply.payload,4*1024*1024);
    out.payload=reply.payload;
  }
  if(out.result==='preview'){
    out.counts=scalar(reply.counts??{},['notes','turns','digest','callSummary','skipped']);
    out.revision=reply.revision;
  }
  return out;
}
function importResult(reply){
  const out={result:result(reply),...scalar(reply,['id','name','sample','suggestedText','revision','longNoteCount','noteNumber','lineNumber'])};
  if(reply.counts)out.counts=scalar(reply.counts,['notes','turns','summaries','duplicates','skipped','kept','pinned']);
  if(reply.info)out.info=scalar(reply.info,['seconds','rate','channels','bits']);
  if(reply.longNotes)out.longNotes=list(reply.longNotes).slice(0,3).map(item=>scalar(item,['noteNumber','lineNumber']));
  return out;
}
async function transfer({root,service},id,p,voice){
  const step=p.step;
  need(['preview','apply'].includes(step));
  if(step==='apply'||p.revision!==undefined)need(typeof p.revision==='string'&&/^[a-f0-9]{64}$/.test(p.revision));
  if(!voice&&p.action==='export'){
    shape(p,['action','step','revision','sections']);
    if(step==='apply'||p.sections!==undefined)need(Array.isArray(p.sections)&&p.sections.length>0&&p.sections.length<=4&&
      new Set(p.sections).size===p.sections.length&&p.sections.every(x=>['notes','turns','digest','callSummary'].includes(x)));
    const reply=await service.command(id,{type:'export',kind:'memory',action:step,revision:p.revision,sections:p.sections});
    return exportResult(reply);
  }
  shape(p,['step','payload','revision',...(voice?writeVoice:['action','format'])]);
  if(voice&&step==='apply')validateVoice(p);
  const format=voice?'wav':p.format??'json';
  need(voice||['json','txt','md'].includes(format));
  const bytes=asBase64(p.payload,(voice?32:4)*1024*1024);
  try{
    const reply=await withManagedUpload(root,bytes,'.'+format,file=>service.command(id,{
      type:'import',kind:voice?'voice':'memory',action:step,file,revision:p.revision,
      ...(voice&&step==='apply'?pick(p,writeVoice):{})
    },{timeout:60000}));
    return importResult(reply);
  }finally{bytes.fill(0);}
}
async function memory(host,id,p,remote){
  if(['export','import'].includes(p.action)){
    need(!remote,'forbidden');
    return transfer(host,id,p,false);
  }
  const {section,action}=p;
  need(['notes','turns','summaries','followUps'].includes(section));
  need(['list','add','save','delete'].includes(action)||section==='followUps'&&action==='complete');
  if(action==='add')need(['notes','followUps'].includes(section));
  const keys=['action','section','page','query'];
  if(action!=='list')keys.push('id','revision');
  if(action==='save'||action==='add'){
    if(section==='turns')keys.push('user','assistant');else keys.push('text');
    if(section==='notes')keys.push('pinned');
    if(section==='followUps')keys.push('at');
  }
  shape(p,keys);
  need(Object.values(p).every(value=>['string','boolean','number'].includes(typeof value)));
  const reply=await host.service.command(id,{type:'memory',...pick(p,keys)});
  if(reply.result!=='ok')return {result:result(reply)};
  const rowKeys=section==='turns'?['id','user','assistant']:section==='notes'?['id','text','pinned']:
    section==='followUps'?['id','text','at']:['id','text','turns','passes','at'];
  return {result:'ok',section,...scalar(reply,['revision','total','filtered','pages','page','selected']),
    items:list(reply.items).slice(0,6).map(row=>scalar(row,rowKeys))};
}
function tunnel(p){
  const editing=p.action==='save';
  need(['read','clear','save','test','cancel'].includes(p.action));
  shape(p,editing?['action','mode','hostname','port','external','token']:['action']);
  if(editing){
    need(['quick','fixed'].includes(p.mode));
    if(p.mode==='quick')return {action:'save',mode:'quick'};
    need(phoneOrigin(p.hostname)&&Number.isInteger(p.port)&&p.port>=1024&&p.port<=65535&&p.port!==5200);
    need(typeof p.external==='boolean'&&(!p.token||validTunnelToken(p.token)));
    return {...p,token:p.external?'':p.token||''};
  }
  return {action:p.action};
}

// The router authenticates and authorizes the device. Its identity never
// comes from JSON parameters. Workers still verify the per-invitation grant
// against the live call, closing the race with a subsequent QQ invitation.
export function createSettings(host){
  const {service}=host;
  const invites=new Map(),writing=new Set(),launching=new Set();
  const trials=new Map(),cancelled=new Map();
  // Two successful token replacements can produce identical public menus.
  // Invalidate old local forms without ever reading or hashing a credential.
  const localChanges=new Map();
  // Each worker has its own queue, but all of them share a single library
  // on disk. Revisions detect stale forms. This gate prevents two different
  // workers from both reading the old revision before either writes.
  let editingLibrary=false;
  async function editLibrary(task){
    need(!editingLibrary,'busy');
    editingLibrary=true;
    try{return await task();}finally{editingLibrary=false;}
  }
  function owns(id,deviceId,status,connection){
    const grant=invites.get(id);
    return !!grant&&grant.deviceId===deviceId&&grant.worker===status.run&&grant.token===connection.callRun&&
      !connection.desktop&&ongoing.includes(connection.phase);
  }
  function callInfo(id,ctx,status=service.status(id),menus=service.menus(id)){
    const connection=menus.connection??status.call??{};
    const state={phase:[...ongoing,'expired','failed','ended'].includes(connection.phase)?connection.phase:'idle'};
    for(const k of ['desktop','video','wake','pet','portUnavailable'])if(typeof connection[k]==='boolean')state[k]=connection[k];
    if(Number.isSafeInteger(connection.expiresAt))state.expiresAt=connection.expiresAt;
    if(['testing','settings','connector','occupied','route'].includes(connection.phoneIssue))state.phoneIssue=connection.phoneIssue;
    if(ctx.remote){
      state.owned=owns(id,ctx.deviceId,status,connection);
      if(!state.owned)return state;
    }
    if(state.phase==='ready'&&Number.isSafeInteger(state.expiresAt)&&state.expiresAt>Date.now()){
      if(!connection.desktop){
        state.matrix=matrix(connection.matrix);
        if(phoneUrl(connection.phoneUrl))state.phoneUrl=connection.phoneUrl;
      }
      else if(!ctx.remote&&!connection.pet&&!connection.wake&&localUrl(connection.localUrl))state.localUrl=connection.localUrl;
    }
    return state;
  }
  function view(id,ctx={}){
    const status=service.status(id),menus=service.menus(id);
    const info=metadata(menus,ctx.remote);
    const form=controls(status.stats??{},info,ctx.remote);
    const local=ctx.remote?null:[info.native.tuning,localChanges.get(id),
      pick(info.phone,['mode','hostname','port','external','hasToken'])];
    const revision=createHash('sha256').update(JSON.stringify([id,status.run,form.preferences,form.choices,
      menus.voice?.voiceRevision,local])).digest('hex');
    return {revision,...form,...info,call:callInfo(id,ctx,status,menus),
      ...(!ctx.remote&&{components:componentReport(status,menus.voice?.engines)})};
  }
  async function write(id,ctx,revision,task){
    need(!writing.has(id),'busy');
    const state=view(id,ctx);
    need(revision===state.revision,'conflict');
    writing.add(id);
    try{return await task(state);}finally{writing.delete(id);}
  }
  function stopTrial(id){
    const task=trials.get(id);
    trials.delete(id);
    task?.controller.abort();
  }
  async function audition(id,p,ctx){
    const {trialId,voiceId:idOfVoice,mode,language}=p;
    if(trialId!==undefined||p.cancel===true)
      need(typeof trialId==='string'&&/^[a-zA-Z0-9_-]{8,96}$/.test(trialId));
    const key=JSON.stringify([id,ctx.deviceId,trialId]);
    if(p.cancel===true){
      shape(p,['cancel','trialId']);
      if(trials.get(id)?.key===key)stopTrial(id);
      // A page can unmount before its earlier POST reaches the server.
      // Remember only this device's short-lived, single-use trial ID.
      else{
        if(cancelled.size>=128)cancelled.delete(cancelled.keys().next().value);
        cancelled.set(key,Date.now()+125000);
      }
      return {result:'ok'};
    }
    shape(p,['trialId','voiceId',mode===undefined?'language':'mode']);
    need(voiceId(idOfVoice));
    if(cancelled.get(key)>Date.now())throw fault('cancelled');
    const status=service.status(id),state=view(id);
    need(status.running&&status.phase==='running','offline');
    need(!launching.has(id)&&!host.desktopOpening?.has(id)&&!ongoing.includes(status.call?.phase)&&
      !ongoing.includes(state.call.phase),'calling');
    need(!trials.has(id),'busy');
    if(mode===undefined||mode==='reference'){
      const voice=state.voices.find(v=>v.id===idOfVoice);
      need(voice&&(mode==='reference'||['zh','ja'].includes(language)&&voice.ttsModels[language]));
    }else{
      need(['native','vc'].includes(mode));
      const {stats}=status;
      need(stats?.callSource==='api'&&stats.localAsr===false,'unavailable');
      need(state.preferences.voiceChoice===idOfVoice&&state.native.choices.some(v=>v.id===idOfVoice&&v.hasSample),'noVoice');
      if(mode==='vc')need(stats.rvcReady===true,'noModel');
    }
    if(!mode||mode==='vc')need(!status.offline&&!host.offline,'unavailable');
    const task={key,controller:new AbortController()};
    trials.set(id,task);
    try{
      const msg={type:'audition',voiceId:idOfVoice,...(mode?{mode}:{language})};
      const reply=await service.command(id,msg,{timeout:125000,signal:task.controller.signal});
      need(!task.controller.signal.aborted&&!ongoing.includes(service.status(id).call?.phase),'cancelled');
      if(reply.result!=='ok')return {result:result(reply)};
      const wav=asBase64(reply.sound,5*1024*1024);
      need(wav.length>=44&&wav.toString('latin1',0,4)==='RIFF'&&wav.toString('latin1',8,12)==='WAVE'&&
        wav.readUInt32LE(4)===wav.length-8&&Number.isFinite(reply.duration)&&reply.duration>0&&reply.duration<=60000,'failed');
      return {result:'ok',sound:reply.sound,duration:reply.duration};
    }finally{if(trials.get(id)===task)trials.delete(id);}
  }
  async function call(id,p,ctx){
    shape(p,['action']);
    const {action}=p;
    // A pet session has an additional local device grant. It can only be
    // acquired through the authenticated desktop control pipe.
    need(!['desktop-pet','desktop-wake'].includes(action),'forbidden');
    need(['new','end','desktop-voice','desktop-video'].includes(action));
    if(action!=='end')need(!launching.has(id),'busy');
    const status=service.status(id);
    let grant;
    if(ctx.remote){
      need(['new','end'].includes(action)&&typeof ctx.deviceId==='string'&&ctx.deviceId,'forbidden');
      if(action==='end'){
        need(owns(id,ctx.deviceId,status,service.menus(id).connection??{}),'forbidden');
        grant=invites.get(id);
      }else{
        grant={worker:status.run,deviceId:ctx.deviceId,token:randomUUID()};
      }
    }
    const opens=host.desktopOpening,desktop=action.startsWith('desktop-');
    if(action==='end'&&!ctx.remote){
      const c=service.menus(id).connection??status.call;
      need(!c?.pet&&!c?.wake&&typeof opens?.get(id)!=='string','forbidden');
    }
    if(action!=='end'){
      need(!ongoing.includes(status.call?.phase)&&!opens?.has(id)&&(!desktop||!opens?.size),'busy');
      // The shared opening gate covers the gap before liveStatus arrives.
      // After that, every desktop window still uses the same loopback port.
      if(desktop)need(!service.list?.().some(s=>s.call?.desktop&&ongoing.includes(s.call.phase)),'busy');
      if(grant)invites.set(id,grant);
      if(desktop)opens?.set(id,{pet:false});
      launching.add(id);
      stopTrial(id);
    }
    try{
      const reply=await service.command(id,{type:'call',action,...(grant&&{owner:grant.token})},{timeout:155000});
      const state=callInfo(id,ctx);
      if(action==='end'&&reply.result==='ok'&&invites.get(id)===grant)invites.delete(id);
      return {result:result(reply),...state};
    }finally{if(action!=='end')launching.delete(id);if(desktop)opens?.delete(id);}
  }
  async function run(id,action,p={},ctx={}){
    shape(p);
    if(action==='memory')return memory(host,id,p,ctx.remote);
    if(action==='call')return call(id,p,ctx);
    if(action==='preference'){
      if(ctx.remote)need(![...biliSwitches,'cameraMode','autoRecord','rvcModel','rvcPitch','rvcIndex','rvcIndexRate'].includes(p.name),'forbidden');
      if(['ttsJa','ttsZh','qqTtsJa','qqTtsZh'].includes(p.name))need(!editingLibrary,'busy');
      return write(id,ctx,p.revision,async state=>{
        checkPreference(state,p);
        const reply=await service.command(id,{type:'preference',name:p.name,value:p.value});
        return {result:result(reply),...view(id,ctx)};
      });
    }
    need(!ctx.remote,'forbidden');
    if(action==='voiceImport')return p.step==='apply'?editLibrary(()=>transfer(host,id,p,true)):transfer(host,id,p,true);
    if(action==='voiceEdit'){
      const {operation,voiceId:idOfVoice,revision}=p;
      need(['update','rename','remove'].includes(operation)&&voiceId(idOfVoice));
      shape(p,['voiceId','operation','revision',...(operation==='update'?writeVoice:operation==='rename'?['name']:[])]);
      if(operation==='update')validateVoice(p);
      if(operation==='rename')need(clean(p.name,80));
      const state=view(id);
      need(revision&&revision===state.voiceRevision,'conflict');
      need(state.voices.some(v=>v.id===idOfVoice));
      const reply=await editLibrary(()=>service.command(id,{type:'import',kind:'voiceEdit',action:'apply',...p}));
      return {result:result(reply),...view(id)};
    }
    if(action==='audition')return audition(id,p,ctx);
    if(action==='avatarStudio'){
      shape(p,[]);
      const reply=await service.command(id,{type:'avatarStudio'});
      const url=service.menus(id).studio;
      return reply.result==='ok'&&localUrl(url)?{result:'ok',localUrl:url}:{result:'unavailable'};
    }
    if(action==='phoneTunnel'){
      const editing=p.action==='save'||p.action==='clear';
      const {revision,...payload}=p;
      const params=tunnel(editing?payload:p);
      const send=async()=>{
        const reply=await service.command(id,{type:'phoneTunnel',...params},{timeout:125000});
        const {phone}=view(id);
        const outcome=reply.result==='ok'?result(phone):result(reply);
        if(editing&&['saved','cleared'].includes(outcome))localChanges.set(id,randomUUID());
        return {result:outcome,phone};
      };
      return editing?write(id,ctx,revision,send):send();
    }
    if(action==='bili'){
      shape(p,['action']);
      need(['login','cancel','logout','resume'].includes(p.action));
      const reply=await service.command(id,{type:'bili',action:p.action});
      return {result:result(reply),bili:view(id).bili};
    }
    if(action==='nativeVoice'){
      const edit=nativeEdit(p);
      return write(id,ctx,p.revision,async state=>{
        const {running,phase,offline,stats,call}=service.status(id);
        need(running&&phase==='running'&&!offline&&!host.offline&&stats?.callAvailable===true&&
          stats.callSource==='api'&&stats.localAsr===false,'unavailable');
        // A saved route can be awaiting an idle worker restart.
        const profile=host.profiles?.get(id);
        if(profile)need(profile.enabled&&profile.hasOpenAI&&profile.callSource==='api'&&!profile.localAsr,'unavailable');
        if(edit.action!=='save')need(!launching.has(id)&&!host.desktopOpening?.has(id)&&
          !ongoing.includes(call?.phase)&&!ongoing.includes(state.call.phase),'calling');
        if(edit.action==='remove')need(state.native.choices.some(v=>v.id===edit.choice),'conflict');
        const reply=await service.command(id,{type:'nativeVoice',...edit});
        if(reply.result==='changed')throw fault('conflict');
        if(reply.result==='ok')localChanges.set(id,randomUUID());
        return {result:result(reply),native:view(id).native};
      });
    }
    throw fault('invalid');
  }
  function close(){
    for(const id of trials.keys())stopTrial(id);
    cancelled.clear();
  }
  return Object.freeze({view,run,close});
}
