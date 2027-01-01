'use strict';

// All modes share the same monotonic clock. nextAt enforces user settings;
// ordinaryAt is the extra delay for unanswered remarks only.
window.AstraTopics=function({offer,withdraw,ready,now=()=>performance.now(),makeId}){
  let enabled=true,ideas=false,quietAt=now(),nextAt=0,pending=null,checks=0,loudSince=null;
  let ordinaryAt=0,unanswered=0,sceneUntil=0,sceneAt=0,sceneGapMs=60000,retryMs=[30000,90000,180000];
  let quietMs=6000,intervalMs=30000,cooldownMs=30000,limit=30,configured=false;
  let paused=false,words='',heardAt=-Infinity;
  const available=()=>enabled&&!paused;
  function clearWords(){words='';heardAt=-Infinity;}
  // Short, explicit requests from the caller can pause small talk. Never
  // turn on a switch the user turned off, and never consume a normal reply.
  function hear({delta,start_ms:start,end_ms:end}){
    if(!enabled||typeof delta!=='string'||!delta.trim())return false;
    const t=Number.isFinite(start)?start:now();
    if(t-heardAt>2200||t<heardAt-1200)words='';
    heardAt=Number.isFinite(end)?end:t;
    words=(words+delta).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');
    const change=paused?
      /可以(?:继续)?(?:说话|聊|说了)|(?:继续|接着|恢复|重新开始)(?:聊天|聊吧|搭话|说吧)|我忙完了|もう話していい|youcantalknow/u:
      /(?:先别|不要|暂时别|别再|别)(?:主动)?(?:搭话|说话|打扰我|跟我说话)|(?:^|先|请|你|让(?:我|咱们))安静(?:一会|一下|点|陪我)|让我(?:先)?专心|暂停主动搭话|静かにして|pleasebequiet/u;
    if(!change.test(words)){words=words.slice(-20);return false;}
    clearWords();paused=!paused;cancel();return true;
  }
  function configure(policy){
    if(configured||checks||!policy)return;
    configured=true;
    enabled=policy.enabled!==false;
    ideas=policy.ideas===true;
    const within=(n,min,max,fallback)=>Number.isSafeInteger(n)&&n>=min&&n<=max?n:fallback;
    quietMs=within(policy.quietMs,3000,60000,quietMs);
    intervalMs=within(policy.intervalMs,15000,300000,intervalMs);
    cooldownMs=within(policy.cooldownMs,0,600000,cooldownMs);
    sceneGapMs=within(policy.sceneGapMs,60000,600000,sceneGapMs);
    if(Array.isArray(policy.retryMs)&&policy.retryMs.length===3&&
       policy.retryMs.every((n,i,a)=>Number.isSafeInteger(n)&&n>=15000&&n<=600000&&(!i||n>=a[i-1])))
      retryMs=policy.retryMs.slice();
    limit=within(policy.limit,1,240,limit);
    quietAt=now();
  }
  function cancel(){
    quietAt=now();loudSince=null;sceneUntil=0;
    const old=pending;pending=null;
    if(old)withdraw(old.id);
  }
  function caller(){
    unanswered=0;ordinaryAt=0;sceneAt=0;cancel();
  }
  function speaking(){
    if(pending){
      if(now()<pending.until)unanswered=Math.min(unanswered+1,retryMs.length);
      pending=null;
    }
    // Native playback has no explicit finish acknowledgement. Its level
    // meter and transcript keep the cooldown anchored to the last sound.
    finished();
  }
  function finished(){
    quietAt=now();
    if(unanswered){
      nextAt=Math.max(nextAt,quietAt+cooldownMs);
      ordinaryAt=quietAt+retryMs[unanswered-1];
    }
  }
  function valid(id){
    return available()&&!!pending&&pending.id===id&&ready()&&now()<pending.until;
  }
  function tick(busy=false,mic=false,changed=false,stable=true){
    const t=now();
    if(!available()||!ready()){cancel();return;}
    // Silence can be a deliberate pass. Don't ping Live again just to expire it.
    if(pending&&t>=pending.until)pending=null;
    // A settled change may arrive before the quiet/interval gates open.
    // Never hold one through a long cooldown or reuse it for another offer.
    if(!stable){
      sceneUntil=0;
      if(pending?.scene)cancel();
    }else if(changed&&!pending&&!mic&&!busy&&t>=sceneAt)sceneUntil=t+15000;
    // Protect the gap before recognition catches up with a new speaker.
    // Brief noise only delays an opportunity, never stops an audible reply.
    loudSince=mic?(loudSince??t):null;
    if(mic&&pending&&t-loudSince>=300){cancel();return;}
    if(busy||mic){quietAt=t;return;}
    if(pending||t<nextAt||t-quietAt<quietMs||checks>=limit)return;
    const scene=t<sceneUntil;
    if(t<ordinaryAt){
      if(!scene||t<sceneAt)return;
      // Charge for the opportunity even when the model passes. A video
      // with a succession of long, static shots cannot bypass every delay.
      sceneAt=t+sceneGapMs;
    }
    sceneUntil=0;
    const id=makeId();
    pending={id,scene,until:t+14000};
    nextAt=t+intervalMs;checks++;
    // A silent decision shouldn't collapse back to frequent checks, or
    // count as another unanswered line. A fresh scene gets one opportunity.
    if(unanswered&&t>=ordinaryAt)ordinaryAt=t+retryMs[unanswered-1];
    try{
      Promise.resolve(offer(id,{scene,unanswered})).then(ok=>{
        if(!ok&&pending?.id===id)cancel();
      },()=>{if(pending?.id===id)cancel();});
    }catch{cancel();}
  }
  return {configure,cancel,caller,hear,clearWords,speaking,finished,tick,valid,
    toggle(){enabled=!available();clearWords();paused=false;cancel();return enabled;},
    get ideas(){return ideas;},get paused(){return paused;},get enabled(){return available();}};
};

// Read a short live level locally, without recording, sending, or monitoring
// the microphone through the speakers. Transcripts still work without Web Audio.
window.AstraLevel=function(context,stream){
  if(!context||!stream)return null;
  try{
    const source=context.createMediaStreamSource(stream);
    const meter=context.createAnalyser();meter.fftSize=2048;
    source.connect(meter);
    const samples=new Uint8Array(meter.fftSize);
    return {
      audible(){
        if(context.state!=='running')return false;
        meter.getByteTimeDomainData(samples);
        let power=0;
        for(const byte of samples)power+=(byte-128)**2;
        return power/samples.length>10;
      },
      close(){source.disconnect();meter.disconnect();}
    };
  }catch{return null;}
};
