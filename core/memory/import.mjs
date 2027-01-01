import {checkImport,importFailure,fingerprint,maxBytes,maxEntries,formats} from './transfer.mjs';
import {compact,valid,overNoteLimit,sensitive,looksSecret} from './guards.mjs';
import {noteKey,restorable,savedTurns} from './memory.mjs';
import {readCallSummary} from './call-review.mjs';
import {validSummary} from './context.mjs';

const object=v=>!!v&&typeof v==='object'&&!Array.isArray(v);
const clean=v=>typeof v==='string'&&v.isWellFormed()&&!/[\0-\x08\x0b\x0c\x0e-\x1f\uFFFD]/.test(v);
const check=(ok)=>checkImport(ok,'format');
const equalKey=({user,assistant})=>JSON.stringify([user,assistant]);
class OversizedNote extends Error{
  constructor(position){super('noteTooLong');this.position=position;}
}
const text=(v,max,position)=>{
  check(clean(v)&&v.trim());
  if(v.length>max){
    if(position)throw new OversizedNote(position);
    check(false);
  }
  checkImport(!looksSecret(v),'secret');
  return v.trim().replace(/\r\n?/g,'\n');
};
function readDocument(file){
  const extension=typeof file?.extension==='string'?file.extension.toLowerCase():'';
  checkImport(formats.includes(extension)&&file.bytes instanceof Uint8Array&&file.bytes.length>0);
  checkImport(file.bytes.length<=maxBytes,'tooLarge');
  const bytes=Buffer.from(file.bytes);
  let raw;
  try{raw=new TextDecoder('utf-8',{fatal:true}).decode(bytes);}catch{check(false);}
  if(extension!=='.json'){
    const notes=[],lines=[];
    for(const [index,line] of raw.split(/\r\n?|\n/).entries()){
      const text=line.trim().replace(/^[-*•]\s+/,'');
      if(!text)continue;
      check(notes.length<maxEntries);
      notes.push({text});lines.push(index+1);
    }
    return {source:{version:2,notes},bytes,lines};
  }
  try{return {source:JSON.parse(raw),bytes};}catch{check(false);}
}

// Merge a whitelist of v2 data fields only. Never install a login, a role,
// an outbound task or an embedding index supplied in an imported document.
export function mergeMemory(data,source,policy,lines=[]){
  check(object(source)&&source.version===2&&Array.isArray(source.notes)&&source.notes.length<=maxEntries);
  const incoming=source.turns===undefined?[]:source.turns;
  check(Array.isArray(incoming)&&incoming.length<=maxEntries);
  const counts={notes:0,turns:0,summaries:0,duplicates:0,skipped:0,kept:0,pinned:0};
  const notes=[],turns=[],change={},examples=[];
  const known=new Set(data.notes.map(n=>noteKey(n.text)));
  const history=data.turns??[],exchanges=new Set(history.map(equalKey));
  const longNotes=[];
  let longNoteCount=0;
  for(const [index,n] of source.notes.entries()){
    check(object(n)&&(n.pinned===undefined||typeof n.pinned==='boolean'));
    // Only the text reader knows physical line numbers. Never trust JSON metadata.
    const position={noteNumber:index+1};
    if(lines[index]&&lines[index]!==index+1)position.lineNumber=lines[index];
    // The raw UTF-16 bound rejects the file. The shorter note limit skips just this item.
    const line=compact(text(n.text,2000,position));
    if(!valid(line)){
      if(overNoteLimit(line)){
        longNoteCount++;
        if(longNotes.length<3)longNotes.push(position);
      }
      counts.skipped++;continue;
    }
    const key=noteKey(line);
    if(known.has(key)){counts.duplicates++;continue;}
    known.add(key);
    notes.push({text:line,pinned:n.pinned===true});
    if(n.pinned)counts.pinned++;
    counts.notes++;
    if(examples.length<2)examples.push(line);
  }
  for(const item of incoming){
    check(object(item));
    const turn={user:text(item.user,6400),assistant:text(item.assistant,9200)};
    if(item.source==='call')turn.source='call';
    if(!restorable(turn)||sensitive(turn.user)||sensitive(turn.assistant)){counts.skipped++;continue;}
    const key=equalKey(turn);
    if(exchanges.has(key)){counts.duplicates++;continue;}
    exchanges.add(key);
    turns.push(turn);
    counts.turns++;
    if(examples.length<2)examples.push(compact(turn.user));
  }
  for(const kind of ['digest','callSummary']){
    const summary=source[kind];
    if(summary==null)continue;
    check(object(summary));
    const value=text(summary.text,16000);
    for(const key of ['turns','at']){
      if(Object.hasOwn(summary,key))check(Number.isSafeInteger(summary[key])&&summary[key]>=0);
    }
    const length=summary.turns||Math.max(1,incoming.length);
    const candidate=kind==='digest'?(validSummary(value,policy)?{text:value,turns:length,passes:1}:null):
      readCallSummary({text:value,turns:length,at:summary.at??0});
    if(!candidate||sensitive(value)||length>1e9){counts.skipped++;continue;}
    if(data[kind]){counts.kept++;continue;}
    change[kind]=candidate;
    counts.summaries++;
    if(examples.length<2)examples.push(compact(value));
  }
  if(notes.length){
    change.notes=[...data.notes,...notes];
    if(data.vectorIndex)change.vectorIndex={...data.vectorIndex,rows:{...data.vectorIndex.rows}};
  }
  // Local exchanges are newer, so the last live reply stays the last one.
  if(turns.length)change.turns=[...savedTurns(turns),...history];
  const warning=longNoteCount?{longNotes,longNoteCount}:{};
  return {change,counts,warning,sample:examples.map(s=>Array.from(s).slice(0,68).join('')).join('\n')};
}

export function importMemory(data,req,policy,instance,generation,commit){
  try{
    const {bytes,source,lines}=readDocument(req.file);
    const {notes,turns=[],digest,callSummary}=data;
    const revision=fingerprint(instance,bytes,[lines?'text':'json',generation,notes,turns,digest,callSummary]);
    if(req.action==='apply'&&req.revision!==revision)return {result:'conflict'};
    const {change,counts,sample,warning}=mergeMemory(data,source,policy,lines);
    if(!Object.keys(change).length)return {result:'unchanged',counts,...warning};
    if(req.action==='preview')return {result:'preview',counts,sample,revision,...warning};
    if(req.action!=='apply')return {result:'invalid'};
    const failure=commit(change);
    return failure?{result:failure}:{result:'ok',counts};
  }catch(err){
    if(err instanceof OversizedNote)return {result:'noteTooLong',...err.position};
    return importFailure(err);
  }
}
