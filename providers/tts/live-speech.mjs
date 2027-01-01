import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {dirname} from 'node:path';
import {createInterface} from 'node:readline';
import {voicePaths,referenceFor,hasEngine,speechRunner} from './voice-paths.mjs';
export {hasEngine,breezeHome,modelAvailability} from './voice-paths.mjs';
import {modelsByLanguage,modelFor} from './tts-models.mjs';
import {ttsAdapters} from './tts-adapters.mjs';
import {voiceCaps} from './voice-contract.mjs';
import {voiceDefaults as defaults} from './tts-models.mjs';
import {executableFile} from '../../platform/paths.mjs';

const ROOT=voicePaths.ttsHome||'';
export function hasModel(language){
  return Object.hasOwn(modelsByLanguage,language)&&modelsByLanguage[language].some(name=>hasEngine(name));
}
export function speechRoute(reference,language,paths=voicePaths){
  const model=modelFor(reference,language);
  if(!model||!hasEngine(model,paths)||(ttsAdapters[model].requiresTranscript&&!reference.refText?.trim()))return null;
  return {model,...speechRunner(model,paths)};
}
const defaultVoice=language=>language==='zh'?defaults.ttsZh:defaults.ttsJa;
export function canSpeak(language='ja',voiceId=defaultVoice(language)){
  return !!speechRoute(referenceFor(voiceId),language);
}
// QQ needs to know whether to request a tone before it has text to synthesize.
export function speechInfo(language,voiceId){
  const reference=referenceFor(voiceId),route=speechRoute(reference,language);
  if(!route)return null;
  const {tones}=ttsAdapters[route.model].bind(reference,route.home,voicePaths.breezeEmotion);
  return {dynamicTone:!!tones.length};
}
function workerEnv(reference){
  // Never inherit a provider key, QQ credential, cloud token, or Python import path.
  const env={};
  for(const [k,v] of Object.entries(process.env)){
    if(/^(localappdata|appdata|userprofile|windir|systemroot|systemdrive|homedrive|homepath|temp|tmp|comspec|processor_architecture|number_of_processors|pathext|path|programdata|programfiles(\(x86\))?|commonprogramfiles|public|os|lang|cuda_path|cuda_visible_devices|astra_ffmpeg)$/i.test(k))env[k]=v;
  }
  if(process.platform!=='win32'&&!executableFile(env.ASTRA_FFMPEG))delete env.ASTRA_FFMPEG;
  // PyTorch calls getpass.getuser() even with a custom cache path. Both
  // the isolated speech host and portable builds need a fixed local label.
  return {...env,USERNAME:'DragonBot',
    HF_HUB_OFFLINE:'1',HF_HUB_DISABLE_TELEMETRY:'1',PYTHONUTF8:'1',
    ...(reference.imported||reference.legacy?{ASTRA_REFERENCE_DIR:dirname(reference.file)}:{}),
    ...(reference.bundled?{ASTRA_BUNDLED_REFERENCE:'1'}:{}),
    ASTRA_REFERENCE_ID:reference.id,ASTRA_REFERENCE_SHA256:reference.sha256};
}
const audio=m=>m&&['wav','mp3'].includes(m.fmt)&&Number.isFinite(m.duration)&&m.duration>=200&&m.duration<25000&&
  typeof m.sound==='string'&&m.sound.length>=100&&m.sound.length<3300000;
const shape=m=>({sound:m.sound,fmt:m.fmt,duration:m.duration,accelerated:m.accelerated===true});

// Resolve the effective settings once. A rename or a playback preference does
// not change the weights, but a transcript or direction edit must start a new
// speaker without disturbing an in-progress call on the previous version.
export function speechPlan({accelerated=true,language='ja',voiceId=defaultVoice(language),breezeEmotion=voicePaths.breezeEmotion}={}){
  const reference=referenceFor(voiceId);
  const route=speechRoute(reference,language);
  if(!route)throw new Error('voice missing');
  const {model}=route;
  const adapter=ttsAdapters[model],binding=adapter.bind(reference,route.home,breezeEmotion);
  const dynamicTone=!!binding.tones.length;
  // The host derives this same key locally. Only a worker that accepts a
  // language on each request can share its weights across languages.
  const key=createHash('sha256').update(JSON.stringify([adapter.version,route,voiceId,reference.sha256,
    accelerated===true,adapter.perJobLanguage?null:language,binding])).digest('hex');
  return {key,model,language,dynamicTone,start:options=>startSpeech({
    reference,route,language,adapter,binding,dynamicTone,accelerated},options)};
}
export function openSpeech(options={}){
  return speechPlan(options).start(options);
}

// Each process owns one engine and one reference. No HTTP server, dynamic paths or
// persistent audio files. One running inference and at most one pending job.
function startSpeech({reference,route,language,adapter,binding,dynamicTone,accelerated},
  {signal,waveGreeting=false,onClose,drainOnCancel=false}={}){
  if(signal?.aborted)throw new Error('voice missing');
  const {model,home,entry,exe}=route;
  const child=spawn(exe,['-I','-B','-X','utf8','-u',entry,ROOT,...(accelerated===true?['--accelerated']:[])],{cwd:home,windowsHide:true,
    env:{...workerEnv(reference),ASTRA_TTS_LANGUAGE:language,...binding.env,
      ...(waveGreeting?{ASTRA_WAVE_GREETING:'1'}:{})},stdio:['pipe','pipe','ignore']});
  let closed=false,capabilities,fast=false,pending,queued,id=0,resolve,reject,limit;
  const ready=new Promise((r,j)=>{resolve=r;reject=j;});
  ready.catch(()=>{});
  const lines=createInterface({input:child.stdout,terminal:false});
  const expired=()=>close('timeout');
  function close(reason){
    if(closed)return;
    closed=true;clearTimeout(limit);clearTimeout(pending?.stall);
    signal?.removeEventListener('abort',close);
    const err=reason==='timeout'?Object.assign(new Error('speech timeout'),{code:'speech_timeout'}):new Error('speech closed');
    reject(err);pending?.reject(err);queued?.reject(err);pending=queued=null;
    lines.close();child.stdin.end();
    if(child.exitCode==null)try{child.kill();}catch{}
    onClose?.(err);
  }
  function pump(){
    if(closed||pending||!capabilities||!queued)return;
    const item=pending=queued;queued=null;
    if(item.signal?.aborted){pending=null;item.reject(new Error('cancelled'));return;}
    // A valid streamed utterance can be almost 24 s long. Keep the fast
    // worker's 20 s stall limit, bounded by the stream's hard deadline.
    if(item.onChunk&&fast)item.stall=setTimeout(expired,20000).unref();
    const clipMs=fast?20000:adapter.slowClipMs??20000;
    limit=setTimeout(expired,item.onChunk?55000:clipMs);limit.unref();
    child.stdin.write(JSON.stringify({id:item.id,text:item.text,tone:item.tone,stream:item.onChunk?true:undefined,
      ...(adapter.perJobLanguage?{language:item.language,greeting:item.greeting}:{})})+'\n');
  }
  child.once('error',close);child.once('exit',close);
  child.stdin.on('error',close);child.stdout.on('error',close);
  lines.on('line',line=>{
    if(closed)return;
    let m;try{m=JSON.parse(line);}catch{return close();}
    if(!m||m.type==='fatal')return close();
    if(m.type==='ready'&&!capabilities&&audio(m)){
      // Any worker advertising this protocol must emit ordered 24 kHz mono PCM.
      capabilities=voiceCaps({streaming:m.streaming===true,tones:binding.tones,interruptible:m.interruptible===true});
      fast=m.accelerated===true;clearTimeout(limit);resolve(shape(m));pump();return;
    }
    const last=pending;
    if(!last)return close();
    // Some legacy whole-clip workers emit a bare error for the only active job.
    if(m.id!==last.id&&!(m.type==='error'&&m.id===undefined&&!last.onChunk))return close();
    if(last.onChunk){
      if(m.type==='pcm'){
        if(last.cancelled)return;
        if(m.index!==last.index||last.index>=300||typeof m.pcm!=='string'||m.pcm.length>128000)return close();
        const pcm=Buffer.from(m.pcm,'base64');
        if(!pcm.length||pcm.length%2||pcm.toString('base64')!==m.pcm)return close();
        last.samples+=pcm.length/2;
        if(last.samples>=24*24000)return close();
        last.index++;
        last.stall?.refresh();
        try{last.onChunk(m.pcm);}catch(error){last.cancel(error);}
        return;
      }
      if(!['done','cancelled','error'].includes(m.type))return close();
    }else if(!['reply','cancelled','error'].includes(m.type))return close();
    pending=null;clearTimeout(limit);clearTimeout(last.stall);
    if(last.onChunk&&m.type==='done'&&last.samples>5520&&m.samples===last.samples&&!last.cancelled)
      last.resolve({duration:Math.round(last.samples/24)});
    else if(!last.onChunk&&m.type==='reply'&&audio(m)&&!last.cancelled)last.resolve(shape(m));
    else last.reject(new Error('speech failed'));
    pump();
  });
  // Only the private child pipe carries the reference transcript. It is
  // neither a process argument nor a turn to be spoken.
  if(binding.init)child.stdin.write(JSON.stringify(binding.init)+'\n');
  limit=setTimeout(expired,75000);limit.unref();
  signal?.addEventListener('abort',close,{once:true});
  function request(text,tone,signal,onChunk,lang,greeting){
    if(closed||signal?.aborted)return Promise.reject(new Error('cancelled'));
    const {promise,resolve,reject}=Promise.withResolvers();
    queued?.reject(new Error('superseded'));
    const item=queued={text,tone,signal,id:++id,resolve,reject,language:lang,greeting};
    if(onChunk){item.onChunk=onChunk;item.index=item.samples=0;}
    // Release the caller now. Keep the pipe reserved even for an engine that
    // can only discard output, until the matching terminal response arrives.
    item.cancel=error=>{
      if(item.cancelled)return;
      item.cancelled=true;
      if(item===queued)queued=null;
      if(item===pending){
        // Older stream workers understand cancel only during PCM output.
        if(onChunk||capabilities.cancel==='interrupt')child.stdin.write(JSON.stringify({cancel:item.id})+'\n');
        if(drainOnCancel)return;
      }
      reject(error);
    };
    const abort=()=>item.cancel(new Error('cancelled'));
    signal?.addEventListener('abort',abort,{once:true});
    pump();
    return promise.finally(()=>signal?.removeEventListener('abort',abort));
  }
  function stream(text,tone,signal,onChunk){
    if(typeof onChunk!=='function')return Promise.reject(new Error('missing audio callback'));
    return request(text,tone,signal,onChunk);
  }
  return {model,ready,close,dynamicTone,get closed(){return closed;},
    get capabilities(){return capabilities;},
    get stream(){return capabilities?.audioOutput==='clip-and-pcm24'?stream:undefined;},
    speak(text,tone,signal,lang){return request(text,tone,signal,undefined,lang);},
    greeting(lang,signal){return request(undefined,undefined,signal,undefined,lang,true);}
  };
}
