import {createHash,randomBytes} from 'node:crypto';
import {exportMemory} from './export.mjs';
import {importMemory as importDocument} from './import.mjs';
import {compact,valid,looksSecret} from './guards.mjs';
import {noteKey,restorable,savedTurns} from './memory.mjs';
import {validSummary} from './context.mjs';
import {readCallSummary} from './call-review.mjs';
import {restoreFollowUps,topicFingerprint} from './follow-ups.mjs';
import {hasCallLink} from '../sessions/invitation.mjs';

const pageSize=6;
const clean=s=>typeof s==='string'&&s.isWellFormed()&&!/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(s);
const fold=s=>s.normalize('NFKC').toLowerCase();
const body=s=>clean(s)&&!hasCallLink(s)&&s.trim()?s.replace(/\r\n?/g,'\n'):'';
const invalid={result:'invalid'};

// Expose only public fields of one account's saved exchanges.
// A display number is valid for a single snapshot, never a durable row ID.
function rowsFor(data,section){
  if(section==='notes')return data.notes.map(({text,pinned},i)=>({id:String(i+1),text,pinned:pinned===true})).reverse();
  if(section==='turns')return (data.turns??[]).map(({user,assistant},i)=>({id:String(i+1),user,assistant})).reverse();
  if(section==='followUps')return data.followUps.map(({id,topic,at})=>({id:String(id),text:topic,at}));
  const rows=[];
  if(data.digest){
    const {text,turns,passes}=data.digest;
    rows.push({id:'digest',text,turns,passes});
  }
  if(data.callSummary){
    const {text,turns,at}=data.callSummary;
    rows.push({id:'callSummary',text,turns,at});
  }
  if(data.previous)rows.push({id:'previous',text:data.previous,at:data.lastPush});
  return rows;
}

function updateFollowUp(data,req,row,ms){
  const adding=!row,id=adding?data.followSeq+1:Number(row.id);
  if(!Number.isSafeInteger(id)||id<=0)return invalid;
  const followUps=data.followUps.filter(f=>f.id!==id);
  if(!['complete','delete'].includes(req.action)){
    // Apply the same expiry, privacy and timestamp checks as restored QQ
    // follow-ups. Manual edits never enable proactive messaging by themselves.
    const candidate={followUps:[{id,topic:body(req.text),at:req.at,createdAt:ms}]};
    restoreFollowUps(candidate,ms);
    const item=candidate.followUps[0];
    if(!item)return invalid;
    const key=topicFingerprint(item.topic);
    if(followUps.some(f=>topicFingerprint(f.topic)===key))return {result:'duplicate'};
    followUps.push(item);
    followUps.sort((a,b)=>a.at-b.at||a.id-b.id);
  }
  return {followUps,followSeq:adding?id:data.followSeq};
}

function update(data,req,row,policy,ms){
  const {section,action,pinned}=req,remove=action==='delete';
  if(section==='followUps')return updateFollowUp(data,req,row,ms);
  const index=Number(row?.id)-1;
  if(section==='notes'){
    const notes=data.notes.slice();
    if(remove)notes.splice(index,1);
    else{
      const text=compact(body(req.text));
      if(typeof pinned!=='boolean'||!valid(text))return invalid;
      const key=noteKey(text);
      if(notes.some((n,i)=>i!==index&&noteKey(n.text)===key))return {result:'duplicate'};
      if(row)notes[index]={text,pinned};
      else notes.push({text,pinned});
    }
    // Pruning changes the vector index in place. A failed write must leave the
    // active index intact. Missing vectors are filled by the next local search.
    const vectorIndex=data.vectorIndex;
    return {notes,...(vectorIndex?{vectorIndex:{...vectorIndex,rows:{...vectorIndex.rows}}}:{})};
  }
  if(section==='turns'){
    const turns=data.turns.slice();
    if(remove)turns.splice(index,1);
    else{
      const turn={user:body(req.user),assistant:body(req.assistant)};
      if(turns[index]?.source==='call')turn.source='call';
      if(!restorable(turn))return invalid;
      turns[index]=turn;
    }
    return {turns:savedTurns(turns)};
  }
  const {id}=row;
  if(remove)return {[id]:id==='previous'?'':null};
  const text=body(req.text).trim();
  if(id==='digest')return validSummary(text,policy)?{digest:{...data.digest,text}}:invalid;
  if(id==='callSummary'){
    const callSummary=readCallSummary({...data.callSummary,text});
    return callSummary?{callSummary}:invalid;
  }
  return text&&text.length<=2000&&!looksSecret(text)&&restorable({user:'主动消息',assistant:text})?{previous:text}:invalid;
}

// Core callers pass an in-memory document. A host can provide an importer
// that resolves a selected resource afresh on both preview and confirmation.
export function createMemoryEditor(policy,now=Date.now,{importMemory=importDocument}={}){
  const instance=randomBytes(16);
  return function edit(data,req,generation,commit){
    if(req.kind==='memory'&&req.type==='export')return exportMemory(data,req,policy,instance,generation);
    if(req.kind==='memory'&&req.type==='import')return importMemory(data,req,policy,instance,generation,commit);
    const {action,section,page=1,query=''}=req;
    const follow=section==='followUps';
    if(!(follow||['notes','turns','summaries'].includes(section))||
       !(follow&&action==='complete'||['list','save','add','delete'].includes(action))||
       !Number.isSafeInteger(page)||page<1||!clean(query)||query.length>100)return invalid;
    const ms=follow?now():0;
    if(follow){
      data={...data};
      restoreFollowUps(data,ms); // Never prune or mutate the live vault on read.
    }
    const revision=rows=>createHash('sha256').update(instance)
      .update(JSON.stringify([generation,section,rows,...(follow?[data.followSeq]:[])])).digest('hex');
    let rows=rowsFor(data,section),stamp=revision(rows),focus='';
    if(action!=='list'){
      if(req.revision!==stamp)return {result:'conflict'};
      const adding=action==='add';
      const row=adding?null:rows.find(r=>r.id===req.id);
      if(adding){
        if(!follow&&section!=='notes'||req.id)return invalid;
      }else if(!row)return invalid;
      const change=update(data,req,row,policy,ms);
      if(change.result)return change;
      const failure=commit(change);
      if(failure)return {result:failure};
      data={...data,...change};
      rows=rowsFor(data,section);stamp=revision(rows);
      if(!['delete','complete'].includes(action))focus=adding?(follow?String(change.followSeq):rows[0].id):row.id;
    }
    const needle=fold(query.trim());
    const matches=needle?rows.filter(r=>r.text?fold(r.text).includes(needle):
      fold(r.user).includes(needle)||fold(r.assistant).includes(needle)):rows;
    const pages=Math.max(1,Math.ceil(matches.length/pageSize)),index=matches.findIndex(r=>r.id===focus);
    const current=index>=0?Math.floor(index/pageSize)+1:Math.min(page,pages);
    return {result:'ok',section,revision:stamp,total:rows.length,filtered:matches.length,pages,page:current,
      selected:index>=0?focus:'',items:matches.slice((current-1)*pageSize,current*pageSize)};
  };
}
