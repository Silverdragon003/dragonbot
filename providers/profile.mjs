import {join} from 'node:path';
import {limits} from '../core/memory/context.mjs';
import {looksSecret} from '../core/memory/guards.mjs';
import {validWindow,subscriptionBudget,subscriptionEfforts,apiEfforts} from './subscription/options.mjs';

export const primary='astra';
export const defaultModel='gpt-6.3-astra';
export const officialEndpoint='https://api.openai.com/v1';
export const deepseekEndpoint='https://api.deepseek.com';
export const flash='deepseek-flash';
export const deepseekWindow=1048576;
export const deepseekModels=[flash,'deepseek-v4-pro'];
const deepseekEfforts=['none','low','high','max'];
const idPattern=/^[a-f0-9]{32}$/;
const plain=(value,max)=>typeof value==='string'&&value.length<=max&&value.isWellFormed()&&
  !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)&&!looksSecret(value);
export const modelId=value=>plain(value,180)&&/^[\p{L}\p{N}_.:@/+~-]+$/u.test(value);
export function profileDir(base,id){
  if(id===primary)return base;
  if(typeof id!=='string'||!idPattern.test(id))throw Error('profile id');
  return join(base,'companions',id);
}
export function endpointOf(protocol,value){
  if(protocol==='openai')return officialEndpoint;
  if(protocol==='deepseek')return deepseekEndpoint;
  if(!['responses','chat'].includes(protocol)||typeof value!=='string'||value.length>512||
    !/^https?:\/\/[^/]/i.test(value)||/[\s\\?#@]/.test(value)||looksSecret(value))throw Error('endpoint');
  const url=new URL(value);
  if(url.username||url.password||url.protocol!=='https:'&&
    !(url.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(url.hostname)))throw Error('endpoint');
  const path=url.pathname.replace(/\/+$/,'').replace(/\/(?:chat\/completions|responses|models)$/i,'');
  return url.origin+(path||'/v1');
}
// This public description never carries credentials. Every QQ bridge is a
// separate process and reads one profile exactly once, before going online.
export function parseCompanion(settings={}){
  const {id=primary,name='Astra',personality='',voiceStyle='',window=0,avatar='',
    protocol=settings.chatSource==='deepseek'?'deepseek':'openai',
    chatSource=protocol==='deepseek'?'deepseek':protocol==='openai'?'api':'custom',
    model=chatSource==='deepseek'?flash:defaultModel,callSource=chatSource==='deepseek'?'deepseek':'api',
    localAsr=callSource==='deepseek'||callSource==='custom',
    // Before the third selector existed, Live API delegated to the chat
    // transport and Live subscription delegated to the subscription.
    auxSource=callSource==='api'?chatSource:callSource,
    subscriptionChatModel='',subscriptionCallModel='',subscriptionWindow=0,
    subscriptionChatEffort='low',subscriptionCallEffort='low',
    apiChatEffort=chatSource==='deepseek'?'none':'',apiCallEffort=auxSource==='deepseek'?'none':'',
    voiceModel=callSource==='deepseek'?flash:callSource==='subscription'?subscriptionChatModel:
      callSource==='custom'&&chatSource==='custom'?model:'',
    voiceEffort=callSource==='deepseek'?'none':callSource==='subscription'?subscriptionChatEffort:'',
    auxModel=auxSource==='deepseek'?flash:auxSource==='custom'&&chatSource==='custom'?model:''}=settings;
  const sources=[chatSource,callSource,auxSource];
  if(!sources.every(source=>['api','subscription','custom','deepseek'].includes(source))||
     ![subscriptionChatModel,subscriptionCallModel,voiceModel,auxModel].every(id=>id===''||modelId(id)))throw Error('profile');
  if((chatSource==='deepseek')!==(protocol==='deepseek')||
     (chatSource==='custom')!==['responses','chat'].includes(protocol))throw Error('profile');
  if(typeof localAsr!=='boolean'||localAsr&&callSource!=='subscription'&&!voiceModel||
     !localAsr&&['deepseek','custom'].includes(callSource)||
     localAsr&&callSource==='api'&&/^gpt-live/i.test(voiceModel)||
     auxSource==='custom'&&!auxModel)throw Error('profile');
  if(![subscriptionChatEffort,subscriptionCallEffort].every(e=>subscriptionEfforts.includes(e))||
     ![apiChatEffort,apiCallEffort].every(e=>apiEfforts.includes(e))||
     !(callSource==='subscription'?subscriptionEfforts:apiEfforts).includes(voiceEffort)||
     ![window,subscriptionWindow].every(v=>v===0||validWindow(v)))throw Error('profile');
  for(const [source,choice,effort] of [[chatSource,model,apiChatEffort],[callSource,voiceModel,voiceEffort],[auxSource,auxModel,apiCallEffort]]){
    if(source==='deepseek'&&(!deepseekModels.includes(choice)||!deepseekEfforts.includes(effort)))throw Error('profile');
  }
  if(chatSource==='deepseek'&&window>deepseekWindow)throw Error('profile');
  const endpoint=endpointOf(protocol,settings.endpoint);
  const customProtocol=chatSource==='custom'?protocol:sources.includes('custom')?settings.customProtocol:'';
  if(sources.includes('custom')&&!['responses','chat'].includes(customProtocol))throw Error('profile');
  const customEndpoint=chatSource==='custom'?endpoint:customProtocol?endpointOf(customProtocol,settings.customEndpoint):'';
  profileDir('.',id);
  if(!plain(name,24)||!name.trim()||name.trim()==='你'||/[\r\n\t]/.test(name)||!plain(personality,6000)||!plain(voiceStyle,2400)||
     !modelId(model)||
     typeof avatar!=='string'||!['','silver','whale','off'].includes(avatar)&&!/^[a-f0-9]{64}$/.test(avatar))throw Error('profile');
  // A custom avatar or display name alone never grants access to a preset's files.
  const promptPreset=id===primary?(name.trim()==='Astra'?'astra':''):settings.promptPreset==='whale'?'whale':'';
  const legacy=promptPreset==='astra'&&!personality.trim();
  return Object.freeze({id,name:name.trim(),legacy,promptPreset,personality:personality.trim(),voiceStyle:voiceStyle.trim(),
    protocol,model,window,avatar,chatSource,callSource,auxSource,localAsr,subscriptionChatModel,subscriptionCallModel,
    subscriptionWindow,subscriptionChatEffort,subscriptionCallEffort,apiChatEffort,apiCallEffort,voiceModel,voiceEffort,auxModel,
    legacyCaption:settings.auxSource===undefined&&callSource==='api'&&chatSource!=='api',
    endpoint,customProtocol,customEndpoint});
}
export let companion=parseCompanion();
let loaded=false;
export function installCompanion(settings){
  if(loaded)throw Error('profile already active');
  companion=parseCompanion(settings);
  loaded=true;
  return companion;
}
export function contextPolicy(profile,catalog){
  if(!profile.window&&officialChat(profile)&&profile.model===defaultModel)return limits;
  const window=profile.chatSource==='subscription'?subscriptionBudget(profile,catalog).window:
    profile.window||(profile.protocol==='deepseek'?deepseekWindow:32768);
  return {...limits,window,maxInput:window,reserve:Math.min(8192,Math.floor(window/4)),
    batchTokens:Math.min(limits.batchTokens,Math.floor(window*0.45)),estimated:true};
}
export const officialChat=profile=>profile.chatSource!=='subscription'&&profile.protocol==='openai';
export const chatLabel=profile=>profile.chatSource==='subscription'?
  ['ChatGPT 订阅',profile.subscriptionChatModel].filter(Boolean).join(' · '):profile.model;
