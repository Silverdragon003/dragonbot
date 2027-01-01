import {untilAborted} from '../scheduler/cancel.mjs';
import {deliverOnce} from '../events/delivery.mjs';
import {daily,delay,eligible,context,outreach,canBrowse,inWindow,sensitive} from '../memory/memory.mjs';
import {dueFollowUp,pruneFollowUps,removeFollowUp} from '../memory/follow-ups.mjs';

// Only the profile can reserve a check, rotate a reminder and spend a
// delivery slot. Selecting a topic never grants the ability to send.
export function reserveLookup(data,id){
  data.browsed=(data.browsed??0)+1;
  data.browseHistory=[...(data.browseHistory??[]),id].slice(-5);
}
export function createOutreach(profile,{
  channel,receipts,explorer,topics,browse,discover,calling,state,rejectedLink,onRecall,testMessage
}){
  const {now,recall,save}=profile;
  let busy=false,outbound;
  async function push(text,test,share,followed,live){
    const connection=channel.connection();
    let reserved=false,rejected=false,code=0;
    const current=()=>channel.available()&&channel.connection()===connection;
    const result=await deliverOnce({
      signal:share?.item?.signal?AbortSignal.any([profile.signal,share.item.signal]):profile.signal,
      allowed:()=>reserved?current()&&profile.data.enabled&&profile.data.lastResult==='pending':
        live()&&(!share?.item||share.item.live()),
      reserve:id=>{
        if(receipts()&&!receipts().reserve(id,now()))return false;
        profile.data.waiting=true;profile.data.lastResult='pending';profile.data.lastPush=now();
        if(!test)profile.data.pushed++;
        return reserved=save();
      },
      dispatch:(valid,signal,id)=>channel.send(text,valid,signal,id),
      classify:error=>{
        rejected=!!share&&rejectedLink(error);
        code=Number(error?.code)||Number(error?.status)||0;
        return rejected?'failed':'unknown';
      }
    });
    try{receipts()?.settle(result);}catch{/* A durable unknown still prevents replays. */}
    share?.item?.settle(result);
    if(!current()||!reserved)return;
    if(result.status!=='sent'){
      if(rejected){
        profile.data.browseEnabled=false;profile.data.waiting=false;profile.data.lastResult='linkRejected';
        if(!test)profile.data.pushed=Math.max(0,profile.data.pushed-1);
        save();return state('browseBlocked');
      }
      profile.data.enabled=false;profile.data.waiting=false;profile.data.lastResult='failed';
      save();return state('pushError',{code});
    }
    profile.data.previous=text;
    channel.sources(share?.links??[]);
    profile.data.lastResult=test?'testSent':'sent';
    if(share){
      profile.data.sharedPages=[...(profile.data.sharedPages??[]),share.key].slice(-16);
    }else if(!test&&followed)removeFollowUp(profile.data,followed);
    save();state(test?'testSent':'sent');
  }
  async function tick({test=false}={}){
    if(busy||profile.pending||!channel.available()||calling())return;
    const start=now(),version=channel.sequence(),lifetime=profile.signal;
    if(pruneFollowUps(profile.data,start)||profile.data.day!==new Date(start).toDateString()){
      daily(profile.data,start);
      if(!save())return;
      state('online');
    }
    if(!profile.data.enabled||profile.data.waiting||(!test&&!eligible(profile.data,start)))return;
    const current=()=>!lifetime.aborted&&channel.available()&&channel.sequence()===version&&!profile.pending&&!profile.fault&&!calling();
    const live=()=>{
      const ms=now();
      return current()&&profile.data.enabled&&!profile.data.waiting&&ms>=start&&ms-start<=120000&&
        (test||(inWindow(ms)&&profile.data.pushed<outreach.limit));
    };
    busy=true;
    try{
      if(!test)profile.data.checks++;
      delay(profile.data,start);
      if(!save())return;
      const choice=test?null:dueFollowUp(profile.data,start);
      const ctx=context(profile.data,start,test?'test':'active',choice);
      if(!test&&canBrowse(profile.data)&&topics.available()){
        const {checks,browseHistory=[]}=profile.data;
        ctx.browseTopics=topics.select({checks,browseHistory:[...browseHistory]},
          profile.session.slice(-10).map(({user})=>({user})),start);
      }
      if(profile.data.notes.length){
        try{
          ctx.notes=await untilAborted(lifetime,()=>recall.search(profile.data,'',{turns:profile.session,mode:ctx.mode,topic:ctx.topic}));
        }catch(error){if(lifetime.aborted)return;throw error;}
      }
      if(!live())return current()&&state('online');
      onRecall(ctx.notes.length);
      let result,share;
      try{
        const chance=!test&&!ctx.topic&&canBrowse(profile.data)&&explorer?.chance();
        if(chance){
          const grant=explorer.signal;
          try{share=await browse(live);}catch{}
          if(grant.aborted||!live())return current()&&state('online');
        }
        if(!share){
          if(chance)delete ctx.browseTopics;
          result=await untilAborted(lifetime,()=>profile.converse('',ctx,live));
        }
        if(choice&&live()){
          // Rotate after a considered decision, even if she chose silence or
          // another subject. Deletion waits for a confirmed delivery.
          if(!profile.data.followUps.includes(choice))return state('online');
          choice.checkedAt=start;
          if(!save())return;
        }
        if(!test&&result?.browse){
          share=await discover(result.browse,ctx,live);
          if(!share)return current()&&state('online');
        }
      }catch(e){
        if(!current())return;
        if(!live())return state('online');
        if(!test)return state(result?.browse?'webError':'apiError',{http:Number(e.http)||0});
      }
      // A reply, disconnect, sleep or quiet hours cancel the entire idea.
      if(!live())return current()&&state('online');
      let text=share?.text??result?.out?.trim()??'';
      if(!share&&(sensitive(text)||Array.from(text).length>160||text===profile.data.previous))text='';
      if(!text&&test)text=testMessage;
      if(!text)return state('online');
      outbound=push(text,test,share,result?.followedUp===true?choice:null,live);
      await outbound;
    }finally{outbound=null;busy=false;}
  }
  return Object.freeze({tick,get busy(){return busy;},get outbound(){return outbound;}});
}
