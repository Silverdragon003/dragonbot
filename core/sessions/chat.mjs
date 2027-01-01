import {context,delay,learn,restorable,sensitive} from '../memory/memory.mjs';
import {dueFollowUp,removeFollowUp} from '../memory/follow-ups.mjs';

// A chat turn has one owner and one confirmed prefix. The transport decides
// what was delivered. Only this transaction may commit it to this profile.
export function beginChat(profile,text,{image=false,direct=false}={}){
  const {now,recall,runId}=profile;
  const valid=()=>!profile.fault&&!profile.signal.aborted&&runId===profile.runId;
  const ms=now();
  const choice=image||direct||sensitive(text)?null:dueFollowUp(profile.data,ms);
  const ctx=context(profile.data,ms,'chat',choice);
  const turn={user:text,assistant:''};
  let kept=false,confirmed=false,closed=false;

  async function retrieve(query=text){
    const {data,session}=profile;
    if(data.notes.length)ctx.notes=await recall.search(data,query,{turns:session});
    return ctx.notes.length;
  }
  function checkpoint(sent,complete){
    if(closed||confirmed||!valid()||typeof sent!=='string'||!sent||!sent.startsWith(turn.assistant))return false;
    confirmed=complete;
    if(!turn.assistant){
      profile.data.waiting=false;
      delay(profile.data,now());
    }
    turn.assistant=sent;
    const allowed=restorable(turn);
    if(allowed&&!kept)profile.session.push(turn);
    if(!allowed&&kept){
      // A call may have ended while the next bubble was in flight.
      const at=profile.session.indexOf(turn);
      if(at>=0)profile.session.splice(at,1);
    }
    kept=allowed;
    return complete||profile.save();
  }
  async function finish(response,{searching=false,spoken=false}={}){
    if(closed||!valid()||!turn.assistant)return false;
    closed=true;
    const {data}=profile;
    if(kept&&!searching&&!image){
      if(choice&&response.followedUp===true&&(confirmed||spoken&&turn.assistant===response.out))
        removeFollowUp(data,choice);
      if(learn(data,text,response,now(),ctx.notes))await recall.sync(data);
    }
    if(!valid())return false;
    delay(profile.data,now());
    return profile.save();
  }
  return Object.freeze({ctx,retrieve,checkpoint,finish,
    describe(scene){if(image&&!turn.assistant)turn.user='[用户发图，以下是画面描述，仅作参考。'+scene+']\n'+text;},
    ask:(query=text,live=()=>true)=>profile.converse(query,ctx,()=>valid()&&live())});
}
