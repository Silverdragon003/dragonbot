import {untilAborted} from './scheduler/cancel.mjs';
import {createRuntime} from './companions/runtime.mjs';
import {looksSecret} from './memory/guards.mjs';
import {hasCallLink} from './sessions/invitation.mjs';
import {createVoiceContract} from './audio/voice-contract.mjs';
import {createCallReceipts} from './sessions/receipts.mjs';
import {createSpeechSession} from './sessions/route.mjs';
import {callDialogue} from './sessions/call-dialogue.mjs';
import {transcriptLedger} from './sessions/transcript.mjs';
import {createSightSession} from './sessions/sight.mjs';

export {createVoiceContract,voiceCaps,parseVoiceCaps} from './audio/voice-contract.mjs';
export {createScheduler} from './scheduler/scheduler.mjs';
export {createRecall} from './memory/recall.mjs';

// In-process API for a trusted host. Device ownership, identity verification,
// storage and network access belong to that host. No global registration.
export function createCompanion({id,ask,storage,recall,count,summarize,reviewCall,contextPolicy,now,
  onEvent,audio=createVoiceContract()}){
  if(typeof ask!=='function')throw new TypeError('chat model required');
  if(storage&&(typeof storage.load!=='function'||typeof storage.save!=='function'))
    throw new TypeError('synchronous storage required');
  let current;
  const profile=createRuntime({id,ask,openStorage:storage?()=>({
    load(){
      const value=storage.load();
      if(value?.then)throw new TypeError('synchronous storage required');
      return structuredClone(value);
    },
    save(record){
      const result=storage.save(structuredClone(record));
      if(result?.then||result===false)throw new Error('storage unavailable');
    }
  }):undefined,recall,count,summarize,reviewCall,
    contextPolicy,now,onEvent,canEdit:()=>current?'calling':undefined});
  const receipts=createCallReceipts({commit:profile.finishCall});
  const hooks=callDialogue(profile,{ask,localAsr:true});

  function status(){
    const {data,usage}=profile;
    return Object.freeze({id,runId:profile.runId,active:profile.active,calling:!!current,
      queued:profile.pending,turns:profile.session.length,notes:data?.notes.length??0,
      followUps:data?.followUps.length??0,calls:usage.calls,tokens:usage.tokens});
  }
  function start(){
    profile.start();
    if(!profile.active)throw new Error('companion unavailable');
    return status();
  }
  function requireActive(){
    if(!profile.active)throw new Error('companion inactive');
  }
  async function chat(text,{deliver,signal}={}){
    requireActive();
    if(typeof text!=='string'||!text.trim()||text.length>6000||looksSecret(text)||hasCallLink(text))
      throw new TypeError('invalid chat message');
    const stop=signal?AbortSignal.any([signal,profile.signal]):profile.signal;
    return profile.enqueue(()=>untilAborted(stop,async()=>{
      stop.throwIfAborted();
      const turn=profile.beginChat(text);
      turn.ctx.signal=stop;
      await turn.retrieve();
      stop.throwIfAborted();
      const result=await turn.ask(text,()=>!stop.aborted);
      if(typeof result?.out!=='string'||!result.out.trim()||result.out.length>9200||looksSecret(result.out))
        throw new Error('invalid reply');
      stop.throwIfAborted();
      // Without an external transport the return value goes to the caller.
      // A channel must positively confirm delivery before the turn is stored.
      if(deliver&&await deliver(result.out,stop)!==true)return null;
      stop.throwIfAborted();
      if(!turn.checkpoint(result.out,true)||!await turn.finish(result))throw new Error('turn not saved');
      return result.out;
    }));
  }
  async function openCall({remember=true,voice,language='zh',pcmPlayback=false,
    audioStreaming=true,modelStreaming=false}={}){
    requireActive();
    if(current)throw new Error('call already open');
    const handle=new AbortController();
    current=handle;
    try{
      const context=await hooks.readContext({remember});
      handle.signal.throwIfAborted();
      if(!context)throw new Error('call unavailable');
      const receipt=receipts.open(context,remember);
      const common={id:receipt.id,context:structuredClone(context),signal:handle.signal};
      function close(confirmed,graceful){
        if(current!==handle)return;
        current=undefined;
        handle.abort();
        return receipt.finish({graceful,turns:confirmed});
      }
      if(!voice){
        // Native audio never receives credit for a local playback ACK.
        const log=transcriptLedger({remember});
        handle.signal.addEventListener('abort',()=>log.clear(),{once:true});
        receipt.connect();
        return Object.freeze({...common,route:'native',
          transcript(event){if(!handle.signal.aborted)log.append(event);},
          async close({graceful=true}={}){await close(log.resume(),graceful);}});
      }
      const sight=createSightSession({signal:handle.signal,now:profile.now});
      const session=createSpeechSession({route:'local',voice,signal:handle.signal,language,remember,
        client:{pcmPlayback},preferences:{audioStreaming,modelStreaming},delegate:hooks.delegate,
        context,sight,now:profile.now},{audio});
      receipt.connect();
      session.start();
      return Object.freeze({...common,route:'local',
        listen:session.listen,poll:session.poll,
        control(event){
          if(!['began','played','skipped'].includes(event?.action))return false;
          return session.control(event);
        },
        async close({graceful=true}={}){await close(session.resume(),graceful);}});
    }catch(error){
      if(current===handle)current=undefined;
      handle.abort();
      throw error;
    }
  }
  async function stop(){
    profile.stop();
    current?.abort();
    current=undefined;
    receipts.discard();
    await profile.drain();
  }
  return Object.freeze({id,start,stop,status,chat,openCall,editMemory:profile.editMemory});
}
