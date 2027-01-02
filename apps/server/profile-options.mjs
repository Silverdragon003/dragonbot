import {astra,whale as whalePreset,inferredPreset,promptFile,readPrompt} from '../../providers/presets.mjs';
import {parseCompanion,modelId,endpointOf,primary} from '../../providers/profile.mjs';
import {defaultModel,flash,deepseekModels,deepseekWindow,apiEfforts,subscriptionEfforts,deepseekEfforts,
  validWindow,liveId,services,route,modelKeys,effortKey,needsLocalAsr} from '../../sdk/model-routes.mjs';
import {looksSecret} from '../../core/memory/guards.mjs';
import {fail,record,digest} from './profile-store.mjs';

const keyFields={openai:'openaiKey',deepseek:'deepseekKey',custom:'customKey'};
function defaults(portable){
  return {...astra.profile,enabled:true,personality:'',voiceStyle:'',preset:'',greeting:'',promptVersion:1,
    model:defaultModel,protocol:'openai',endpoint:'',window:0,chatSource:'api',callSource:'api',auxSource:'',localAsr:false,
    apiVoiceModel:liveId.api,apiAuxModel:'',apiChatEffort:'',apiVoiceEffort:'',apiCallEffort:'',
    subscriptionChatModel:'',subscriptionVoiceModel:liveId.subscription,subscriptionCallModel:'',subscriptionWindow:0,
    subscriptionChatEffort:'low',subscriptionVoiceEffort:'low',subscriptionCallEffort:'low',
    deepseekChatModel:flash,deepseekVoiceModel:flash,deepseekAuxModel:flash,
    deepseekChatEffort:'none',deepseekVoiceEffort:'none',deepseekAuxEffort:'none',deepseekWindow:0,
    customProtocol:'responses',customModel:'',customVoiceModel:'',customAuxModel:'',customWindow:0,
    openaiKey:'',customKey:'',deepseekKey:'',useEnv:!portable,useDeepLocal:!portable};
}
const fields=Object.keys(defaults(false)).filter(f=>!Object.values(keyFields).includes(f));
const editable=new Set(fields.filter(f=>!['promptVersion','protocol','preset'].includes(f)));
const select=(row,names)=>Object.fromEntries(names.map(name=>[name,row[name]]));
const whale=whalePreset.profile;
const legacyPrompts={
  personality:['28ace0abf2cfc6b3a3f9912f5c63429e50e67515005694f8af9578ec42863519','bed081df104e66638a799309a3c7e4d084ac337a8fe13a6c1b91261ae261293b'],
  voiceStyle:['237ddfb2eea2d7bb9c8510b1c4f9ae550deca74270fcee61efb8fb8957ac1d56','9470b9bbce3410b081c52f00234241e8bb61022a5e2f451dfa576caee928cb43']
};

function normalize(raw,base,localRoot){
  if(!record(raw)||!raw.name||!['openai','responses','chat'].includes(raw.protocol))fail('locked');
  const row={...base,...raw};
  if(!Object.hasOwn(raw,'preset'))row.preset=inferredPreset(row);
  if(!Object.hasOwn(raw,'promptVersion')&&row.id!==primary&&row.preset==='whale'){
    // As on Windows, only replace an exact stock prompt and only when the
    // replacement file exists. Never bake the installation's text into a book.
    for(const [field,hashes] of Object.entries(legacyPrompts)){
      if(typeof row[field]!=='string'||!hashes.includes(digest(row[field].trim().replaceAll('\r\n','\n'))))continue;
      if(readPrompt(promptFile(row.preset,field,localRoot??null)))row[field]='';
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
  const aux=route(row,'aux');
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
    p.voiceModel=row[modelKeys[p.callSource].call];
    if(p.callSource==='subscription'&&p.voiceModel==='@default')p.voiceModel='';
    p.voiceEffort=row[effortKey(p.callSource,'call')];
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
        name.startsWith('deepseek')?deepseekEfforts:apiEfforts;
      if(!levels.includes(value))fail('invalid');
    }
  }
  if(!['','whale'].includes(row.preset)||!['chat','responses'].includes(row.customProtocol)||
     !services.includes(row.chatSource)||!services.includes(row.callSource)||row.auxSource&&!services.includes(row.auxSource)||
     !row.greeting.isWellFormed()||row.greeting.length>24||/[\r\n\t\0]/.test(row.greeting)||looksSecret(row.greeting))fail('invalid');
  if(row.endpoint)endpointOf(row.customProtocol,row.endpoint);
  parseCompanion(workerProfile(row));
}

export function updateCallMode(next,patch){
  // A changed Live route must match the voice model used by the call
  // service. Other saves keep unknown legacy settings untouched.
  if(patch.apiVoiceModel!==undefined&&/^gpt-live/i.test(next.apiVoiceModel)&&next.apiVoiceModel!==liveId.api)fail('invalid');
  if((patch.callSource||patch.apiVoiceModel!==undefined&&next.callSource==='api'||
      patch.subscriptionVoiceModel!==undefined&&next.callSource==='subscription')&&patch.localAsr===undefined){
    if(!services.includes(next.callSource))fail('invalid');
    next.localAsr=needsLocalAsr(next.callSource,next);
  }
  if(next.callSource==='api'&&(patch.apiVoiceModel!==undefined||patch.callSource||patch.localAsr!==undefined)&&
      !next.localAsr&&next.apiVoiceModel!==liveId.api)fail('invalid');
}
export {defaults,keyFields,fields,editable,select,whale,normalize,workerProfile,validate};
