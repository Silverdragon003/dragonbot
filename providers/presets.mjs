import {existsSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {projectRoot,localRoot} from '../platform/paths.mjs';

// Only shipping presets may select templates, public bios and call traits.
// A roster, a plugin or a renderer cannot provide a file path here.
function load(id,base={}){
  const data=JSON.parse(readFileSync(join(projectRoot,'presets',id,'profile.json'),'utf8'));
  for(const value of Object.values(data))if(value&&typeof value==='object')Object.freeze(value);
  return Object.freeze({...base,...data,id});
}
const generic=load('default');
export const astra=load('astra',generic),whale=load('whale',generic);
const templates={astra,whale};
export const preset=id=>Object.hasOwn(templates,id)?templates[id]:generic;
export function stockPreset({id,name,promptPreset}){
  if(id===astra.id)return name.trim()===astra.profile.name?astra.id:'';
  return promptPreset===whale.id?whale.id:'';
}
export function inferredPreset(row){
  return row.name===whale.profile.name&&row.avatar===whale.profile.avatar?whale.id:'';
}
export function behavior(profile){
  const data=preset(profile.promptPreset);
  // A rewritten primary persona must not inherit character-specific dialogue.
  return data===astra&&profile.personality?generic:data;
}
export function defaultGreeting(row){
  return row.greeting||preset(row.id===astra.id?astra.id:row.preset).greeting;
}
export function wakeName(row){
  return row.name===astra.profile.name?astra.wakeName:row.name.replace(/[\s\p{P}]/gu,'');
}
const filenames={personality:'personality.md',voiceStyle:'voice.md'};
export function templateFile(id,field,root=projectRoot){
  if(!preset(id).sheets||!Object.hasOwn(filenames,field))return null;
  return join(root,'presets',id,filenames[field]);
}
export function promptFile(id,field,local=localRoot,root=projectRoot){
  const file=templateFile(id,field,root);
  if(!file||!local)return file;
  const personal=join(local,'prompts',preset(id).sheets[field]);
  return existsSync(personal)?personal:file;
}
export function readPrompt(file){
  if(file)try{
    const text=readFileSync(file,'utf8').trim();
    if(text&&!/[\0\uFFFD]/.test(text))return text;
  }catch{}
  return '';
}
