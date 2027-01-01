import {createHash} from 'node:crypto';
import {compact,valid} from './guards.mjs';

const hour=3600000;
const lifetime=48*hour;
const timestamp=n=>Number.isSafeInteger(n)&&n>=0&&n<=8.64e15;
const topicKey=topic=>topic.normalize('NFKC').toLowerCase().replace(/\s+/gu,'').replace(/[。，、,.!?…~]+$/gu,'');
export const topicFingerprint=topic=>createHash('sha256').update(topicKey(topic)).digest('hex');
const byTime=(a,b)=>a.at-b.at||a.id-b.id;
const open=(f,ms)=>ms<f.at+lifetime;

// Keep a stable local number for cancellation even after sorting, expiry
// and restarts. IDs, scheduling state and other topics stay out of prompts.
function item(value,ms){
  if(!timestamp(value?.at)||!open(value,ms)||typeof value.topic!=='string')return null;
  const topic=compact(value.topic);
  if(!valid(topic)||!topicKey(topic)||/[\u0000-\u001f]|data:(?:audio|image)\//i.test(topic))return null;
  const createdAt=timestamp(value.createdAt)?value.createdAt:0;
  return {topic,at:value.at,createdAt};
}
export function restoreFollowUps(data,ms){
  const source=Array.isArray(data.followUps)?[...data.followUps]:[];
  if(data.follow)source.push(data.follow); // v2 single-topic vaults
  delete data.follow;
  const seen=new Set(),topics=new Set();
  let seq=Number.isSafeInteger(data.followSeq)&&data.followSeq>0?data.followSeq:0;
  data.followUps=[];
  for(const value of source){
    const f=item(value,ms);
    if(!f||topics.has(topicKey(f.topic)))continue;
    const id=Number.isSafeInteger(value.id)&&value.id>0&&!seen.has(value.id)?value.id:seq+1;
    seq=Math.max(id,seq);
    seen.add(id);topics.add(topicKey(f.topic));
    if(timestamp(value.checkedAt)&&value.checkedAt>=f.at&&value.checkedAt<=ms)f.checkedAt=value.checkedAt;
    data.followUps.push({...f,id});
  }
  data.followSeq=seq;
  data.followUps.sort(byTime);
}
export function pruneFollowUps(data,ms){
  if(!Array.isArray(data.followUps)||data.follow)restoreFollowUps(data,ms);
  if(!data.followUps.length||open(data.followUps[0],ms))return false;
  data.followUps=data.followUps.filter(f=>open(f,ms));
  return true;
}
export function mergeFollowUps(data,proposals,ms,excluded=[]){
  if(!data.enabled||!proposals?.length)return;
  pruneFollowUps(data,ms);
  const items=new Map(data.followUps.map(f=>[topicKey(f.topic),f]));
  let seq=data.followSeq||0;
  for(const proposal of proposals){
    const f=item(proposal,ms);
    if(!f||excluded.length&&excluded.includes(topicFingerprint(f.topic)))continue;
    const key=topicKey(f.topic),prior=items.get(key);
    // An older call can finish analysing after a more recent QQ update.
    if(prior&&prior.createdAt>f.createdAt)continue;
    const id=prior?.id??++seq;
    items.set(key,{...f,id});
  }
  data.followSeq=seq;
  data.followUps=[...items.values()].sort(byTime);
}
export function learnFollowUps(data,source,proposals,ms){
  if(!data.enabled||!Array.isArray(proposals))return;
  const pending=[];
  for(const p of proposals){
    if(!Number.isInteger(p?.hours)||p.hours<2||p.hours>72||typeof p.quote!=='string')continue;
    const quote=compact(p.quote);
    if(quote.length<2||!source.includes(quote))continue;
    pending.push({topic:p.topic,at:ms+p.hours*hour,createdAt:ms});
  }
  mergeFollowUps(data,pending,ms);
}
export function dueFollowUp(data,ms){
  if(!data.enabled)return;
  pruneFollowUps(data,ms);
  // Untried items in due order, then the least recently considered. A
  // quiet decision must not block another topic for the next two days.
  let choice;
  for(const f of data.followUps){
    if(f.at>ms)break;
    if(f.checkedAt==null)return f;
    if(!choice||f.checkedAt<choice.checkedAt)choice=f;
  }
  return choice;
}
export function removeFollowUp(data,chosen){
  if(!chosen||!data.followUps.includes(chosen))return false;
  data.followUps=data.followUps.filter(f=>f!==chosen);
  // A pending call review may be about this same event. Do not keep the
  // deleted text or suppress any unrelated proposals in that review.
  for(const ticket of data.pendingCalls||[]){
    if(ticket?.allowFollow)(ticket.excludedTopics??=[]).push(topicFingerprint(chosen.topic));
  }
  return true;
}
export function clearFollowUps(data){
  data.followUps=[];
  delete data.follow;
  for(const ticket of data.pendingCalls||[])if(ticket)ticket.allowFollow=false;
}
export function followCommand(data,text,ms){
  const list=/^\/(?:待)?跟进(?:\s*(\d+))?$/.exec(text);
  const cancel=/^\/取消跟进\s*[#＃]?\s*(\d+)$/.exec(text);
  if(!list&&!cancel)return text.startsWith('/取消跟进')?'发 /跟进 查看编号，再发 /取消跟进 编号。':null;
  pruneFollowUps(data,ms);
  if(cancel){
    const selected=data.followUps.find(f=>f.id===Number(cancel[1]));
    return removeFollowUp(data,selected)?'已取消第 '+selected.id+' 号跟进，其他安排不变。':
      '先发 /跟进 看编号，再发 /取消跟进 编号。';
  }
  const length=data.followUps.length;
  if(!length)return '暂时没有待跟进的事。';
  const size=10,pages=Math.ceil(length/size);
  const page=Math.min(pages,Math.max(1,Number(list[1])||1));
  const rows=data.followUps.slice((page-1)*size,page*size).map(f=>{
    const time=new Date(f.at).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false});
    return '#'+f.id+'　'+time+'　'+f.topic;
  });
  return ['待跟进 '+length+' 件'+(pages>1?' · 第 '+page+'/'+pages+' 页':'')+'，到时看情况再聊。',...rows,
    (page<pages?'/跟进 '+(page+1)+' 查看下一页。':'')+'/取消跟进 编号 可单独取消。'].join('\n');
}
