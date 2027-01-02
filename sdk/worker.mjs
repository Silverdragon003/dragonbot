// Private, point-to-point protocol. The supervisor binds one stdio pair to
// one companion and one run. Never select a destination supplied by a packet.
export const workerVersion=1;
export const commandLimit=100_000;
export const eventLimit=8_000_000;
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const exists=value=>value!==undefined;
const text=(value,size)=>typeof value==='string'&&value.length>0&&value.length<=size&&value.isWellFormed();
const bool=value=>typeof value==='boolean';
const sequence=value=>Number.isSafeInteger(value)&&value>0;
const envelope=item=>object(item)&&item.v===workerVersion;
const voiceId=id=>typeof id==='string'&&/^[a-z][a-z0-9_-]{0,30}$/.test(id);
const action=(item,names)=>names.includes(item.action);
const requestTypes=Object.freeze({
  activity:'controlResult',retire:'controlResult',qqConnection:'controlResult',
  preference:'controlResult',call:'controlResult',bili:'controlResult',
  avatarStudio:'controlResult',phoneTunnel:'controlResult',memory:'memoryResult',
  nativeVoice:'nativeResult',import:'importResult',export:'importResult',audition:'auditionResult'
});
const responses=new Set(Object.values(requestTypes));
export function resultFor(type){
  return typeof type==='string'&&Object.hasOwn(requestTypes,type)?requestTypes[type]:undefined;
}
export const isResult=type=>responses.has(type);

// Packet shape and routing belong here. The profile, vault, media and file
// adapters still validate domain-specific data before acting on it.
export function validStartup(item){
  if(!envelope(item)||exists(item.type)||exists(item.request))return false;
  if(item.scanOnly===true)return Object.keys(item).every(k=>k==='v'||k==='scanOnly');
  for(const key of ['scanOnly','scan','offlineOnly','rehearsal','testOnce','liveOnce','confirmBinding']){
    if(exists(item[key])&&!bool(item[key]))return false;
  }
  if(exists(item.profile)&&!object(item.profile))return false;
  if(exists(item.plugins)&&(!object(item.plugins)||!Object.values(item.plugins).every(bool)))return false;
  if(item.login!=null&&!object(item.login))return false;
  if(item.offlineOnly&&(item.scan||item.testOnce||item.liveOnce||item.login&&item.login.paused!==true||
      item.login?.appSecret||item.openaiKey||item.deepseekKey||item.customKey||item.speechSession))return false;
  return true;
}

export function validCommand(item){
  if(!envelope(item)||!text(item.type,40))return false;
  const {type,request}=item;
  if(exists(request)&&!sequence(request))return false;
  switch(type){
    case 'audition':
      if(item.cancel===true)return sequence(item.target)&&Object.keys(item).every(k=>['v','type','cancel','target'].includes(k));
      break;
    case 'nativeVoice':if(item.action==='cancel')return !exists(request);break;
    case 'selectBot':return !exists(request)&&text(item.appId,128);
    case 'confirmBinding':return !exists(request)&&bool(item.accepted);
    case 'refreshVoices':return !exists(request)&&(!exists(item.removed)||voiceId(item.removed));
    case 'refreshRvc':return !exists(request);
  }
  if(!sequence(request))return false;
  switch(type){
    case 'activity':case 'retire':case 'avatarStudio':return true;
    case 'qqConnection':return bool(item.enabled);
    case 'preference':return text(item.name,80)&&Object.hasOwn(item,'value');
    case 'memory':return !exists(item.kind)&&['notes','turns','summaries','followUps'].includes(item.section)&&
      (action(item,['list','save','add','delete'])||item.section==='followUps'&&item.action==='complete');
    case 'call':return action(item,['new','end','desktop-voice','desktop-video','desktop-wake','desktop-pet'])&&
      (!exists(item.owner)||typeof item.owner==='string'&&/^[a-f0-9-]{36}$/.test(item.owner));
    case 'bili':return action(item,['login','cancel','logout','resume']);
    case 'import':case 'export':return action(item,['apply','preview'])&&
      (item.kind==='memory'||type==='import'&&['voice','voiceEdit'].includes(item.kind));
    case 'audition':return voiceId(item.voiceId)&&
      Object.keys(item).every(k=>['v','type','request','voiceId',exists(item.mode)?'mode':'language'].includes(k))&&
      (exists(item.mode)?['reference','native','vc'].includes(item.mode):['ja','zh'].includes(item.language));
    case 'phoneTunnel':return action(item,['read','clear','save','test','cancel']);
    case 'nativeVoice':return action(item,['create','link','save','preview','remove','detail']);
    default:return false;
  }
}

const signals=new Set([
  'failed','invalidProfile','noKey','badVault','memoryError','badScan','speechHost','qr','refresh','chooseBot',
  'binding','vault','blocked','retry','disconnected','badLogin','connecting','paused','callMenu','voiceMenu',
  'rvcMenu','nativeMenu','nativeProgress','phoneTunnel','avatarStudio','sources','liveDelivery','qqSpeech',
  'biliState','inviteDeclined','desktopDeclined','preferenceError'
]);
export function validEvent(item){
  if(!envelope(item)||!text(item.type,64))return false;
  if(isResult(item.type))return sequence(item.request)&&text(item.result,128);
  if(item.type==='workerReady')return bool(item.offline);
  if(item.type==='liveStatus')return text(item.phase,64)&&(!exists(item.callRun)||text(item.callRun,128));
  if(item.type==='nativeProgress')return sequence(item.request)&&text(item.stage,64);
  if(item.type==='voiceMenu'&&exists(item.removed)&&!voiceId(item.removed))return false;
  // Status names may come from optional discovery activities. Their data
  // is reduced to known scalar fields by the supervisor before publication.
  return signals.has(item.type)||text(item.qqState,32)&&Number.isSafeInteger(item.calls)&&item.calls>=0;
}

// Never let a valid acknowledgement for one operation resolve a different
// operation (for example, a late memory result in place of an audio preview).
export function matchesResult(expected,packet){
  return isResult(expected)&&validEvent(packet)&&(packet.type===expected||
    packet.type==='controlResult'&&['invalid','protocol','unavailable'].includes(packet.result));
}

// Requests are assigned in write order. One reader per private pipe allows
// concurrent operations to finish in either order while rejecting replays.
export function createCommandReader(){
  let last=0;
  return item=>{
    if(!validCommand(item))return false;
    if(!exists(item.request))return true;
    if(item.request<=last)return false;
    last=item.request;
    return true;
  };
}
