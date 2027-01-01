import {existsSync,lstatSync,readFileSync,realpathSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join, resolve} from 'node:path';
import {breezeDirectory,hasIrodoriFiles,ttsAdapters} from './tts-adapters.mjs';
export {hasIrodoriFiles} from './tts-adapters.mjs';
import {isBreeze,ttsSettings} from './tts-models.mjs';
import {executableFile,localRoot,projectRoot,silverDragon,blueWhale} from '../../platform/paths.mjs';

// Exports often include bracketed names, spaces and epoch suffixes. Accept
// basenames only and use the same rules for discovery, config and launch.
export function validRvcFile(file,ext){
  if(typeof file!=='string'||!file.toLowerCase().endsWith(ext))return false;
  const stem=file.slice(0,-ext.length);
  return /^(?![. ])[^\\/:*?"<>|\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u.test(stem)&&!/[. ]$/.test(stem)&&
    !/^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(stem);
}

// Only local configuration can point to a Python runtime. No path is taken
// from QQ, a model response or an HTTP request. Relative paths start at local/.
export function readVoicePaths(root = localRoot,{requireRvcHome=false}={}) {
  let config = {};
  try {
    config = JSON.parse(readFileSync(join(root, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
    if (!config || Array.isArray(config) || typeof config !== 'object') throw new Error();
  } catch (error) {
    if (error.code !== 'ENOENT') return {error: 'local/config.json 格式无效'};
  }
  for (const key of ['ttsHome', 'rvcHome', 'breezeHome', 'breezeInt4Home']) {
    if (key in config && (typeof config[key] !== 'string' || !config[key].trim() || config[key].includes('\0'))) {
      return {error: key + ' 需要填写目录'};
    }
  }
  const weights = config.rvcWeights ?? 'voice.pth';
  const sha = config.referenceSha256 ?? '';
  if (!validRvcFile(weights,'.pth')) {
    return {error: 'rvcWeights 只能填写 assets/weights 下的 .pth 文件名'};
  }
  if ('rvcIndex' in config && !validRvcFile(config.rvcIndex,'.index')) {
    return {error: 'rvcIndex 只能填写 assets/indices 下的 .index 文件名'};
  }
  if ('rvcIndexRate' in config && (!Number.isInteger(config.rvcIndexRate) ||
      config.rvcIndexRate < 0 || config.rvcIndexRate > 100)) {
    return {error:'rvcIndexRate 需要填写 0 到 100 的整数百分比'};
  }
  if (typeof sha !== 'string' || (sha && !/^[a-f0-9]{64}$/i.test(sha))) {
    return {error: 'referenceSha256 需要填写参考音频的 SHA-256'};
  }
  const extra = config.referenceVoices ?? [];
  if (!Array.isArray(extra) || extra.length > 32) return {error:'referenceVoices 最多可添加 32 条声线'};
  const ids = new Set(['iro']), names = new Set(['Iro']);
  const referenceVoices = [];
  for (const entry of extra) {
    const {id, name, sha256, language} = entry ?? {};
    if(language!==undefined&&language!=='ja'&&language!=='zh'){
      return {error:'referenceVoices 的 language 只能是 ja 或 zh，也可省略'};
    }
    if (typeof id !== 'string' || !/^[a-z][a-z0-9_-]{0,30}$/.test(id) || ids.has(id) ||
        /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/.test(id) ||
        typeof name !== 'string' || !/^[\p{L}\p{N}][\p{L}\p{N} ·_-]{0,15}$/u.test(name) || names.has(name) ||
        typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(sha256)) {
      return {error:'请检查 referenceVoices 中的声线标识、名称和 SHA-256'};
    }
    ids.add(id);names.add(name);
    try{
      referenceVoices.push({id,name,sha256:sha256.toLowerCase(),...(language?{language}:{}),...ttsSettings(entry,language)});
    }catch{return {error:'请检查 referenceVoices 中的 TTS 模型、可用语言与 Breeze 参考音逐字稿'};}
  }
  return {
    ttsHome: resolve(root, config.ttsHome ?? 'tts'),
    ...(config.breezeHome?{breezeHome:resolve(root,config.breezeHome)}:{}),
    ...(config.breezeInt4Home?{breezeInt4Home:resolve(root,config.breezeInt4Home)}:{}),
    breezeStreaming: config.breezeStreaming === undefined || config.breezeStreaming === true,
    ...(config.breezeEmotion===true?{breezeEmotion:true}:{}),
    rvcHome: requireRvcHome&&!config.rvcHome?'':resolve(root, config.rvcHome ?? 'rvc'),
    referenceSha256: sha.toLowerCase(),
    ...(referenceVoices.length ? {referenceVoices} : {}),
    rvcWeights: weights,
    ...('rvcIndex' in config ? {rvcIndex:config.rvcIndex} : {}),
    ...('rvcIndexRate' in config ? {rvcIndexRate:config.rvcIndexRate} : {})
  };
}
// A POSIX venv needs the selected RVC source directory on the Python import
// path. Never opt an unconfigured local/rvc checkout into that role.
export const voicePaths = Object.freeze(readVoicePaths(localRoot,{requireRvcHome:process.platform!=='win32'}));
let library;
export function installReferenceLibrary(next){
  if(library)throw Error('library already active');
  library=next;
}

function programs(paths){
  // An isolated test or portable voice library must not inherit global TTS.
  return process.platform==='win32'&&paths.ttsHome===voicePaths.ttsHome?process.env.LOCALAPPDATA:undefined;
}
export function breezeHome(paths=voicePaths,local=programs(paths)){
  return breezeDirectory(paths,local);
}
export function breezeInt4Home(paths=voicePaths,local=programs(paths)){
  return breezeDirectory(paths,local,true);
}
export function speechRunner(model,paths){
  return ttsAdapters[model].runner(paths,programs(paths));
}
export function hasEngine(model,paths=voicePaths){
  if(!paths.ttsHome||!Object.hasOwn(ttsAdapters,model))return false;
  const {entry,exe,home}=speechRunner(model,paths);
  return existsSync(entry)&&executableFile(exe)&&ttsAdapters[model].installed(home);
}
export function modelAvailability(paths=voicePaths){
  return Object.fromEntries(Object.keys(ttsAdapters).map(name=>[name,hasEngine(name,paths)]));
}

// Bundled defaults and configured local WAVs are pinned separately.
// A selected ID is never interpreted as a filename from a caller.
function configuredReference(id,paths) {
  if (!paths.ttsHome) return null;
  let entry=paths.referenceVoices?.find(item=>item.id===id),preset;
  if(id==='iro'){
    if(!paths.referenceSha256){
      if(!hasIrodoriFiles(paths.ttsHome))return null;
      preset=silverDragon;
    }
    entry={id,name:'Iro',sha256:preset?.sha256??paths.referenceSha256};
  }else if(id==='whale'&&!entry){
    const model=['breeze-int4','breeze','voxcpm'].find(name=>hasEngine(name,paths));
    if(!model)return null;
    preset=blueWhale;
    entry={id,name:'大肥鱼',sha256:preset.sha256,language:'zh',ttsModels:{zh:model},
      suggestedText:preset.refText,...(isBreeze(model)?{refText:preset.refText}:{})};
  }
  if (!entry?.sha256) return null;
  const file=preset?join(projectRoot,preset.asset):join(paths.ttsHome,'references',entry.id+'.wav');
  try {
    const stat=lstatSync(file);
    const expected=preset?join(realpathSync(projectRoot),preset.asset):
      join(realpathSync(paths.ttsHome),'references',entry.id+'.wav');
    if (!stat.isFile() || stat.size>32*1024*1024 || stat.size<44 ||
        realpathSync(file)!==expected) return null;
    const bytes=readFileSync(file);
    if(bytes.toString('ascii',0,4)!=='RIFF'||bytes.toString('ascii',8,12)!=='WAVE'||
        createHash('sha256').update(bytes).digest('hex')!==entry.sha256)return null;
    // Older installations registered this exact recording as a local "iro".
    // An unrelated clip with the same filename keeps its previous settings.
    if(id==='iro'&&entry.sha256===silverDragon.sha256)
      entry={...entry,name:'银龙',language:'ja'};
    return {...entry,file,...(preset?{bundled:true}:{})};
  }catch{return null;}
}

export function referenceFor(id='iro',paths=voicePaths){
  const entry=configuredReference(id,paths);
  if(!library||paths!==voicePaths)return entry;
  if(!entry&&(id==='iro'||paths.referenceVoices?.some(v=>v.id===id)))return null;
  return library.resolve(id,entry);
}
export function configuredReferences(paths=voicePaths){
  return [...new Set(['iro','whale',...(paths.referenceVoices??[]).map(v=>v.id)])]
    .map(id=>configuredReference(id,paths)).filter(Boolean);
}
export function referenceCatalog(paths=voicePaths) {
  const shared=configuredReferences(paths);
  return library&&paths===voicePaths?library.menu(shared).voices:shared;
}
