import {createHash} from 'node:crypto';
import {lstatSync,realpathSync} from 'node:fs';
import {basename,join} from 'node:path';
import {readSelected} from '../../platform/imports.mjs';
import {parseWav} from '../../providers/tts/voice-import.mjs';
import {referenceFor} from '../../providers/tts/voice-paths.mjs';
import {canConvert} from '../../providers/conversion/live-vc-worker.mjs';
import {adjustGain,knownVoice,tuningOf} from '../../providers/realtime/native-voice.mjs';
import {convertClip,wav} from '../../providers/realtime/native-preview.mjs';

const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const limit=5*1024*1024;

// The reference library resolves bundled, imported and legacy IDs, including
// hidden entries and language overrides. Check the exact bytes being sent,
// even if the file was replaced after the menu was constructed.
function reference(id){
  try{
    const clip=referenceFor(id);
    if(!clip||clip.id!==id||clip.hidden||basename(clip.file)!==id+'.wav')return;
    const bytes=readSelected(clip.file,['.wav'],32*1024*1024);
    if(digest(bytes)!==clip.sha256)return;
    const {wav:wave}=parseWav(bytes);
    // Keep whole frames below the private pipe's existing media limit. No
    // recorder metadata, filenames or raw library records leave this worker.
    const frame=wave.readUInt16LE(32),size=Math.min(wave.readUInt32LE(40),Math.floor((limit-44)/frame)*frame);
    const audio=wave.subarray(0,44+size+size%2);
    audio.writeUInt32LE(audio.length-8,4);
    audio.writeUInt32LE(size,40);
    return {sound:audio.toString('base64'),duration:Math.ceil(size*1000/audio.readUInt32LE(28))};
  }catch{return;}
}

// Only stock and legacy handles have local recordings. Never resolve a
// project voice ID, a URL or an arbitrary filename. Bind the menu to the WAV
// we validated and recheck it at playback, including directory redirection.
function sample(root,id){
  if(!knownVoice(id))return;
  try{
    const dir=join(realpathSync(root),'assets'),file=join(dir,'voice-'+id+'.wav');
    if(!lstatSync(dir).isDirectory()||realpathSync(dir)!==dir)return;
    const st=lstatSync(file);
    if(!st.isFile()||st.nlink!==1||realpathSync(file)!==file)return;
    const bytes=readSelected(file,['.wav'],limit);
    const {wav:wave,info}=parseWav(bytes);
    if(info.rate!==24000||info.channels!==1||info.bits!==16||info.seconds>30)return;
    return {hash:digest(bytes),pcm:wave.subarray(44)};
  }catch{return;}
}

// One worker owns one companion. A delayed cancellation refers only to its
// own request on this pipe. Calls and shutdown can always preempt a preview.
export function createAuditions({localRoot,speaker,calling,nativeSetup,available=canConvert,convert=convertClip}){
  const samples=new Map();
  let active;
  function menu(data){
    samples.clear();
    const choices=data.choices.map(choice=>{
      const audio=nativeSetup&&sample(localRoot,choice.key);
      if(audio)samples.set(choice.key,audio.hash);
      return {...choice,hasSample:!!audio};
    });
    return {...data,choices};
  }
  function cancel(target){
    const task=active;
    if(!task||target!==undefined&&target!==task.request)return;
    active=undefined;
    task.controller.abort();
    if(!task.mode)speaker.cancelAudition();
  }
  async function render({mode,voiceId,language},signal){
    if(!mode){
      const reply=await speaker.audition(language,voiceId);
      return reply.result==='missing'?{result:'noModel'}:reply;
    }
    if(mode==='reference'){
      const audio=reference(voiceId);
      return audio?{result:'ok',...audio}:{result:'noVoice'};
    }
    const state=nativeSetup?.();
    if(!state||state.choice!==voiceId||!samples.has(voiceId))return {result:'noVoice'};
    const source=sample(localRoot,voiceId);
    if(!source||source.hash!==samples.get(voiceId))return {result:'noVoice'};
    const pcm=adjustGain(source.pcm,tuningOf(state.context).gain);
    if(mode==='native')return {result:'ok',...wav(pcm,24000)};
    if(mode!=='vc'||!state.selection||!available(state.selection))return {result:'noModel'};
    const converted=await convert(pcm,state.selection,signal);
    signal.throwIfAborted();
    return {result:'ok',...wav(converted,48000)};
  }
  async function play(item){
    if(calling())return {result:'calling'};
    if(active)return {result:'busy'};
    const task=active={request:item.request,mode:item.mode,controller:new AbortController()};
    const {signal}=task.controller;
    const cancelled=new Promise(resolve=>signal.addEventListener('abort',()=>resolve({result:'cancelled'}),{once:true}));
    try{
      const output=await Promise.race([render(item,signal),cancelled]);
      return signal.aborted?{result:'cancelled'}:output;
    }catch{return {result:signal.aborted?'cancelled':'failed'};}
    finally{if(active===task)active=undefined;}
  }
  return {menu,play,cancel,cancelConversion(){if(active?.mode==='vc')cancel();}};
}
