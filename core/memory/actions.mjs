import {compact,valid} from './guards.mjs';
import {browsing,daily,outreach} from './memory.mjs';
import {clearFollowUps,pruneFollowUps,removeFollowUp} from './follow-ups.mjs';

// Narrow, synchronous capabilities for one authorized management command.
// The owner commits the changes. No storage, profile object or other
// companion's state crosses the channel boundary.
export function memoryActions(data,ms,clear){
  function refresh(){
    daily(data,ms);
    pruneFollowUps(data,ms);
  }
  return Object.freeze({
    status(){
      refresh();
      return {enabled:data.enabled,browseEnabled:data.browseEnabled!==false,browsing:browsing(data),
        pushed:data.pushed,browsed:data.browsed??0,followCount:data.followUps.length,
        waiting:data.waiting,lastResult:data.lastResult,limits:outreach};
    },
    setBrowsing(enabled){data.browseEnabled=enabled;refresh();},
    setOutreach(enabled){
      data.enabled=enabled;
      if(!enabled)clearFollowUps(data);
      if(enabled&&data.lastResult==='failed')data.lastResult='';
      refresh();
    },
    reminders(){
      pruneFollowUps(data,ms);
      return data.followUps.map(({id,at,topic})=>({id,at,topic}));
    },
    cancelReminder(id){
      pruneFollowUps(data,ms);
      return removeFollowUp(data,data.followUps.find(item=>item.id===id));
    },
    notes(page,size){
      const count=data.notes.length;
      const start=(page-1)*size;
      const items=Number.isSafeInteger(page)&&page>0&&Number.isSafeInteger(size)&&size>0&&size<=100?
        data.notes.slice(start,start+size).map(({text,pinned},i)=>({text,pinned:!!pinned,ref:start+i+1})):[];
      return {count,items};
    },
    pin(text){
      const value=compact(text);
      if(!valid(value))return false;
      const match=data.notes.find(n=>n.text===value);
      if(match)match.pinned=true;
      else data.notes.push({text:value,pinned:true});
      return true;
    },
    forget(ref){
      if(!Number.isSafeInteger(ref)||ref<1||ref>data.notes.length)return false;
      data.notes.splice(ref-1,1);
      clear();
      return true;
    },
    reset({notes=false}={}){
      if(notes)data.notes=[];
      clear();
    }
  });
}
