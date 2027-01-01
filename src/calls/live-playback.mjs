import {randomUUID} from 'node:crypto';

// Only the playback ID goes to the phone. The engine receives a separate
// segment ID and the common utterance ID of all phrases in the same reply.
export function speechSegment(utteranceId=randomUUID()){
  return {id:randomUUID(),segmentId:randomUUID(),utteranceId,started:false};
}

// A call has one offered clip, even when the next phrase is already being
// synthesized. Neither prefetch nor a late callback can claim its receipts.
export function createPlayback(publish,control,{legacyClip=false}={}){
  let current,pcm,complete,deadline;
  function clear(){
    clearTimeout(deadline);deadline=undefined;
    if(current)current.closed=true;
    current=null;
  }
  function offer(part,packet){
    if(part.closed||part.signal?.aborted||current&&current!==part)return;
    current=part;
    pcm=packet.type==='pcm';
    complete=Number.isFinite(packet.duration)&&packet.duration>0;
    // The synthesis deadline is separate. Start the device deadline only
    // once the offered audio is complete, including any prefetched chunks.
    if(!deadline&&complete){
      deadline=setTimeout(()=>control({action:'skipped',id:part.id}),packet.duration+18000);
      deadline.unref?.();
    }
    publish(packet);
  }
  function receipt(event,ending=false){
    const part=current;
    if(!part||part.signal?.aborted||event?.id!==part.id)return;
    // The optional final receipt never invokes the old listen-only client's
    // unstarted-clip exception, even for a complete whole-file offer.
    if(ending&&(event.action!=='played'||!part.started||!complete))return;
    if(event.action==='began'){
      if(part.started)return 'duplicate';
      part.started=true;
      return 'began';
    }
    if(event.action!=='played'&&event.action!=='skipped')return;
    if(event.action==='played'&&pcm&&(!part.started||!complete))return;
    // Older listen-only clients can finish a whole clip before their start
    // ACK arrives. Other routes release an unstarted clip without credit.
    const played=event.action==='played'&&(part.started||legacyClip&&!pcm);
    clear();
    return played?'played':'skipped';
  }
  return {offer,receipt,clear,get current(){return current;}};
}
