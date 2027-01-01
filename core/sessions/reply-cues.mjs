import {voiceFeed} from './live-hybrid.mjs';
import {safeCallText} from './live-context.mjs';

// Audio is lossless, reactions are ephemeral. A separate latest-value feed
// prevents a late classification from ever replacing a voice or caption packet.
export function reactionFeed({choices,judge,signal,now=Date.now,settleMs=760}){
  const feed=voiceFeed(),jobs=new Map();
  let timer,part='',speaker;
  const clear=()=>{clearTimeout(timer);part='';speaker=undefined;};
  function cancel(side){
    jobs.get(side)?.abort();
    jobs.delete(side);
  }
  function reset(){
    clear();cancel('input');cancel('output');
  }
  signal.addEventListener('abort',()=>{reset();feed.close();},{once:true});
  function decide(side,text,id='',parent){
    if(signal.aborted||parent?.aborted||!choices[side]||!safeCallText(text)||!/[\p{L}\p{N}]/u.test(text))return;
    if(side==='input')cancel('output');
    cancel(side);
    const task=new AbortController(),at=now();
    jobs.set(side,task);
    const until=parent?AbortSignal.any([task.signal,parent]):task.signal;
    const finish=reaction=>{
      if(jobs.get(side)!==task)return;
      jobs.delete(side);
      if(until.aborted||signal.aborted)return;
      if(side==='output')cancel('input');
      feed.publish({at,side,id,reaction:reaction??null});
    };
    void Promise.resolve().then(()=>until.aborted?undefined:judge(choices[side],text,{signal:until})).then(finish,()=>finish());
  }
  // The realtime transport may send deltas, a final transcript, or both.
  // Flush once per speaker boundary, final marker or unmarked pause.
  function flush(side=speaker){
    if(!part||side!==speaker)return;
    const text=part;
    clear();decide(side,text);
  }
  function fragment(side,delta,done=false){
    if(signal.aborted)return;
    if(speaker!==side)flush();
    if(!part&&side==='input'&&delta.trim())cancel('output');
    speaker=side;part=(part+delta).slice(0,1800).toWellFormed();
    clearTimeout(timer);
    if(done)flush(side);
    else timer=setTimeout(flush,settleMs);
  }
  return {decide,fragment,flush,reset,cancel,
    async poll(after,abort){
      const snap=await feed.poll(after,abort);
      if(!snap||!snap.seq)return null;
      const {at,...value}=snap.value;
      return {seq:snap.seq,value:{...value,ageMs:Math.max(0,now()-at)}};
    },
    get version(){return feed.version;}
  };
}
