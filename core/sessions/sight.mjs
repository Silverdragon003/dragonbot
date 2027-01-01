import {randomBytes} from 'node:crypto';
import {safeCallText} from './live-context.mjs';
import {sightPolicy} from './call-options.mjs';

// Per-call, in memory only. Assemble deltas before checking a side for
// sensitive material. Never seed these turns from the companion's vault.
export function sightConversation(){
  const rows=[];
  function speech(role,delta){
    if(!['user','assistant'].includes(role)||typeof delta!=='string'||!delta)return;
    let row=rows.at(-1);
    if(!row||role==='user'&&row.assistant){
      if(!delta.trim())return;
      row={user:'',assistant:''};rows.push(row);
    }
    if(row[role].length+delta.length>4096)row.omit=true;
    if(!row.omit)row[role]+=delta;
    else row[role]='…';
    // At most three exchanges plus a question still being spoken.
    while(rows.length>(row.assistant?3:4))rows.shift();
  }
  function snapshot(){
    const recent=[];
    let currentUser='';
    const line=(s,max)=>s.trim().replace(/\s+/gu,' ').slice(-max).toWellFormed();
    for(const row of rows){
      if(row.omit||row.user&&!safeCallText(row.user)||row.assistant&&!safeCallText(row.assistant))continue;
      if(row.assistant)recent.push({user:line(row.user,240),assistant:line(row.assistant,240)});
      else currentUser=line(row.user,360);
    }
    return {recent,currentUser};
  }
  return {speech,snapshot,clear(){rows.length=0;}};
}

// Each image belongs to one live sharing epoch. Adapters supply capture,
// description and publication. Only text and frame metadata survive here.
export function createSightSession({describe,publish=()=>{},rotate=()=>{},reset=()=>{},
  signal,now=Date.now,sightTiming=sightPolicy(),turnWaitMs=5200}){
  const conversation=sightConversation();
  // Only automatic observations and streaming transcript hints are throttled.
  // A completed local transcript gets a separate one-use ticket.
  const minGap=Math.min(sightTiming.activeMs,sightTiming.idleMs)-150;
  let version=0,on=false,screen=false,job,last=-Infinity,request,unconfirmed=false;
  const seen=new Set(),frames=[];
  const previous=()=>frames.at(-1);
  const age=frame=>Math.max(0,now()-frame.at);
  function remember(item){
    if(previous()?.text===item.text)frames.pop();
    frames.push(item);
    if(frames.length>4)frames.shift();
    unconfirmed=false;
  }
  function stopFrame(renew=true){
    if(!job)return;
    const old=job;job=null;old.abort();
    if(renew)rotate();
  }
  function retireRequest(){
    if(!request)return;
    // A late upload for an interrupted or expired question must not come
    // back as an ordinary observation, even if it never began decoding.
    const old=request;request=null;
    seen.add(old.ticket);
    if(job&&job===old.task)stopFrame();
    old.resolve(null);
  }
  function cancel(switching=false){
    stopFrame(false);retireRequest();last=-Infinity;
    if(switching)rotate();else reset();
    frames.length=0;seen.clear();unconfirmed=false;
  }
  // Arm before publishing the transcript. A still already in flight, or
  // one completed before the backend starts waiting, must not win a race.
  function ask(){
    if(!on||signal.aborted)return;
    retireRequest();stopFrame();
    request={ticket:randomBytes(24).toString('hex'),...Promise.withResolvers()};
    return request.ticket;
  }
  function context(current){
    if(!on)return '';
    const lines=[];
    const stamp=f=>'约'+Math.round(age(f)/1000)+'秒前';
    if(current)lines.push('当前画面（'+stamp(current)+'拍摄）：'+current.text);
    else lines.push('本轮未取得新画面，以下仅作回忆。');
    for(const f of frames.filter(f=>(!current||f.at<current.at)&&age(f)<=120000).slice(-3).reverse()){
      lines.push('此前画面（'+stamp(f)+'，仅作回忆）：'+f.text);
    }
    return lines.join('\n');
  }
  async function forTurn(ticket,abort){
    const r=request;
    if(!r||r.ticket!==ticket)return '';
    if(abort.aborted){retireRequest();return '';}
    const interrupted=()=>{if(r===request)retireRequest();};
    const expired=()=>r.resolve(null);
    const timer=setTimeout(expired,turnWaitMs);
    abort.addEventListener('abort',interrupted,{once:true});
    try{
      const current=await r.promise;
      if(r!==request||abort.aborted)return '';
      if(!current)unconfirmed=true;
      return context(current);
    }finally{
      clearTimeout(timer);
      abort.removeEventListener('abort',interrupted);
      if(r===request)retireRequest();
    }
  }
  function latest(){
    const f=previous();
    return !job&&!unconfirmed&&f&&age(f)<=15000?context(f):'';
  }
  signal.addEventListener('abort',()=>{cancel();on=false;conversation.clear();},{once:true});
  async function clearPublished(){
    try{await publish(null,signal);}catch{} // Source changes never wait for a remote acknowledgement.
  }
  function setView(d){
    if(signal.aborted||!Number.isSafeInteger(d.version)||d.version<1||typeof d.on!=='boolean'||d.version<version)return false;
    if(d.version===version)return d.on===on&&screen===(d.on&&d.screen===true);
    const clear=on;
    cancel(on&&d.on);version=d.version;on=d.on;screen=on&&d.screen===true;
    if(clear)void clearPublished();
    return true;
  }
  async function frame(data,readImage){
    const v=data.version;
    if(!on||signal.aborted||version!==v||(readImage!==null&&typeof readImage!=='function')||typeof data.ticket!=='string'||
       !/^[a-f0-9]{48}$/.test(data.ticket)||seen.has(data.ticket))return false;
    const requester=data.ticket===request?.ticket?request:null;
    if(requester){
      // Claim before the first await. A duplicate must not preempt itself.
      seen.add(data.ticket);
      stopFrame();
    }else if(job||now()-last<minGap)return false;
    unconfirmed=true;
    if(readImage===null){requester?.resolve(null);return false;}
    const task=job=new AbortController();
    if(requester)requester.task=task;
    const capture=Object.freeze({source:screen?'screen':'camera',version:v,id:data.ticket,at:now()});
    const current=()=>job===task&&on&&version===v&&!signal.aborted;
    let accepted=null;
    try{
      const image=await readImage(task.signal);
      if(!current()||!image)return false;
      if(!requester){last=now();seen.add(capture.id);}
      const prior=previous();
      const recent=prior&&age(prior)<=120000?{previous:prior.text,previousAgeMs:age(prior)}:{previous:''};
      const answer=await describe(image,capture,task.signal,{...conversation.snapshot(),...recent});
      if(!current()||!safeCallText(answer))return false;
      const text=answer.trim().replace(/\s+/gu,' ').slice(0,360).toWellFormed();
      const observation=Object.freeze({...capture,text});
      await publish(observation,task.signal);
      if(!current())return false;
      accepted=observation;
      remember(accepted);
      return true;
    }catch{return false;}
    finally{
      if(current()){
        if(!accepted)reset();
        job=null;
      }
      requester?.resolve(accepted);
    }
  }
  return {setView,frame,ask,forTurn,latest,recollections:()=>context(null),
    speech(role,delta){if(!signal.aborted)conversation.speech(role,delta);},
    get version(){return version;},get visible(){return on;},get scene(){return previous()?.text||'';},get pending(){return !!job;}};
}
