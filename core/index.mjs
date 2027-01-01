import {untilAborted} from './scheduler/cancel.mjs';
import {createOutreach} from './companions/outreach.mjs';
import {createRuntime} from './companions/runtime.mjs';
import {looksSecret} from './memory/guards.mjs';
import {hasCallLink} from './sessions/invitation.mjs';
import {createVoiceContract} from './audio/voice-contract.mjs';
import {createCallReceipts} from './sessions/receipts.mjs';
import {createSpeechSession} from './sessions/route.mjs';
import {callDialogue} from './sessions/call-dialogue.mjs';
import {transcriptLedger} from './sessions/transcript.mjs';
import {localSession} from './sessions/local-input.mjs';
import {createSightSession} from './sessions/sight.mjs';

export {createVoiceContract,voiceCaps,parseVoiceCaps} from './audio/voice-contract.mjs';
export {createScheduler} from './scheduler/scheduler.mjs';
export {createRecall} from './memory/recall.mjs';

// In-process API for a trusted host. Device ownership, identity verification,
// storage and network access belong to that host. No global registration.
export function createCompanion({id,ask,storage,recall,count,summarize,reviewCall,contextPolicy,now,
  onEvent,outreach,audio=createVoiceContract()}){
  if(typeof ask!=='function')throw new TypeError('chat model required');
  if(storage&&(typeof storage.load!=='function'||typeof storage.save!=='function'))
    throw new TypeError('synchronous storage required');
  if(outreach&&(!storage||typeof outreach.available!=='function'||typeof outreach.deliver!=='function'))
    throw new TypeError('outreach requires storage and a channel');
  let current,sequence=0,plan;
  const available=()=>profile.active&&outreach?.available()===true;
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
    contextPolicy,now,onEvent,allowFollow:available,
    canEdit:()=>current?'calling':plan?.busy?'busy':undefined});
  // No timer or transport is implied by constructing a companion. A host
  // with a durable profile can opt in and tick its own shared scheduler.
  if(outreach)plan=createOutreach(profile,{
    channel:{
      available,connection:()=>profile.runId,sequence:()=>sequence,
      send(text,valid,signal,requestId){
        if(!valid())return false;
        return outreach.deliver(text,{valid,signal,requestId});
      },
      sources(){}
    },
    receipts:()=>null,calling:()=>!!current,
    topics:{available:()=>false},discover:async()=>null,state(){},onRecall(){}
  });
  async function checkIn(){
    requireActive();
    await plan?.tick();
  }
  const receipts=createCallReceipts({commit:profile.archiveCall});
  const hooks=callDialogue(profile,{ask,localAsr:true});

  function status(){
    const {data,usage}=profile;
    return Object.freeze({id,runId:profile.runId,active:profile.active,calling:!!current,
      queued:profile.pending,reviews:data?.pendingCalls.length??0,turns:profile.session.length,notes:data?.notes.length??0,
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
    stop.throwIfAborted();
    sequence++;
    // Let a caller abandon its own queue wait without disturbing the speaker.
    // The inner gate prevents an abandoned turn from ever reaching the model.
    return untilAborted(stop,()=>profile.enqueueMessage(()=>untilAborted(stop,async()=>{
      stop.throwIfAborted();
      if(plan?.outbound)await plan.outbound;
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
    })));
  }
  async function openCall({remember=true,voice,language='zh',pcmPlayback=false,
    audioStreaming=true,modelStreaming=false,recognizer,describeFrame}={}){
    if(typeof remember!=='boolean'||!['ja','zh'].includes(language)||
       voice!=null&&typeof voice.synthesize!=='function'||
       recognizer!=null&&(!voice||typeof recognizer.recognize!=='function'||typeof recognizer.close!=='function')||
       describeFrame!=null&&(!voice||typeof describeFrame!=='function'))throw TypeError('invalid call options');
    requireActive();
    if(current)throw new Error('call already open');
    const handle=new AbortController();
    current=handle;
    sequence++;
    try{
      const context=await untilAborted(handle.signal,()=>hooks.readContext({remember}));
      handle.signal.throwIfAborted();
      if(!context)throw new Error('call unavailable');
      const receipt=receipts.open(context,remember);
      const common={id:receipt.id,context:structuredClone(context),signal:handle.signal};
      async function close(confirmed,graceful){
        if(current!==handle)return;
        current=undefined;
        handle.abort();
        // Wait for the archive and its recovery ticket, never a second model.
        const result=await receipt.finish({graceful,turns:confirmed});
        if(result?.stored===false)throw Error('call not saved');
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
      const sight=createSightSession({describe:describeFrame,signal:handle.signal,now:profile.now});
      const session=createSpeechSession({route:'local',voice,signal:handle.signal,language,remember,
        client:{pcmPlayback},preferences:{audioStreaming,modelStreaming},delegate:hooks.delegate,
        context,sight,now:profile.now},{audio});
      const input=recognizer&&localSession({recognizer,hybrid:session,remember,sight,
        signal:handle.signal,now:profile.now,onClosed(){}});
      if(input)handle.signal.addEventListener('abort',input.close,{once:true});
      receipt.connect();
      session.start();
      return Object.freeze({...common,route:'local',poll:session.poll,
        // Each call has a single owner for transcription. Captures are
        // supplied lazily, after checking this call's sequence and epoch.
        ...(input?{hear:input.hear}:{listen:session.listen}),
        ...(describeFrame?{
          setView(view){return session.control({...view,action:'camera'});},
          frame:sight.frame
        }:{}),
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
    sequence++;
    profile.stop();
    current?.abort();
    current=undefined;
    receipts.discard();
    await profile.drain();
  }
  return Object.freeze({id,start,stop,status,chat,openCall,checkIn,waitForReviews:profile.waitForReviews,editMemory:profile.editMemory});
}
