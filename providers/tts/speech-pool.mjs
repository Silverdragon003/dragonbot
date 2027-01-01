import {speechPlan} from './live-speech.mjs';
import {bindVoice,renderSpeech,voiceCapabilities,voiceCaps} from './voice-contract.mjs';

// One scheduler per loaded voice. Do not put another job into openSpeech's
// single pending slot: it supersedes earlier requests from the same caller.
function sharedSpeaker(plan,forget){
  const users=new Set(),waiting=[],greetings=new Map();
  let busy=false,closed=false,capabilities;
  const worker=bindVoice(plan.start({waveGreeting:true,drainOnCancel:true,onClose:close}));
  const native=typeof worker.synthesize==='function';
  const ready=worker.ready.then(clip=>{
    // Pin the warmed worker's declaration for all leases. A method alone is
    // sufficient only on a legacy worker with no capability declaration.
    const caps=voiceCapabilities(worker);
    capabilities=caps.audioOutput==='clip-and-pcm24'&&!native&&typeof worker.stream!=='function'
      ?voiceCaps({tones:caps.tones,interruptible:caps.cancel==='interrupt'}):caps;
    greetings.set(plan.language,clip);
    return clip;
  });
  ready.catch(close);

  function close(error=new Error('speech closed')){
    if(closed)return;
    closed=true;
    forget();
    for(const user of users)user.close(error);
    worker.close();
  }
  function schedule(){
    if(closed||busy||!waiting.length)return;
    busy=true;
    // Collect requests arriving on different pipes in this I/O turn. An
    // in-flight sentence finishes first, then calls take priority, FIFO per lane.
    setImmediate(async()=>{
      const index=waiting.findIndex(job=>job.call);
      const [job]=waiting.splice(index<0?0:index,1);
      if(job){
        try{job.resolve(await job.run(job.signal));}
        catch(error){
          job.reject(error);
          if(native&&worker.closed)close(error);
        }
        finally{job.signal.removeEventListener('abort',job.cancel);}
      }
      busy=false;
      schedule();
    });
  }
  function enqueue(run,call,signal){
    if(closed||signal.aborted)return Promise.reject(new Error('cancelled'));
    const job={...Promise.withResolvers(),run,call,signal};
    job.cancel=()=>{
      const index=waiting.indexOf(job);
      if(index>=0)waiting.splice(index,1);
      job.reject(new Error('cancelled'));
    };
    signal.addEventListener('abort',job.cancel,{once:true});
    waiting.push(job);
    schedule();
    return job.promise;
  }
  function acquire({language,call},onClose){
    const lifetime=new AbortController();
    const voice={
      ready:ready.then(()=>{
        lifetime.signal.throwIfAborted();
        // A bilingual reference can need a second greeting.
        if(greetings.has(language)||!worker.greeting)return greetings.get(language);
        return enqueue(async signal=>{
          if(!greetings.has(language))greetings.set(language,await worker.greeting(language,signal));
          return greetings.get(language);
        },call,lifetime.signal);
      }),
      get capabilities(){return capabilities;},
      get streaming(){return capabilities?.audioOutput==='clip-and-pcm24';},
      speak({text,tone,call,segmentId,utteranceId},cancel,onChunk){
        if(onChunk&&!voice.streaming)return Promise.reject(Error('stream unavailable'));
        const signal=AbortSignal.any([lifetime.signal,cancel]);
        const segment={id:segmentId,utteranceId};
        if(native)return enqueue(stop=>renderSpeech(worker,{...segment,line:text,language,tone,signal:stop,
          streaming:!!onChunk,onChunk,awaitDrain:true}),call,signal);
        return enqueue(stop=>onChunk?worker.stream(text,tone,stop,onChunk,segment):
          worker.speak(text,tone,stop,language,segment),call,signal);
      },
      close(error){
        if(!users.delete(voice))return;
        lifetime.abort();
        if(error)onClose?.(error);
        if(!users.size)close();
      }
    };
    users.add(voice);
    return voice;
  }
  return {acquire,close};
}

export function createSpeechPool(resolve=speechPlan){
  const speakers=new Map();
  return {
    acquire(options,onClose){
      // Recheck the library inside the host. Never accept a path, command or
      // synthesis configuration from a client. An old call can keep its lease.
      const plan=resolve(options);
      if(plan.key!==options.key)throw new Error('voice changed');
      if(!speakers.has(plan.key)){
        speakers.set(plan.key,sharedSpeaker(plan,()=>speakers.delete(plan.key)));
      }
      return speakers.get(plan.key).acquire(options,onClose);
    },
    close(){for(const speaker of speakers.values())speaker.close();}
  };
}
