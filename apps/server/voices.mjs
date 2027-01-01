import {modelFor} from '../../providers/tts/tts-models.mjs';

// These are the four IDs understood by desktop/companions.ps1. Neither a
// waveform, a prompt, an account ID nor a companion's vault travels with them.
export const voiceFields=Object.freeze(['ttsZh','ttsJa','qqTtsZh','qqTtsJa']);
const speaker=id=>typeof id==='string'&&/^[a-z][a-z0-9_-]{0,30}$/.test(id);
const choice=(name,id)=>id===''||speaker(id)||name.startsWith('qq')&&id==='@call';

export function voiceUsage(raw){
  if(!raw)return;
  const row={};
  for(const name of voiceFields){
    if(choice(name,raw[name]))row[name]=raw[name];
    const pair=raw.changes?.[name];
    if(speaker(pair?.from)&&(pair.to===''||speaker(pair.to))){
      (row.changes??={})[name]={from:pair.from,to:pair.to};
    }
  }
  return row;
}

// Persist the original ID → latest replacement before notifying active peers.
// A stopped, restarting or crashed worker receives the same conditional patch
// from profiles.worker(). The worker compares 'from' with its own saved choice.
function replacement(previous,removed,voices){
  if(!previous)return;
  const retained=voices.find(v=>v.id===removed);
  const next={...previous,changes:{...previous.changes}};
  let changed=false;
  for(const field of voiceFields){
    if(previous[field]!==removed)continue;
    const lang=field.endsWith('Ja')?'ja':'zh';
    if(modelFor(retained,lang))continue;
    const from=previous.changes?.[field]?.from??removed;
    const to=voices.find(v=>modelFor(v,lang))?.id??'';
    next[field]=to;
    if(from===to)delete next.changes[field];
    else next.changes[field]={from,to};
    changed=true;
  }
  if(changed)return next;
}

export function createVoiceSync({profiles}){
  const awaitingMenu=new Set();
  const signatures=new Map();
  const ok=()=>({failed:[]});
  function changed(id,packet){
    if(!profiles.updateVoiceUsage)return ok();
    // A reopened peer starts with callMenu, and a live peer with voiceMenu.
    // Earlier status messages must not consume a pending replacement.
    signatures.delete(id);
    if(!packet.voiceRevision){
      // A broken library emits a fallback menu. Its temporary choices are
      // not evidence that the user accepted a replacement.
      awaitingMenu.add(id);
      return ok();
    }
    awaitingMenu.delete(id);
    if(!packet.changed||!speaker(packet.removed))return ok();
    if(!Array.isArray(packet.voices)||!packet.voices.every(v=>speaker(v?.id)))return {failed:[id]};
    try{
      return profiles.updateVoiceUsage(null,(target,previous)=>{
        const next=replacement(previous,packet.removed,packet.voices);
        if(next&&id!==target){
          awaitingMenu.add(target);
          signatures.delete(target);
        }
        return next;
      });
    }catch{return {failed:[id]};}
  }
  function applied(id,packet){
    if(!profiles.updateVoiceUsage||awaitingMenu.has(id)||packet.type==='memoryError'||
       !voiceFields.every(k=>choice(k,packet[k])))return ok();
    const signature=voiceFields.map(k=>packet[k]).join('|');
    if(signatures.get(id)===signature)return ok();
    try{
      const result=profiles.updateVoiceUsage(id,(_,previous)=>{
        if(previous&&!previous.changes&&voiceFields.every(k=>previous[k]===packet[k]))return;
        // A newer explicit selection is authoritative even when different
        // from the queued replacement. Never send it back as a preference.
        return Object.fromEntries(voiceFields.map(k=>[k,packet[k]]));
      });
      if(!result.failed.length)signatures.set(id,signature);
      return result;
    }catch{return {failed:[id]};}
  }
  return Object.freeze({changed,applied});
}
