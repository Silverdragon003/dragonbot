import {companion} from '../profile.mjs';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {promptFile} from '../../platform/paths.mjs';
import {findPersonal,stock,tuningOf,tuningDefaults} from './native-voice.mjs';

const fallback='你是熟人偏爱的银龙 Astra。用自然的普通话轻松接话，骄傲又护短，玩笑一句就收。对方认真求助时放慢语速，先听完再帮忙。';

// A change to the local sheet takes effect on the next call, not mid-sentence.
export function voicePersona(file){
  const generic='沿用角色自己的性格和称呼，放松自然地接话，别朗读动作和旁白。';
  if(file===undefined){
    if(companion.voiceStyle)return companion.voiceStyle;
    if(!companion.promptPreset)return generic;
    file=promptFile(companion.promptPreset==='whale'?'大肥鱼语音.md':'语音人格.md');
  }
  try{
    const text=readFileSync(file,'utf8').trim();
    if(text&&!text.includes('\0')&&!text.includes('\uFFFD'))return text.slice(0,3200);
  }catch{}
  return companion.promptPreset==='astra'?fallback:generic;
}

// Only local project metadata can select a non-stock voice. No browser
// parameter, QQ message or saved preference can supply an arbitrary voice ID.
function readCustomVoice(folder,file){
  try{
    const {id,prompt,type}=JSON.parse(readFileSync(join(folder,file),'utf8').replace(/^\uFEFF/,''));
    if(type!=='prompt'||typeof id!=='string'||!/^voice[_-][a-zA-Z0-9_-]{8,160}$/.test(id)||
       typeof prompt!=='string'||!prompt.trim()||prompt.length>2000)return null;
    return Object.freeze({id,prompt:prompt.trim()});
  }catch{return null;}
}
export const readSilver=folder=>readCustomVoice(folder,'silver-voice.json');
export const readFrost=folder=>readCustomVoice(folder,'frost-voice.json');
export const readSugar=folder=>readCustomVoice(folder,'sugar-voice.json');
const labels=Object.freeze({sugar:'星糖',frost:'霜羽',silver:'银月',...stock});
export const isStockVoice=value=>typeof value==='string'&&Object.hasOwn(stock,value);
export const voiceKeys=Object.freeze(Object.keys(labels));
export const voiceName=value=>Object.hasOwn(labels,value)?labels[value]:labels.marin;
export const voiceKey=arg=>voiceKeys.find(key=>key===arg||labels[key].toLowerCase()===arg);
export function canUseVoice(value,silver,frost,sugar){
  return isStockVoice(value)||(value==='silver'&&!!silver)||(value==='frost'&&!!frost)||(value==='sugar'&&!!sugar);
}
export function effectiveVoice(data,silver,frost,sugar){
  const choice=data?.voiceChoice;
  if(canUseVoice(choice,silver,frost,sugar)||findPersonal(data,choice))return choice;
  if(voiceKeys.includes(choice))return 'marin';
  return silver?'silver':'marin';
}
export function callVoice(data,silver,frost,sugar){
  const choice=effectiveVoice(data,silver,frost,sugar);
  const saved=findPersonal(data,choice),nativeTuning=tuningOf(data);
  return {silver:choice==='silver'?silver:null,frost:choice==='frost'?frost:null,sugar:choice==='sugar'?sugar:null,
    ...(saved?{designed:{id:saved.id}}:{}),
    ...(nativeTuning===tuningDefaults?{}:{nativeTuning}),
    ...(isStockVoice(choice)?{nativeVoice:choice}:{})};
}
