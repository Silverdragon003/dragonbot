import {spokenPair,safeCallText as safe} from './live-context.mjs';

// A realtime source may send a final transcript alone or echo all streamed
// deltas in its final event. End an already streamed item with a flush only.
// Use transport IDs when available. Equal text in another utterance is valid.
export function transcriptStream(){
  const active=new Map(),seen=new Set();
  const idOf=value=>typeof value==='string'&&value.length<=256?value:'';
  function mark(key){
    seen.add(key);
    if(seen.size>6000)seen.delete(seen.values().next().value);
  }
  function push({role,text,final,itemId,eventId}){
    if(!['user','assistant'].includes(role))return;
    const item=idOf(itemId),event=idOf(eventId);
    const key=role+':'+item;
    if((item&&seen.has(key))||(event&&seen.has('event:'+event)))return;
    const valid=typeof text==='string'&&text.length>0&&text.length<=1800;
    const draft=active.get(role);
    const streamed=draft!==undefined&&(!item||!draft||item===draft);
    if(!valid&&!(final&&streamed))return;
    if(event)mark('event:'+event);
    if(final){
      if(item)mark(key);
      if(streamed){
        if(draft)mark(role+':'+draft);
        active.delete(role);
        return {delta:''};
      }
    }else{
      // Only one utterance per speaker is open. A new item supersedes an
      // unfinished one, whose late final must not repeat the old speech.
      if(draft&&!streamed)mark(role+':'+draft);
      active.set(role,item||draft||'');
    }
    return {delta:text};
  }
  return {push,clear(){active.clear();seen.clear();}};
}

// Transcripts are overlapping timed fragments, not finished turns. Never
// record audio. Only retain complete pairs when the call memory switch is on.
export function transcriptLedger({remember=true}={}){
  const fragments=[],ids=new Set();
  let chars=0;
  function append(e){
    if(!['session.input_transcript.delta','session.output_transcript.delta'].includes(e?.type)||
       typeof e.delta!=='string'||!e.delta||!Number.isFinite(e.start_ms)||!Number.isFinite(e.end_ms)||e.end_ms<e.start_ms||
       (e.event_id&&ids.has(e.event_id)))return;
    if(e.event_id)ids.add(e.event_id);
    fragments.push({user:e.type==='session.input_transcript.delta',at:e.start_ms,end:e.end_ms,text:e.delta,id:e.event_id});
    chars+=e.delta.length;
    // Keep all deltas for an opted-in native call. Otherwise the ledger is
    // just a rolling window for live delegation, never a second transcript.
    if(remember)return;
    let remove=0;
    while(chars>32000||fragments.length-remove>6000){
      const first=fragments[remove++];
      chars-=first.text.length;
      ids.delete(first.id);
    }
    if(remove)fragments.splice(0,remove);
  }
  function groups(until=Infinity){
    // Speakers overlap. Stitch each track by time first, then merge turns
    // by onset. Alternating raw deltas would fabricate one pair per word.
    const segments=[],last=new Map(),list=[];
    for(const p of fragments.filter(x=>x.at<=until).sort((a,b)=>a.at-b.at)){
      const prev=last.get(p.user);
      if(prev&&p.at-prev.end<1150){
        prev.text+=p.text;prev.end=Math.max(prev.end,p.end);
      }else{
        const next={...p};segments.push(next);last.set(p.user,next);
      }
    }
    for(const g of segments){
      if(!g.text.trim())continue;
      const prev=list.at(-1);
      if(prev?.user===g.user)prev.text+=' '+g.text.trim();
      else list.push({user:g.user,text:g.text.trim()});
    }
    return list;
  }
  function pairs(list){
    const out=[];
    for(let i=0;i<list.length-1;i++){
      if(!list[i].user||list[i+1].user)continue;
      const pair={user:list[i].text,assistant:list[i+1].text};
      if(spokenPair(pair))out.push(pair);
    }
    return out;
  }
  return {append,request(offset){
    const list=groups(Number.isFinite(offset)?offset+850:Infinity);
    const end=list.findLastIndex(g=>g.user);
    if(end<0||!safe(list[end].text)||list[end].text.length>1300)return null;
    return {question:list[end].text,history:pairs(list.slice(0,end)).slice(-4)};
  },resume(){
    return remember?pairs(groups()):[];
  },clear(){fragments.length=0;ids.clear();chars=0;}};
}
