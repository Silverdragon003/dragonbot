import {untilAborted} from '../scheduler/cancel.mjs';

// One recognizer per answered call. Its adapter opens the audio lazily so
// a rejected/replayed packet never reaches the decoder. A phrase starts at
// its first packet's sequence number; continuations keep that phrase ID.
export function localSession({recognizer,hybrid,sight,remember,signal,onClosed,now=Date.now,timing=false}){
  let busy=false,closed=false,last=0,group=0,draft='',begin=0,prior=0;
  const start=now();
  function close(){
    if(closed)return;
    closed=true;draft='';
    try{Promise.resolve(recognizer.close()).catch(()=>{});}catch{}
    const turns=remember?hybrid.resume():[];
    hybrid.stop();
    onClosed({graceful:true,turns});
  }
  async function hear({seq,phrase,more},readAudio){
    if(closed||signal.aborted||busy||!Number.isSafeInteger(seq)||seq<=last||
       !Number.isSafeInteger(phrase)||phrase<1||phrase>seq||typeof more!=='boolean'||
       (phrase<=last&&phrase!==group))return false;
    busy=true;
    let pcm;
    try{
      pcm=await readAudio();
      if(!(pcm instanceof Uint8Array)||!pcm.length||closed||signal.aborted)return false;
      const end=Math.max(prior+1,now()-start);
      if(phrase!==group||seq!==last+1||end-prior>23000){
        draft='';group=phrase;begin=Math.max(0,end-Math.round(pcm.length/32));
      }
      last=seq;prior=end;
      // Only the final packet contributes to the latency after speech ends.
      const measure=timing&&!more?{seq,at:performance.now()}:null;
      const words=await untilAborted(signal,()=>recognizer.recognize(pcm,signal));
      if(measure)measure.asrMs=performance.now()-measure.at;
      if(closed||signal.aborted)return false;
      if(typeof words!=='string')throw Error('invalid transcript');
      draft=(draft+words).slice(0,1301);
      // Intermediate transcripts never authorize a reply or a new view.
      // Consume the utterance before notifying the downstream session.
      if(more)return true;
      const delta=draft;
      draft='';group=0;
      if(delta)hybrid.listen({type:'session.input_transcript.delta',event_id:'mic_'+seq,
        start_ms:begin,end_ms:end,delta,...(measure?{measure}:{})});
      return true;
    }catch{
      // Before the audio opens a failed request may be retried. Once a
      // fragment reached the decoder, its draft cannot cross a failure.
      if(last===seq){draft='';group=0;}
      return false;
    }finally{
      busy=false;
      if(pcm instanceof Uint8Array)pcm.fill(0);
    }
  }
  return {sight,hear,close,get closed(){return closed||recognizer.closed;}};
}
