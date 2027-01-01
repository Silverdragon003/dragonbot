import {randomUUID} from 'node:crypto';
import {createSerialLane} from '../scheduler/lane.mjs';
import {createUsage} from '../events/usage.mjs';
import {createContext,readDigest} from '../memory/context.mjs';
import {createMemoryEditor} from '../memory/editor.mjs';
import {readCallSummary} from '../memory/call-review.mjs';
import {createCallTasks} from '../memory/call-tasks.mjs';
import {createRecall} from '../memory/recall.mjs';
import {clearFollowUps,restoreFollowUps} from '../memory/follow-ups.mjs';
import {initial,daily,delay,savedTurns,context} from '../memory/memory.mjs';
import {recentCallPairs} from '../sessions/live-context.mjs';
import {beginChat} from '../sessions/chat.mjs';

// Internal composition surface. The owning process provides ports once, before
// startup. Do not hand this authority (including the record) to an extension.
export function createRuntime({
  id,now=Date.now,owner=()=>id,openStorage,prepareRecord,afterEdit,editor,
  canEdit=()=>undefined,allowFollow=()=>false,ask,reviewCall,count,summarize,
  contextPolicy,recall=createRecall(),state=()=>{},onEvent,rehearsal=false
}){
  if(typeof id!=='string'||!id.trim()||id.length>128)throw new TypeError('companion id');
  const messages=createSerialLane(),commits=createSerialLane();
  const pending=()=>messages.pending+commits.pending;
  async function drain(){
    do{await Promise.all([messages.drain(),commits.drain()]);}while(pending());
  }
  const usage=createUsage(id,onEvent);
  const memory=createContext({count,summarize,policy:contextPolicy,now});
  const edit=editor??createMemoryEditor(contextPolicy,now);
  let runId=randomUUID(),epoch=0,stamp=0;
  let data,storage,session=[],fault=false,running=false;
  let lifetime=new AbortController();
  const active=()=>running&&!!data&&!fault;

  const reviews=createCallTasks({
    now,recall,enqueue:commits.enqueue,
    get:()=>active()?{data,session,owner:owner(),stamp,connection:epoch,
      allowFollow:!!data.enabled&&allowFollow()}:null,
    archive(next,turns){
      delay(next,now());
      const before=session;
      session=[...session,...turns];
      if(!save(next)){session=before;return false;}
      if(!messages.pending)state('online');
      return true;
    },
    save(next){
      const saved=save(next,true);
      if(saved&&pending()===1)state('online');
      return saved;
    },
    reviewCall:reviewCall&&(input=>usage.measure(runId,'review',()=>reviewCall(input)))
  });

  function save(next=data,review=false){
    if(fault||!next||lifetime.signal.aborted)return false;
    try{
      reviews.beforeSave(next,review);
      recall.prune(next);
      next.turns=savedTurns(session);
      storage?.save(next);
      data=next;
      return true;
    }catch{
      fault=true;
      state('memoryError');
      return false;
    }
  }
  function load(){
    if(data||fault||(!owner()&&!running))return;
    try{
      storage=openStorage?.(owner());
      const existing=storage?.load();
      const loaded=existing??initial(now());
      prepareRecord?.(loaded,!!existing);
      loaded.digest=readDigest(loaded.digest,contextPolicy);
      loaded.callSummary=readCallSummary(loaded.callSummary);
      if(!Array.isArray(loaded.pendingCalls))loaded.pendingCalls=[];
      if(!rehearsal)restoreFollowUps(loaded,now());
      data=loaded;
      session=savedTurns(data.turns);
      daily(data,now());
      save();
    }catch{fault=true;}
  }
  function start(){
    if(running)return false;
    if(lifetime.signal.aborted)lifetime=new AbortController();
    running=true;
    load();
    if(active())reviews.restore();
    return active();
  }
  function invalidate(){
    stamp++;
    reviews.cancel();
  }
  function stop(){
    running=false;
    epoch++;
    runId=randomUUID();
    invalidate();
    lifetime.abort();
  }
  function clear(){
    session=[];
    clearFollowUps(data);
    data.previous='';
    data.digest=null;
    memory.reset();
    data.callSummary=null;
    data.pendingCalls=[];
    data.callReviewFailed=false;
  }
  function editMemory(req){
    if(!active()||!storage)return {result:'offline'};
    return edit(data,req,epoch,change=>{
      if(pending())return 'busy';
      const blocked=canEdit();
      if(blocked&&blocked!=='calling')return blocked;
      if(data.pendingCalls?.length)return 'review';
      if(blocked)return blocked;
      const next={...data,...change};
      try{
        if(change.notes)recall.prune(next);
        storage.save(next);
      }catch{return 'storage';}
      data=next;
      stamp++;
      const reset=!change.followUps&&(!change.notes||change.turns||change.digest||change.callSummary);
      if(reset){
        if(change.turns)session=change.turns.slice();
        memory.reset();
      }
      afterEdit?.(reset);
      state('online');
    });
  }
  function commit(next,tail){
    const before={digest:data.digest,turns:data.turns,session};
    data.digest=next;
    session=tail;
    if(save())return true;
    data.digest=before.digest;
    data.turns=before.turns;
    session=before.session;
    return false;
  }
  function converse(query,ctx,live){
    // While the model summarizes the initial snapshot, a completed call
    // may append confirmed turns. Never overwrite that suffix on compression.
    const run=runId,source=session,prior=data.digest;
    const publish=(next,tail)=>{
      if(prior!==data.digest||source.length>session.length)return false;
      if(source!==session){
        if(!source.every((turn,i)=>turn===session[i]))return false;
        tail=tail.concat(session.slice(source.length));
      }
      return commit(next,tail);
    };
    const signal=ctx.signal?AbortSignal.any([ctx.signal,lifetime.signal]):lifetime.signal;
    return memory.run({turns:source,digest:prior,query,ctx:{...ctx,signal},ask,commit:publish,
      live:()=>runId===run&&!fault&&!signal.aborted&&live(),
      onStart:name=>{usage.start();state(name);},onSpent:r=>usage.spent(r,run,ctx.mode)});
  }
  async function readContext({remember=true}={},extra=()=>({})){
    if(!active())return null;
    const version=stamp,connection=epoch;
    const turns=recentCallPairs(session);
    const notes=data.notes.length?await recall.search(data,turns.at(-1)?.user||'',{turns}):[];
    if(!active()||version!==stamp||connection!==epoch)return null;
    const {time,callSummary}=context(data,now(),'chat');
    return reviews.authorize({...extra(data),stamp,connection,time,callSummary,
      ...structuredClone({notes,turns}),hasEarlier:session.length>turns.length,
      previous:data.previous,digest:data.digest?.text},remember);
  }
  const profile=Object.freeze({
    id,now,usage,memory,recall,load,start,stop,clear,invalidate,editMemory,readContext,
    archiveCall:reviews.archiveCall,finishCall:reviews.finish,waitForReviews:reviews.waitForReviews,
    save,converse,enqueueMessage:messages.enqueue,drain,
    beginChat:(text,flags)=>beginChat(profile,text,flags),
    get pending(){return pending();},get epoch(){return epoch;},get stamp(){return stamp;},
    get runId(){return runId;},get signal(){return lifetime.signal;},
    get active(){return active();},get data(){return data;},get session(){return session;},
    get fault(){return fault;},get running(){return running;},get persistent(){return !!storage;}
  });
  return profile;
}
