import {randomBytes} from 'node:crypto';
import {apiFetch} from '../subscription/network.mjs';
import {looksSecret} from '../../core/memory/guards.mjs';

// Stable Live names, not the smaller /audio/speech catalog. The language is
// a description of an accent, never a language lock. OpenAI Live docs, Dec 2026.
const groups=[
  ['普通话','Bailin','Tanyang'],['日语','Harema','Shida'],['韩语','Noeul','Sandeul'],
  ['美式英语','Gleam','Meridian'],['英式英语','Halo','Vesper'],['澳洲英语','Pearl / Quartz','Ripple'],
  ['爱尔兰英语','Willow','Stone'],['印度英语','Aabha',''],['菲律宾英语','','Beacon'],
  ['美国南部英语','Delta','Cinder'],['西班牙语 · 西班牙','Senda','Lino'],
  ['西班牙语 · 墨西哥','Luciérnaga','Destello'],['西班牙语 · 阿根廷','Calandria','Compás / Hornero'],
  ['法语','Brise','Sillage'],['德语','Nuri / Juni','Flitz'],['葡萄牙语 · 巴西','Bossa','Tempo'],
  ['土耳其语','Yaz','Orkun'],['阿拉伯语 · 埃及','Yomna','Nader'],['印地语','Nira','']
];
const entry=(name,group)=>Object.freeze({key:name.normalize('NFD').replace(/\p{M}/gu,'').toLowerCase(),name,group});
export const stockCatalog=Object.freeze([
  entry('Marin','通用'),
  ...groups.flatMap(([lang,f,m])=>[f,m].flatMap((names,i)=>names?names.split(' / ').map(name=>
    entry(name,lang+(i?' · 男声':' · 女声'))):[])),
  ...'Alloy Ash Ballad Cedar Coral Echo Sage Shimmer Verse'.split(' ').map(name=>entry(name,'通用'))
]);
export const stock=Object.freeze(Object.fromEntries(stockCatalog.map(({key,name})=>[key,name])));
// Optional designs from older installations are selectable only when the
// corresponding local metadata exists. They use the same request as new designs.
export const localNames=Object.freeze({sugar:'星糖',frost:'霜羽',silver:'银月'});
export const knownVoice=id=>typeof id==='string'&&(Object.hasOwn(stock,id)||Object.hasOwn(localNames,id));
export const tuningDefaults=Object.freeze({gain:0,eagerness:'medium',pace:0,pitch:0,tone:'auto',style:''});
const tones=Object.freeze({auto:'',soft:'温柔轻声，气息放松',bright:'明快、有活力，略带笑意',
  calm:'沉稳从容，语调平缓',clear:'清晰利落，吐字干净',warm:'亲切温暖，像和熟悉的朋友聊天'});
const inRange=(n,cap)=>Number.isInteger(n)&&Math.abs(n)<=cap;
function clean(s,max){
  return typeof s==='string'&&s.length<=max&&s.isWellFormed()&&!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\uFFFD]/u.test(s)&&!looksSecret(s);
}
export function parseTuning(value){
  if(!value||typeof value!=='object'||Array.isArray(value)||
     Object.keys(value).some(k=>!Object.hasOwn(tuningDefaults,k)))return null;
  const {gain,eagerness,pace,pitch,tone,style}=value;
  if(!inRange(gain,12)||!['low','medium','high'].includes(eagerness)||!inRange(pace,2)||
     !inRange(pitch,2)||typeof tone!=='string'||!Object.hasOwn(tones,tone)||!clean(style,480))return null;
  return {gain,eagerness,pace,pitch,tone,style:style.trim()};
}
export const tuningOf=data=>parseTuning(data?.nativeTuning)??tuningDefaults;
export function voiceDirection(tuning){
  const {pace,pitch,tone,style}=parseTuning(tuning)??tuningDefaults;
  const qualities=[['舒缓慢速，句间略留停顿','比平常稍慢','','稍快一些','语速轻快紧凑，保持吐字清楚'][pace+2],
    ['音调低沉自然','音调稍低','','音调稍高','音调明亮偏高，不用假声'][pitch+2],tones[tone],style].filter(Boolean);
  return qualities.length?'说话方式（只调节声音表现，保留原本身份与对话规则）：'+qualities.join('。'):'';
}
// Share the same startup fields between real WebRTC calls and WebSocket
// auditions. Omit defaults for unchanged profiles. Pace and pitch are prompts,
// not Realtime parameters or an RVC pitch shift.
export function nativeOutput(context){
  const {nativeVoice,designed:chosen}=context;
  const voice=typeof nativeVoice==='string'&&Object.hasOwn(stock,nativeVoice)?nativeVoice:chosen?{id:chosen.id}:'marin';
  const {gain,eagerness}=parseTuning(context.nativeTuning)??tuningDefaults;
  return {audio:{output:{voice,...(gain?{gain_db:gain}:{})}},
    ...(eagerness!=='medium'?{speech_eagerness:eagerness}:{})};
}
// Apply a soft knee only near clipping on positive gains. Keep the original
// samples immutable so changing just the level never requires a paid request.
export function adjustGain(pcm,gain){
  if(!gain)return pcm;
  const scale=10**(gain/20),out=Buffer.allocUnsafe(pcm.length);
  for(let i=0;i<pcm.length;i+=2){
    const v=pcm.readInt16LE(i)*scale,a=Math.abs(v);
    const y=gain>0&&a>28672?Math.sign(v)*(28672+4095*Math.tanh((a-28672)/4095)):v;
    out.writeInt16LE(Math.round(y),i);
  }
  return out;
}

const validVoiceId=id=>typeof id==='string'&&/^voice[_-][a-zA-Z0-9_-]{8,160}$/.test(id);
const validName=name=>clean(name,32)&&!!name.trim()&&!/[\r\n\t]/.test(name)&&!validVoiceId(name);
export function personalVoices(data){
  if(!Array.isArray(data?.nativeLibrary))return [];
  return data.nativeLibrary.slice(0,100).filter(p=>p&&typeof p.key==='string'&&/^v[a-f0-9]{16}$/.test(p.key)&&
    validVoiceId(p.id)&&validName(p.name)&&clean(p.prompt,2000)&&clean(p.script,2000));
}
export function findPersonal(data,key){
  return typeof key==='string'&&key.startsWith('v')?personalVoices(data).find(p=>p.key===key):undefined;
}
export function nativeMenu(data,legacy){
  const mine=personalVoices(data).map(({key,name})=>({key,name,group:'我的声线'}));
  return {choices:[...mine,...legacy,...stockCatalog],tuning:tuningOf(data)};
}
export function designSpec(req){
  if(!validName(req.name))return null;
  const name=req.name.trim();
  if(req.action==='link')return validVoiceId(req.voiceId)?{name,id:req.voiceId,prompt:'',script:''}:null;
  if(req.action!=='create'||!clean(req.prompt,2000)||!req.prompt.trim()||!clean(req.script,2000))return null;
  return {name,prompt:req.prompt.trim(),script:req.script.trim()};
}
// Only explicit desktop actions reach this endpoint. No sample uploads or
// automatic retries. A timeout may already have created a project voice.
export async function makeVoice(spec,key,signal,fetcher=(url,opts)=>apiFetch('api',url,opts)){
  let id=spec.id;
  if(!id){
    if(!key)return {result:'noKey'};
    const {name,prompt,script}=spec;
    const resp=await fetcher('https://api.openai.com/v1/audio/voices',{
      method:'POST',headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},
      body:JSON.stringify({type:'prompt',name,prompt,...(script?{script_hint:script}:{})}),
      signal:AbortSignal.any([signal,AbortSignal.timeout(75000)]),redirect:'error'
    });
    if(!resp.ok){
      await resp.body?.cancel?.().catch(()=>{});
      return {result:({400:'design',401:'auth',403:'denied',408:'timeout',429:'limit',422:'design',504:'timeout'})[resp.status]??'network'};
    }
    const value=await resp.json();
    if(value.type!=='prompt'||!validVoiceId(value.id))return {result:'network'};
    id=value.id;
  }
  return {result:'ok',record:{...spec,id,key:'v'+randomBytes(8).toString('hex')}};
}
