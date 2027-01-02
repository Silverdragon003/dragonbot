import {companion} from '../profile.mjs';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {preset,promptFile,readPrompt} from '../presets.mjs';
import {findPersonal,localNames,stock,tuningOf,tuningDefaults} from './native-voice.mjs';

// Resolve the local sheet at the start of each call.
export function voicePersona(file){
  const id=companion.promptPreset;
  if(file===undefined&&companion.voiceStyle)return companion.voiceStyle;
  return readPrompt(file===undefined?promptFile(id,'voiceStyle'):file).slice(0,3200)||preset(id).voice;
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
export const localKeys=Object.freeze(Object.keys(localNames));
export function readLocalVoices(folder){
  return Object.freeze(Object.fromEntries(localKeys.map(key=>[key,readCustomVoice(folder,key+'-voice.json')])));
}
const labels=Object.freeze({...localNames,...stock});
export const isStockVoice=value=>typeof value==='string'&&Object.hasOwn(stock,value);
export const voiceKeys=Object.freeze(Object.keys(labels));
export const voiceName=value=>Object.hasOwn(labels,value)?labels[value]:labels.marin;
export const voiceKey=arg=>voiceKeys.find(key=>key===arg||labels[key].toLowerCase()===arg);
const localDesign=(key,local)=>localKeys.includes(key)&&Object.hasOwn(local??{},key)?local[key]:null;
export function canUseVoice(value,local){
  return isStockVoice(value)||!!localDesign(value,local);
}
export function effectiveVoice(data,local){
  const choice=data?.voiceChoice;
  if(canUseVoice(choice,local)||findPersonal(data,choice))return choice;
  if(voiceKeys.includes(choice))return 'marin';
  return localDesign('silver',local)?'silver':'marin';
}
export function callVoice(data,local){
  const choice=effectiveVoice(data,local);
  const saved=localDesign(choice,local)||findPersonal(data,choice),nativeTuning=tuningOf(data);
  return {...(saved?{designed:{id:saved.id}}:{nativeVoice:choice}),
    ...(nativeTuning===tuningDefaults?{}:{nativeTuning})};
}
