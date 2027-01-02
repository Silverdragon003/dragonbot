// Pure data & selection rules shared by the worker, management server and UI.
// Do not add credentials, filesystem access or transport dependencies here.
export const defaultModel='gpt-6.3-astra',luna='gpt-6-luna',terra='gpt-6.1-terra';
export const apiFallback=Object.freeze([defaultModel,luna,terra]);
export const flash='deepseek-flash',deepseekWindow=1048576;
export const deepseekLabels=Object.freeze({[flash]:'DeepSeek Flash','deepseek-v4-pro':'DeepSeek V4 Pro'});
export const deepseekModels=Object.freeze(Object.keys(deepseekLabels));
export const liveId=Object.freeze({api:'gpt-live-1.2',subscription:'@live'});
export const apiEfforts=Object.freeze(['','none','minimal','low','medium','high','xhigh','max']);
export const subscriptionEfforts=Object.freeze([...apiEfforts.slice(1),'ultra','persistent']);
export const deepseekEfforts=Object.freeze(['none','low','high','max']);
export const validWindow=n=>Number.isSafeInteger(n)&&n>=8192&&n<=2_000_000;

export const labels=Object.freeze({api:'OpenAI API',subscription:'OpenAI 订阅',deepseek:'DeepSeek API',custom:'其他 API'});
export const services=Object.freeze(Object.keys(labels));
export const serviceKey=Object.freeze({api:'openai',deepseek:'deepseek',custom:'custom',subscription:''});
export const configured=Object.freeze({api:'hasOpenAI',deepseek:'hasDeepSeek',custom:'hasCustom',subscription:''});
export const efforts=Object.freeze({api:apiEfforts,subscription:subscriptionEfforts,deepseek:deepseekEfforts,custom:Object.freeze([])});
export const modelKeys=Object.freeze({
  api:Object.freeze({chat:'model',call:'apiVoiceModel',aux:'apiAuxModel'}),
  deepseek:Object.freeze({chat:'deepseekChatModel',call:'deepseekVoiceModel',aux:'deepseekAuxModel'}),
  custom:Object.freeze({chat:'customModel',call:'customVoiceModel',aux:'customAuxModel'}),
  subscription:Object.freeze({chat:'subscriptionChatModel',call:'subscriptionVoiceModel',aux:'subscriptionCallModel'})
});

/** @typedef {keyof typeof labels} Source */
/** @typedef {'chat'|'call'|'aux'} Slot */
/** @param {Source} source @param {Slot} slot */
export function effortKey(source,slot){
  const name=slot==='chat'?'Chat':slot==='call'?'Voice':source==='deepseek'?'Aux':'Call';
  return source+name+'Effort';
}
// Before the auxiliary selector, Live API delegated to the chat transport
// and Live subscription delegated to the subscription. Preserve that fallback.
/** @param {Source} chat @param {Source} call */
export const defaultAux=(chat,call)=>call==='api'?chat:call;
/** @param {{chatSource:Source,callSource:Source,auxSource?:Source|''}} p @param {Slot} slot */
export function route(p,slot){
  if(slot==='chat')return p.chatSource;
  if(slot==='call')return p.callSource;
  return p.auxSource||defaultAux(p.chatSource,p.callSource);
}
/** @param {Source} source @param {Record<string,unknown>} row */
export function needsLocalAsr(source,row){
  return source!=='api'&&source!=='subscription'||row[modelKeys[source].call]!==liveId[source];
}
