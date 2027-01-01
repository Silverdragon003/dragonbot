import {randomUUID} from 'node:crypto';
import {legacyTones} from './tts-adapters.mjs';

// V1 accepts complete phrases. A backend advertising text deltas must still
// accept a complete phrase until the separate input-stream API is negotiated.
export function voiceCaps({streaming=false,tones=[],interruptible=false}={}){
  return Object.freeze({version:1,textInput:'phrase',
    audioOutput:streaming?'clip-and-pcm24':'clip',tones:Object.freeze([...tones]),
    cancel:interruptible?'interrupt':'discard'});
}
const clipOnly=voiceCaps();
export function parseVoiceCaps(raw){
  if(!raw||raw.version!==1||!['phrase','phrase-and-deltas'].includes(raw.textInput)||
     !['clip','clip-and-pcm24'].includes(raw.audioOutput)||!['interrupt','discard'].includes(raw.cancel)||
     !Array.isArray(raw.tones)||raw.tones.length>32||new Set(raw.tones).size!==raw.tones.length||
     !raw.tones.every(key=>typeof key==='string'&&/^[a-z][a-z0-9_-]{0,31}$/.test(key)))return null;
  const caps=voiceCaps({streaming:raw.audioOutput==='clip-and-pcm24',
    tones:raw.tones,interruptible:raw.cancel==='interrupt'});
  return raw.textInput==='phrase'?caps:Object.freeze({...caps,textInput:raw.textInput});
}

export function voiceCapabilities(voice){
  const raw=voice?.capabilities;
  if(raw!==undefined)return parseVoiceCaps(raw)??clipOnly;
  // Only a legacy worker may opt in via its old callback API. An unknown
  // protocol version must never override an explicit whole-clip declaration.
  if(!voice||typeof voice.synthesize==='function')return clipOnly;
  return voiceCaps({streaming:typeof voice.stream==='function',tones:legacyTones(voice)});
}

export function usePcm(voice,enabled,language,client){
  if(enabled!==true||!['ja','zh'].includes(language))return false;
  const canPlay=client.pcmPlayback===true||
    (client.pcmPlayback===undefined&&language==='zh'&&client.breezeStreaming===true);
  return canPlay&&voiceCapabilities(voice).audioOutput==='clip-and-pcm24'&&
    (typeof voice.synthesize==='function'||typeof voice.stream==='function');
}

const lifetimeSignal=Symbol('lease lifetime');
const queueOwner=Symbol('speech worker');
const retired=new WeakSet();
// Adapt a ReadyVoice to the existing call/QQ lease lifecycle. A call can
// close via the transport, the conversation and the page at almost the same time.
export function bindVoice(voice,owner=voice){
  if(typeof voice?.synthesize!=='function'||voice[lifetimeSignal])return voice;
  const lifetime=new AbortController();
  return {
    [lifetimeSignal]:lifetime.signal,
    [queueOwner]:owner[queueOwner]??owner,
    get capabilities(){return voice.capabilities;},
    get closed(){return lifetime.signal.aborted||retired.has(this[queueOwner])||!!voice.closed;},
    ready:Promise.resolve(voice.ready),ended:voice.ended,model:voice.model,
    dynamicTone:voice.dynamicTone,setCalling:voice.setCalling?.bind(voice),
    synthesize:voice.synthesize.bind(voice),
    close(){
      if(lifetime.signal.aborted)return;
      lifetime.abort();
      const release=voice.release??voice.close;
      try{if(release)Promise.resolve(release.call(voice)).catch(()=>{});}
      catch{/* A release failure must not prevent the rest of hangup. */}
    }
  };
}

class InvalidAudio extends Error{
  constructor(){super('invalid speech output');}
}
const validBytes=(bytes,max)=>bytes instanceof Uint8Array&&bytes.byteLength>0&&bytes.byteLength<=max;
const fmt=mime=>mime==='audio/wav'?'wav':mime==='audio/mpeg'?'mp3':null;

// A new backend yields one encoded clip, or numbered signed 16-bit LE mono
// chunks at 24 kHz followed by exactly one sample count. Do not buffer the
// whole stream waiting for the count. Publish EOF only after validation.
async function consume(voice,job,output,signal,push){
  const scope=new AbortController();
  const stop=AbortSignal.any([signal,scope.signal]);
  const abort=Promise.withResolvers();
  const cancel=()=>abort.reject(stop.reason);
  const expiry=Promise.withResolvers();
  const timeout=Object.assign(Error('speech timeout'),{code:'speech_timeout'});
  const deadline=setTimeout(()=>{scope.abort(timeout);expiry.resolve(false);},55000).unref();
  let it,pending,finished=false,index=0,samples=0,result;
  try{
    stop.throwIfAborted();
    const source=voice.synthesize(job,output,stop);
    it=source?.[Symbol.asyncIterator]?.();
    if(!it)throw new InvalidAudio();
    stop.throwIfAborted();
    stop.addEventListener('abort',cancel,{once:true});
    while(true){
      stop.throwIfAborted();
      pending=it.next();
      const item=await Promise.race([pending,abort.promise]);
      pending=null;
      stop.throwIfAborted();
      if(item.done){
        finished=true;
        if(!result)throw new InvalidAudio();
        return result;
      }
      const p=item.value;
      if(!p||result)throw new InvalidAudio();
      if(output==='clip'){
        const type=fmt(p.mime);
        if(p.kind!=='clip'||!type||!validBytes(p.bytes,2474997)||
           !Number.isFinite(p.durationMs)||p.durationMs<=0||p.durationMs>=25000)throw new InvalidAudio();
        result={sound:Buffer.from(p.bytes).toString('base64'),fmt:type,duration:p.durationMs};
      }else if(p.kind==='pcm'){
        if(p.index!==index||index>=300||!validBytes(p.bytes,96000)||p.bytes.byteLength%2)throw new InvalidAudio();
        samples+=p.bytes.byteLength/2;
        if(samples>=24*24000)throw new InvalidAudio();
        index++;
        push(Buffer.from(p.bytes).toString('base64'));
      }else if(p.kind==='done'&&samples>=5520&&p.totalSamples===samples){
        result={duration:Math.round(samples/24)};
      }else throw new InvalidAudio();
    }
  }finally{
    stop.removeEventListener('abort',cancel);
    if(!finished){
      scope.abort();
      // A hung iterator cannot hold up every caller forever, nor can we
      // safely start a new utterance on it. Retire the underlying instance.
      const cleanup=Promise.resolve().then(()=>it?.return?.());
      if(!await Promise.race([Promise.allSettled([pending,cleanup]),expiry.promise])){
        retired.add(voice[queueOwner]??voice);
        throw timeout;
      }
    }
    clearTimeout(deadline);
  }
}

// A direct lease has the same exclusion rule as a pooled one. Cancellation
// releases the caller, not the model. The pool already has an outer queue.
const tails=new WeakMap();
function exclusive(voice,signal,run){
  const owner=voice[queueOwner]??voice;
  const work=(tails.get(owner)??Promise.resolve()).then(()=>{
    signal.throwIfAborted();
    if(voice.closed)throw Error('speech closed');
    return run();
  });
  const free=()=>{if(tails.get(owner)===tail)tails.delete(owner);};
  const tail=work.then(free,free);
  tails.set(owner,tail);
  const wait=Promise.withResolvers();
  const cancel=()=>wait.reject(signal.reason);
  signal.addEventListener('abort',cancel,{once:true});
  return Promise.race([work,wait.promise]).finally(()=>signal.removeEventListener('abort',cancel));
}

export async function renderSpeech(voice,{id=randomUUID(),utteranceId=id,line,language,tone,
  signal=new AbortController().signal,streaming=false,onChunk,awaitDrain=false}){
  if(voice[lifetimeSignal])signal=AbortSignal.any([signal,voice[lifetimeSignal]]);
  signal.throwIfAborted();
  const caps=voiceCapabilities(voice);
  const pcm=streaming&&caps.audioOutput==='clip-and-pcm24'&&typeof onChunk==='function';
  if(typeof voice.synthesize!=='function'){
    // Existing Python workers and the shared host validate their wire
    // protocol before emitting each chunk. Keep their queue and deadlines.
    const ids={id,utteranceId};
    if(!pcm||typeof voice.stream!=='function')return voice.speak(line,tone,signal,language,ids);
    let open=true;
    try{
      const packet=await voice.stream(line,tone,signal,chunk=>{
        if(open&&!signal.aborted)onChunk(chunk);
      },ids);
      signal.throwIfAborted();
      return packet;
    }finally{open=false;}
  }
  async function run(){
    if(voice.closed||retired.has(voice[queueOwner]??voice))throw Error('speech closed');
    const job=()=>Object.freeze({requestId:randomUUID(),utteranceId,segmentId:id,language,text:line,
      ...(caps.tones.includes(tone)?{tone}:{})});
    let published=false;
    if(pcm){
      try{
        return await consume(voice,job(),'pcm24',signal,chunk=>{published=true;onChunk(chunk);});
      }catch(error){
        // Once a single chunk escaped, the device could already be playing.
        // Only a rejected format before that point permits one same-voice retry.
        if(published||signal.aborted||voice.closed||!(error instanceof InvalidAudio))throw error;
      }
    }
    return consume(voice,job(),'clip',signal);
  }
  return awaitDrain?run():exclusive(voice,signal,run);
}
