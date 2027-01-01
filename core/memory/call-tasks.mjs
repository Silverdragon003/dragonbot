import {createTaskScope} from '../scheduler/tasks.mjs';
import {callTurns,callTicket,recoverCall,prepareCallReview,applyCallReview} from './call-review.mjs';
import {topicFingerprint} from './follow-ups.mjs';
import {noteKey} from './memory.mjs';

// A note can be pinned in place. Automatic replacements and reschedules
// create new objects, even if their timestamp and display number are equal.
function basis(data){
  return {notes:new Map(data.notes.map(n=>[n,!!n.pinned])),topics:new Set(data.followUps)};
}
// Resolve conflicts by the verified replacement target or the exact topic
// ID, never by asking another model to guess whether two plans are the same.
function conflicts(prior,data,ticket,proposal){
  const current=basis(data),blocked=new Set();
  const updated=data.notes.filter(n=>prior.notes.get(n)!==!!n.pinned);
  const topics=new Set(ticket.excludedTopics);
  for(const f of data.followUps)if(!prior.topics.has(f))topics.add(topicFingerprint(f.topic));
  for(const edit of proposal.edits){
    if(edit.before&&current.notes.get(edit.before)!==prior.notes.get(edit.before))blocked.add(edit.turn);
  }
  for(const f of proposal.followUps)if(topics.has(topicFingerprint(f.topic)))blocked.add(f.turn);
  // "Remind me then" may be in a different utterance from the actual plan.
  // Exclude proposals that copied the disputed note or topic intact.
  const items=[...proposal.edits,...proposal.followUps];
  const revoked=items.filter(item=>blocked.has(item.turn))
    .map(item=>noteKey(item.text??item.topic)).filter(s=>s.length>=2);
  for(const item of items){
    const text=noteKey(item.text??item.topic);
    if(revoked.some(s=>text.includes(s)))blocked.add(item.turn);
  }
  if(!blocked.size)for(let turn=1;turn<=ticket.turns;turn++)blocked.add(turn);
  return {updated,blocked,proposal};
}

function reconcile({updated,blocked,proposal},fresh){
  // A retry cannot move a rejected proposal to another turn, use its old
  // array index for a new note, or recover a deleted item under a new name.
  // An ambiguous conflict invalidates the entire call as evidence.
  const independent=turn=>!blocked.has(turn);
  const edits=fresh.edits.filter(e=>independent(e.turn)&&proposal.edits.some(old=>
    old.turn===e.turn&&old.text===e.text&&old.quote===e.quote&&old.before===e.before));
  const followUps=fresh.followUps.filter(f=>independent(f.turn)&&proposal.followUps.some(old=>
    old.turn===f.turn&&old.topic===f.topic&&old.quote===f.quote&&old.at===f.at));
  // Free-form recaps have no per-turn proof. Only a recap supported in full
  // by a newly accepted note can survive a conflict. Rebuild vectors lazily.
  const verified=updated.some(n=>noteKey(n.text)===noteKey(fresh.summary.text));
  return {summary:fresh.summary,edits,followUps,verified};
}

// The authenticated vault already partitions app/account identities. Within
// that vault the fingerprinted range is the v2 job ID. Consuming pendingCalls
// in the same atomic save as the review is the durable commit receipt.
export function createCallTasks({now,get,enqueue,archive,save,reviewCall,recall}){
  const scope=createTaskScope(enqueue),jobs=new Map();
  let receipts=new WeakMap();
  function cancel(){
    receipts=new WeakMap();
    jobs.clear();
    scope.cancel();
  }
  function authorize(context,remember){
    if(remember===true){
      const {stamp,connection,owner}=get();
      receipts.set(context,{stamp,connection,owner});
    }
    return context;
  }
  function beforeSave(next,internal){
    for(const [ticket,job] of jobs){
      if(!next.pendingCalls.includes(ticket))continue;
      const prior=job.basis;
      const notesChanged=prior.notes.size!==next.notes.length||next.notes.some(n=>prior.notes.get(n)!==!!n.pinned);
      const topicsChanged=prior.topics.size!==next.followUps.length||next.followUps.some(f=>!prior.topics.has(f));
      if(!notesChanged&&!topicsChanged)continue;
      job.basis=basis(next);
      // Disabling outreach already revokes allowFollow on each pending
      // ticket. It does not invalidate the call summary or long-term notes.
      if(internal||!notesChanged&&!next.enabled)continue;
      job.revision++;
      // Mark the old evidence non-recoverable in the SAME encrypted save as
      // the QQ change. A crash drops the draft, never the saved conversation.
      ticket.retried=true;
    }
  }
  function schedule(ticket,turns){
    const {data,owner}=get();
    const job={basis:basis(data),revision:0,recovered:!!ticket.retried};
    jobs.set(ticket,job);
    let conflict;
    const id=[ticket.start,ticket.turns,ticket.signature].join('/');
    return scope.schedule(id,{
      current(){
        const state=get();
        return state&&state.owner===owner&&state.data.pendingCalls.includes(ticket);
      },
      read:()=>({prior:job.basis,revision:job.revision}),
      prepare(snapshot,signal){
        if(ticket.at>now()||snapshot.revision!==(conflict?.revision??0))return;
        if(conflict?.blocked.size===turns.length&&!conflict.updated.length)return;
        return prepareCallReview({data:get().data,turns,at:ticket.at,signal,recall,reviewCall,
          updated:conflict?.updated,excludedTurns:conflict?.blocked});
      },
      commit(snapshot,result,attempt){
        const {data,allowFollow}=get();
        if(ticket.at>now())result=null;
        if(snapshot.revision!==job.revision){
          if(result&&!attempt&&!job.recovered){
            conflict={...conflicts(snapshot.prior,data,ticket,result),revision:job.revision};
            return 'retry';
          }
          result=null;
        }
        if(result&&conflict)result=reconcile(conflict,result);
        // v2 expires each follow-up against its original due time. The
        // summary and long-term memories have no such expiry.
        const next=result?applyCallReview(data,result,ticket.allowFollow&&allowFollow,now(),ticket.excludedTopics):{...data};
        if(result?.verified===false)next.callSummary=data.callSummary;
        next.pendingCalls=data.pendingCalls.filter(t=>t!==ticket);
        next.callReviewFailed=!result||result.verified===false;
        jobs.delete(ticket);
        save(next);
      }
    });
  }
  function archiveCall(pairs,from){
    // A context is issued by this run at pickup and consumed once. Neither a
    // copy of its public fields nor a replay of onClosed can grant consent.
    const grant=receipts.get(from);
    if(!grant)return;
    receipts.delete(from);
    const turns=callTurns(pairs);
    if(!turns.length)return;
    const at=now(),run=receipts;
    return enqueue(()=>{
      const state=get();
      if(!state||run!==receipts||state.stamp!==grant.stamp||state.connection!==grant.connection||state.owner!==grant.owner)return;
      const {data,session,allowFollow}=state;
      const ticket=reviewCall&&callTicket((data.digest?.turns||0)+session.length,turns,at,allowFollow);
      const next={...data,waiting:false};
      if(ticket)next.pendingCalls=[...data.pendingCalls,ticket];
      if(!archive(next,turns))return {stored:false};
      return {stored:true,review:ticket?schedule(ticket,turns):undefined};
    });
  }
  async function finish(pairs,from){
    return (await archiveCall(pairs,from))?.review;
  }
  function restore(){
    const state=get();
    if(!reviewCall||!state?.data.pendingCalls.length)return;
    const {data,session}=state;
    const ready=[];
    let end=0;
    for(const entry of data.pendingCalls){
      if(!entry||entry.retried||entry.excludedTopics?.length||typeof entry.allowFollow!=='boolean')continue;
      const turns=recoverCall(entry,session,data.digest);
      if(!turns.length||entry.start<end||entry.at>now())continue;
      const offset=entry.start-(data.digest?.turns||0);
      if(!session.slice(offset,offset+entry.turns).every(t=>t.source==='call'))continue;
      ready.push({ticket:{...entry,retried:true},turns});
      end=entry.start+entry.turns;
    }
    // A restart spends the same single retry as a live revision conflict.
    const next={...data,pendingCalls:ready.map(r=>r.ticket)};
    if(ready.length<data.pendingCalls.length)next.callReviewFailed=true;
    if(save(next))for(const job of ready)schedule(job.ticket,job.turns);
  }
  return {authorize,archiveCall,finish,beforeSave,restore,cancel,waitForReviews:scope.drain};
}
