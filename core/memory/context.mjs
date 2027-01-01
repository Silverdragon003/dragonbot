import {history,restorable,looksSecret} from './memory.mjs';

// Legacy defaults for clients without an explicit policy. Keep output room independent of
// the service's separate input cap. No message-count or character cutoff.
export const limits=Object.freeze({
  window:1_050_000,maxInput:922_000,reserve:8192,trigger:0.82,keep:0.15,
  batchTokens:180_000,summaryChars:3500
});
export function threshold(policy=limits){
  return Math.floor(Math.min(policy.maxInput-policy.reserve,policy.window*policy.trigger));
}
const checkpoints=new WeakMap();
export function roughText(s){
  if(!s)return 0;
  // Only for scheduling a server count and choosing whole turns. No local
  // characters-to-tokens ratio is trusted as a hard model limit.
  const n=s.length,bytes=Buffer.byteLength(s);
  return Math.ceil(n*0.29+(bytes-n)*0.30);
}
function weight(turn){
  const memo=checkpoints.get(turn);
  if(memo&&memo.user===turn.user&&memo.assistant===turn.assistant)return memo;
  const {user,assistant}=turn;
  const item={user,assistant,tokens:roughText(user)+roughText(assistant)+12,
    chars:Array.from(user).length+Array.from(assistant).length,
    ceiling:Buffer.byteLength(JSON.stringify([user,assistant]))+32};
  checkpoints.set(turn,item);
  return item;
}
export function historySize(turns){
  let tokens=0,chars=0,ceiling=0;
  for(const turn of turns){
    const w=weight(turn);
    tokens+=w.tokens;chars+=w.chars;ceiling+=w.ceiling;
  }
  return {tokens,chars,ceiling};
}
export function validSummary(s,policy=limits){
  return typeof s==='string'&&s.trim().length>=2&&Array.from(s).length<=policy.summaryChars&&
    !looksSecret(s)&&!/(?:https?:\/\/|data:image\/|[\u0000-\u0008\u000b\u000c\u000e-\u001f]|[^\s@]@[\p{L}\p{N}.-]+\.[\p{L}\p{N}]+|(?:\d[ .-]?){11,})/iu.test(s);
}
export function readDigest(value,policy=limits){
  if(value==null)return null;
  if(!validSummary(value.text,policy)||!Number.isSafeInteger(value.turns)||value.turns<1||
     !Number.isSafeInteger(value.passes)||value.passes<1)throw new Error('invalid conversation summary');
  return {text:value.text,turns:value.turns,passes:value.passes};
}

// Return the start of the newest consecutive block that fits. Never split a
// question and its confirmed answer. Always keep at least the latest turn.
export function tailStart(turns,budget,metric='tokens'){
  let used=0,start=turns.length;
  while(start>0){
    const amount=weight(turns[start-1])[metric];
    if(used+amount>budget&&start<turns.length)break;
    used+=amount;start--;
  }
  return start;
}
export function* batches(turns,policy=limits){
  // A rolling summary limits each summarization request, including in a
  // backlog after an outage. Also bound JSON bytes for unusual tokenizers.
  let batch=[],tokens=0,bytes=0;
  for(const turn of turns){
    if(!restorable(turn))continue;
    const w=weight(turn);
    if(batch.length&&(tokens+w.tokens>policy.batchTokens||bytes+w.ceiling>policy.maxInput*0.72)){
      yield batch;batch=[];tokens=0;bytes=0;
    }
    batch.push(turn);tokens+=w.tokens;bytes+=w.ceiling;
  }
  if(batch.length)yield batch;
}
export function overflowError(e){
  return e?.code==='context_length_exceeded'||e?.code==='too_many_input_tokens'||
         e?.code==='array_above_max_length'||e?.http===413;
}
const blank=()=>({lastInput:0,lastCached:0,lastWritten:0,allInput:0,allCached:0,allWritten:0,
  lastTurns:0,lastMode:'',lastCount:0,temporary:false,summaryFailed:false});
export function createContext({policy=limits,count,summarize,now=Date.now}={}){
  const boundary=threshold(policy);
  let metrics=blank(),scale=1,retryAt=0,previous=null;
  function reset(){
    const {allInput,allCached,allWritten}=metrics;
    metrics={...blank(),allInput,allCached,allWritten};
    scale=1;retryAt=0;previous=null;
  }
  function observe(usage,mode=''){
    if(!usage?.input)return;
    metrics.allInput+=usage.input;metrics.allCached+=usage.cached;metrics.allWritten+=usage.written;
    if(!mode)return;
    metrics.lastMode=mode;metrics.lastInput=usage.input;
    metrics.lastCached=usage.cached;metrics.lastWritten=usage.written;
  }
  function stats(session,digest){
    const size=historySize(session);
    return {...metrics,contextWindow:policy.window,contextTrigger:boundary,
      contextTurns:session.length,contextChars:size.chars,estimatedHistory:Math.ceil(size.tokens*scale)+roughText(digest?.text),
      summaryTurns:digest?.turns||0,compressions:digest?.passes||0};
  }

  async function run({turns,digest,query,ctx,ask,commit,live=()=>true,onStart=()=>{},onSpent=()=>{}}){
    const check=()=>{if(!live())throw new Error('stale session');};
    const mode=ctx.mode??'chat';
    const original=turns;
    const size=historySize(turns);
    const priorText=digest?.text||'';
    const overhead=Buffer.byteLength(query)+Buffer.byteLength(priorText)+32_768+
      (ctx.images?.filter(i=>i.type==='input_image').length||0)*32_768;
    let upper=size.ceiling+overhead;
    // A previous full request is a better upper estimate than counting UTF-8
    // bytes for the entire conversation. Include the new tail and extra room
    // for changed instructions, retrieval, current text and images.
    if(previous&&previous.length&&turns[previous.length-1]===previous.last&&previous.digest===priorText){
      const delta=historySize(turns.slice(previous.length));
      upper=Math.min(upper,previous.input+delta.ceiling+overhead);
    }
    metrics.temporary=false;
    const view=()=>({...ctx,summary:digest?.text||''});
    let tried=false;
    function temporary(){
      const budget=Math.max(1,boundary*0.8-(policy.estimated?Math.min(overhead,boundary*0.35):overhead));
      const at=tailStart(turns,budget,policy.estimated?'tokens':'ceiling');
      turns=turns.slice(at);
      metrics.temporary=true;
    }
    async function shrink(){
      check();
      const split=tailStart(turns,size.tokens*policy.keep);
      if(!split||!summarize||!commit||mode!=='chat'||now()<retryAt||tried){
        temporary();return;
      }
      tried=true;
      let rolling=priorText,covered=0;
      try{
        for(const batch of batches(turns.slice(0,split),policy)){
          check();onStart('compressing');
          const answer=await summarize(rolling,batch);
          onSpent(answer);observe(answer?.usage);check();
          if(!validSummary(answer?.summary,policy))throw new Error('invalid summary');
          rolling=answer.summary.trim();
          covered+=batch.length;
        }
        if(!covered||!rolling)throw new Error('no eligible history');
      }catch{
        check();
        retryAt=now()+300_000;
        metrics.summaryFailed=true;
        temporary();return;
      }
      // One commit for the entire reduction. No intermediate summary can
      // replace the last known-good vault, even after a partial batch failure.
      check();
      const next={text:rolling,turns:(digest?.turns||0)+covered,passes:(digest?.passes||0)+1};
      const tail=turns.slice(split);
      if(!commit(next,tail))throw new Error('summary storage failed');
      digest=next;turns=tail;previous=null;
      metrics.summaryFailed=false;retryAt=0;scale=1;
    }
    if(upper>=boundary){
      check();
      let amount=null;
      if(count){
        try{
          const n=await count(history(turns),query,view());
          if(Number.isSafeInteger(n)&&n>0)amount=n;
        }catch(e){
          if(e?.code==='context_length_exceeded'||e?.code==='too_many_input_tokens')amount=boundary;
        }
      }
      check();
      metrics.lastCount=amount??0;
      if(amount==null)temporary();
      else if(amount>=boundary)await shrink();
    }
    async function complete(){
      check();
      onStart(mode==='chat'?(ctx.images?.length?'viewing':'thinking'):'considering');
      const answer=await ask(history(turns),query,view());
      onSpent(answer);
      check();
      observe(answer?.usage,mode);
      metrics.lastTurns=turns.length;
      const actual=answer?.usage?.input;
      if(actual&&!metrics.temporary){
        const current=turns===original?size:historySize(turns);
        previous={length:turns.length,last:turns.at(-1),input:actual,digest:digest?.text||''};
        // The input count includes the current question, schema and rules.
        // Don't calibrate the text estimate with an image-heavy request.
        if(!ctx.images?.length&&current.tokens>=8000){
          const net=actual-roughText(digest?.text)-roughText(query)-1800;
          scale=Math.min(3,Math.max(0.35,net/current.tokens));
        }
      }
      return answer;
    }
    try{return await complete();}
    catch(e){
      check();
      if(!overflowError(e)||!turns.length||(ctx.images?.length&&e.http===413))throw e;
      // A genuine context overflow can occur after a model or settings
      // change. Do not retry unrelated failures or send anything twice.
      if(!tried&&['context_length_exceeded','too_many_input_tokens'].includes(e.code)&&turns.length>1)await shrink();
      else{
        const n=turns.length;
        temporary();
        if(turns.length===n)turns=turns.slice(Math.max(1,Math.floor(n/2)));
      }
      return complete();
    }
  }
  return {run,stats,observe,reset};
}
