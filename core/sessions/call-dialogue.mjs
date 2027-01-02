import {context,localTime,sensitive,history as chatHistory} from '../memory/memory.mjs';
import {recentCallPairs,callPair,spokenPair,safeCallText,callMemoryQuery,memoryExcerpts} from './live-context.mjs';
import {hasCallLink} from './invitation.mjs';

// Both direct audio and speech-to-text calls enter the same profile. The host
// selects capabilities. No provider, account, transport or device discovery here.
export function callDialogue(profile,{
  ask,judge,localAsr=false,carrySession=false,defaults=()=>({}),
  resolveTranslator=()=>null,web,showSources=()=>{},state=()=>{}
}){
  const {now,recall,usage,memory}=profile;
  const canCall=()=>profile.active;
  const allowVoiceWeb=()=>web?.enabled()===true;
  return {
    readContext:options=>profile.readContext(options,data=>({
      ...defaults(data),web:allowVoiceWeb()?'auto':'off'
    })),
    onCommit:profile.finishCall,
    async translate(text,{signal,needJapanese=false,vcSubtitle=false,captionContext,captionPrefix,captionModel=profile.data?.captionModel}){
      const run=profile.runId,stamp=profile.stamp;
      const valid=()=>canCall()&&!signal.aborted&&stamp===profile.stamp&&run===profile.runId;
      if(!valid()||!text||text.length>110||sensitive(text)||hasCallLink(text))return null;
      const choice=resolveTranslator(captionModel);
      if(!choice||localAsr)return null;
      const {id,translator}=choice;
      captionModel=id;
      usage.start();
      const result=await ask([],text,{liveCaption:true,signal,needJapanese,captionContext,captionPrefix,captionModel,translator,
        ...(vcSubtitle?{vcSubtitle:true}:{})});
      usage.spent(result,run,'call');
      memory.observe(result.usage);
      if(!valid())return null;
      if(!profile.pending)state('online');
      return {out:result.out,ja:result.ja};
    },
    async judge(choices,text,{signal}){
      const run=profile.runId,stamp=profile.stamp,connection=profile.epoch;
      const valid=()=>canCall()&&!signal.aborted&&stamp===profile.stamp&&connection===profile.epoch;
      if(!judge||!valid()||!safeCallText(text)||hasCallLink(text))return;
      usage.start();
      const result=await judge(choices,text,{signal});
      usage.spent(result,run,'call');
      memory.observe(result.usage);
      if(!valid())return;
      if(!profile.pending)state('online');
      return result.reaction;
    },
    async delegate({question,history,callContext,callTimeline,reasoningSession,onSpeechText,alive,hybrid=false,language='ja',signal,frame,viewDescription,screen=false,proactive=false,
      previousTopic='',opener='',scene=false,unanswered=false,audioOnly=false,topicContext,topicIdeas=false,callAvatar}){
      const run=profile.runId,version=profile.stamp,connection=profile.epoch;
      const ok=()=>canCall()&&alive()&&!signal?.aborted&&version===profile.stamp&&connection===profile.epoch;
      const local=hybrid&&localAsr;
      const snapshot=local&&callContext;
      if(snapshot&&(snapshot.stamp!==version||snapshot.connection!==connection))return proactive?null:'';
      // Keep the in-call transcript separate from paired turns used for
      // retrieval and persistence. A played aside has no user counterpart.
      const transcript=pairs=>local&&callTimeline?callTimeline.flatMap(t=>{
        if(t?.user!==undefined)return spokenPair(t)?chatHistory([t]):[];
        return safeCallText(t?.assistant)&&!hasCallLink(t.assistant)?[{role:'assistant',content:t.assistant}]:[];
      }):chatHistory(pairs);
      if(proactive){
        if(!ok()||!hybrid||question||!['ja','zh'].includes(language))return null;
        const visual=localAsr&&safeCallText(viewDescription)?viewDescription:'';
        if(audioOnly===true?(frame||screen||scene||visual):!frame&&!visual)return null;
        // An unconfirmed frame is still useful for "what was I holding?" but
        // cannot justify interrupting someone about a supposed new event.
        if(scene&&visual.startsWith('本轮未取得新画面'))return null;
        // The server supplies the same filtered snapshot used at pickup. A
        // quiet moment never initiates retrieval, tools, web lookups or writes.
        const safe=s=>typeof s==='string'&&!sensitive(s)&&!/data:(?:audio|image)\/|trycloudflare\.com/i.test(s);
        const recent=(local?history:history.slice(-6)).filter(spokenPair);
        const seed=scene?null:topicContext;
        if(seed&&(seed.stamp!==version||seed.connection!==profile.epoch))return null;
        const background=seed?.turns?.filter(callPair).slice(-4)
          .map(t=>[t.user.slice(0,280),t.assistant.slice(0,280)])||[];
        const memories=seed?.notes?.filter(n=>safe(n?.text))
          .slice(0,4).map(n=>n.text.slice(0,100))||[];
        const lastCall=safe(seed?.callSummary)?seed.callSummary.slice(0,780):'';
        // Only opt-in free association can start from a verified but empty call.
        if(!frame&&!visual&&!recent.length&&!background.length&&!memories.length&&!lastCall&&!(topicIdeas===true&&seed))return null;
        usage.start();
        const result=await ask(transcript(recent),'',{hybrid:true,proactive:true,language,frame,screen,signal,audioOnly,
          ...(callAvatar?{callAvatar}:{}),
          ...(visual?{viewDescription:visual}:{}),
          topicIdeas:topicIdeas===true,background,memories,lastCall,time:localTime(now()),
          previousTopic,scene:scene===true,unanswered:unanswered===true,web:{reason:'off'}});
        usage.spent(result,run,'call');
        if(!ok())return null;
        if(!profile.pending)state('online');
        return result.searchQuery?null:result;
      }
      if(!ok()||!safeCallText(question)||question.length>1300||question.trim().startsWith('/'))return '';
      const heard=history.filter(spokenPair);
      // The local listener does not have a Live session with persistent
      // instructions. Rebuild its context from this profile on each question,
      // and use the same private recall path when asked about an older event.
      const past=hybrid&&!local?'':callMemoryQuery(question,heard);
      const prior=local?recentCallPairs(snapshot?.turns??profile.session,1800):
        hybrid?profile.session.slice(-10).filter(callPair):recentCallPairs(profile.session,600);
      const turns=[...prior,...heard];
      const ctx=context(profile.data,now(),'chat');
      ctx.previous='';
      ctx.multiReply=false;
      ctx.notes=profile.data.notes.length?await recall.search(profile.data,past||question,{turns}):[];
      if(!ok())return '';
      // Use a read-only view of this companion's current history, not a
      // second archive. A memory question never authorizes a public search.
      if(past){
        const included=new Set(prior);
        const archive=profile.session.filter(t=>!included.has(t)&&callPair(t));
        const matches=await recall.searchTurns?.(archive,past,{alive:ok})||[];
        if(!ok())return '';
        ctx.callRecall=memoryExcerpts(archive,matches,past);
        if(safeCallText(profile.data.digest?.text))ctx.summary=profile.data.digest.text.slice(-1100).toWellFormed();
        ctx.signal=signal;
      }
      if(localAsr||carrySession){
        ctx.signal=signal;
        if(safeCallText(viewDescription))ctx.viewDescription=viewDescription;
      }
      ctx.web=!past&&!viewDescription&&allowVoiceWeb()&&!frame?web.plan({...profile.data},question,false):{reason:'off'};
      if(hybrid){
        Object.assign(ctx,{hybrid:true,language,signal,frame,screen:!!(frame||ctx.viewDescription)&&screen,summary:profile.data.digest?.text?.slice(-1000)});
        if(callAvatar)ctx.callAvatar=callAvatar;
        if(local&&typeof onSpeechText==='function')ctx.onSpeechText=part=>ok()&&onSpeechText(part);
        if(snapshot){
          ctx.summary=snapshot.digest?.slice(-1000);
          ctx.callSummary=snapshot.callSummary;
          if(carrySession&&reasoningSession)ctx.reasoningSession=reasoningSession;
        }
        if(opener&&!sensitive(opener))ctx.opener=opener.slice(0,100);
      }
      const messages=chatHistory(prior);
      if(local)ctx.beforeCall=messages.length;
      messages.push(...transcript(heard));
      usage.start();
      const result=await ask(messages,question,ctx);
      usage.spent(result,run,'call');
      if(!ok())return '';
      if(!result.searchQuery){
        if(hybrid&&ok()&&!profile.pending)state('online');
        return hybrid?result:result.out;
      }
      const query=ctx.web.plan&&web?.validate(result.searchQuery);
      if(!query||!allowVoiceWeb()||query===question.trim())return '';
      try{
        const found=await web.lookup(query,ctx.time,'chat',()=>ok()&&allowVoiceWeb());
        if(!ok()||!allowVoiceWeb()||!found.verified)return '';
        if(found.links?.length)showSources(found.links);
        if(hybrid){
          usage.start();
          const final=await ask(messages,question,{...ctx,web:{reason:'off'},facts:found.plain?.slice(0,850)});
          usage.spent(final,run,'call');
          return ok()?final:'';
        }
        return found.plain;
      }finally{if(ok()&&!profile.pending)state('online');}
    }
  };
}
