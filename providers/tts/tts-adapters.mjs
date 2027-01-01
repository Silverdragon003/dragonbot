import {existsSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {executableFile,voicePython as python} from '../../platform/paths.mjs';
import {presetFor,toneKeys,workerStyle} from './voice-styles.mjs';

// Compatibility for 2.x callers that predate the ready handshake.
export function legacyTones(voice){
  return voice?.dynamicTone===true||voice?.model==='irodori'?toneKeys:[];
}

function activeTones(style){
  return style?.dynamic===true?toneKeys.filter(key=>style.tones[key]?.trim()):[];
}

export function hasIrodoriFiles(home){
  return !!home&&executableFile(python(join(home,'Irodori-TTS')))&&['Irodori-TTS/irodori_tts',
    'cache/hf/hub/models--Aratako--Irodori-TTS-v5-Small'].every(name=>existsSync(join(home,name)));
}
function breezeFolder(paths,local,folder){
  const project=join(paths.ttsHome||'',folder);
  return paths.ttsHome&&existsSync(project)?project:local?join(local,'Programs',folder):project;
}
export function breezeDirectory(paths,local,int4=false){
  return int4?paths.breezeInt4Home??breezeFolder(paths,local,'BreezeTTS-2-INT4'):
    paths.breezeHome??breezeFolder(paths,local,'BreezeTTS-2');
}
const entry=name=>fileURLToPath(new URL('../../voice/live-'+name+'.py',import.meta.url));
function hasData(path){
  try{
    const file=statSync(path);
    return file.isFile()&&file.size>0;
  }catch{return false;}
}

function hasVoxFiles(home){
  // An interrupted legacy install may only contain config.json. Support both
  // checkpoint formats accepted by the original VoxCPM 2 loader.
  const present=name=>hasData(join(home,'models','VoxCPM2',name));
  return existsSync(join(home,'VoxCPM/src/voxcpm'))&&present('config.json')&&
    (present('model.safetensors')||present('pytorch_model.bin'))&&
    (present('audiovae.pth')||present('audiovae.safetensors'));
}
function hasBreezeFiles(home,int4){
  const weights=join(home,'models',int4?'breeze-tts-2-int4':'Breeze-TTS-2');
  const engine=['breeze_infer/runtime.py','breeze_infer/templates.py','models/fast_streaming.py'];
  const files=['config.json','tokenizer.json','audio_tokenizer/model.safetensors','audio_tokenizer/config.json'];
  if(int4){
    engine.push('models/quantized_checkpoint.py','models/int4_linear.py','models/int8_linear.py','models/offload.py',
      'models/breeze.py','models/breeze_config.py','models/stream_runtime/__init__.py','models/stream_runtime/inference/__init__.py');
    files.push('quant_manifest.json','quantized.safetensors','tokenizer_config.json','generation_config.json',
      'audio_tokenizer/preprocessor_config.json');
  }else files.push('model.safetensors.index.json','model-00001-of-00002.safetensors','model-00002-of-00002.safetensors');
  // Empty INT4 checkpoints must not displace a working original installation.
  const check=int4?hasData:existsSync;
  return engine.every(p=>existsSync(join(home,'engine',p)))&&files.every(p=>check(join(weights,p)));
}

function breezeAdapter(int4){
  return {
    version:2,requiresTranscript:true,slowClipMs:55000,
    runner(paths,local){
      // A managed install owns a verified interpreter. A standalone INT4
      // checkpoint may reuse the original environment.
      const original=breezeDirectory(paths,local);
      const home=int4?breezeDirectory(paths,local,true):original;
      const shared=python(original);
      const managed=home!==original&&existsSync(join(home,'.dragonbot-setup'));
      return {entry:entry('breeze'),exe:managed||!executableFile(shared)?python(home):shared,home};
    },
    installed:home=>hasBreezeFiles(home,int4),
    bind(reference,home,breezeEmotion){
      const style=workerStyle(reference,'zh');
      const tones=activeTones(style??presetFor(reference,'zh',breezeEmotion));
      return {tones,
        env:{ASTRA_BREEZE_HOME:home,...(int4?{ASTRA_BREEZE_INT4:'1'}:{})},
        init:{refText:reference.refText,emotion:!!tones.length,style}};
    }
  };
}

// Each entry owns the local installation check, launch options, and private
// setup packet. The host never accepts executable paths or prompts over IPC.
export const ttsAdapters=Object.freeze({
  voxcpm:{
    version:2,perJobLanguage:true,
    runner:({ttsHome:home})=>({entry:entry('voxcpm'),exe:python(join(home,'VoxCPM')),home}),
    installed:hasVoxFiles,
    bind:()=>({tones:[]})
  },
  irodori:{
    version:5,
    runner:({ttsHome:home})=>({entry:entry('irodori'),exe:python(join(home,'Irodori-TTS')),home}),
    installed:hasIrodoriFiles,
    bind(reference){
      const style=workerStyle(reference,'ja');
      return style?{tones:activeTones(style),env:{ASTRA_VOICE_STYLE:'1'},init:{style}}:{tones:toneKeys};
    }
  },
  breeze:breezeAdapter(false),
  'breeze-int4':breezeAdapter(true)
});
