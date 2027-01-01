import {fingerprint,maxBytes,maxEntries} from './transfer.mjs';
import {valid,sensitive} from './guards.mjs';
import {restorable} from './memory.mjs';
import {validSummary} from './context.mjs';
import {readCallSummary} from './call-review.mjs';

const sections=['notes','turns','digest','callSummary'];
const text=s=>typeof s==='string'&&s.trim()&&s.isWellFormed()&&
  !/[\x00-\x08\x0b\x0c\x0e-\x1f\uFFFD]/.test(s)&&!sensitive(s);
const invalid={result:'invalid'};

// The destination belongs to the host. The first pass only discloses counts.
export function exportMemory(data,req,policy,instance,generation){
  if(!['preview','apply'].includes(req.action))return invalid;
  const apply=req.action==='apply',selected=req.sections;
  if(apply&&(!Array.isArray(selected)||!selected.length||selected.length>sections.length||
     selected.some(key=>!sections.includes(key))||new Set(selected).size!==selected.length))return invalid;
  const notes=[],turns=[];
  let skipped=0,digest=null,callSummary=null;
  for(const n of data.notes){
    if(!text(n?.text)||!valid(n.text)){skipped++;continue;}
    notes.push({text:n.text,pinned:n.pinned===true});
  }
  for(const t of data.turns??[]){
    if(!text(t?.user)||!text(t?.assistant)||!restorable(t)){skipped++;continue;}
    turns.push({user:t.user,assistant:t.assistant,...(t.source==='call'?{source:'call'}:{})});
  }
  if(data.digest){
    const {text:value,turns:length}=data.digest;
    if(text(value)&&validSummary(value,policy)&&Number.isSafeInteger(length)&&length>0&&length<=1e9)
      digest={text:value,turns:length};
    else skipped++;
  }
  if(data.callSummary){
    if(text(data.callSummary.text)&&data.callSummary.turns<=1e9)callSummary=readCallSummary(data.callSummary);
    if(!callSummary)skipped++;
  }
  const counts={notes:notes.length,turns:turns.length,digest:Number(!!digest),callSummary:Number(!!callSummary),skipped};
  const revision=fingerprint(instance,generation,notes,turns,digest,callSummary,skipped);
  if(!apply)return {result:'preview',counts,revision};
  if(revision!==req.revision)return {result:'conflict'};
  if(!selected.some(k=>counts[k]))return {result:'empty'};
  const document={version:2,notes:[],turns:[],digest:null,callSummary:null};
  const eligible={notes,turns,digest,callSummary};
  for(const key of selected)document[key]=eligible[key];
  // Both importers impose these bounds, including the formatted UTF-8 size.
  if(document.notes.length>maxEntries||document.turns.length>maxEntries)return {result:'tooLarge'};
  const bytes=Buffer.from(JSON.stringify(document,null,2)+'\n');
  if(bytes.length>maxBytes)return {result:'tooLarge'};
  return {result:'ok',payload:bytes.toString('base64')};
}
