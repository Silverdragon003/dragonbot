import {fallback,inviteText,cameraOn} from '../call/live.mjs';
import {invitationCopy,invitationQuestion} from '../../providers/llm/call-skill.mjs';
import {rejectedLink} from '../../plugins/search/web.mjs';

// Invitations are scoped to a connection and to a particular call lifetime.
// All confirmation, cancellation and paired-device tickets stay in this closure.
export function createInvitations({profile,voice,channel,callPreferences,composeInvite,now}){
  const {usage,memory,save}=profile;
  const {canCall,canChat,send,reply,report,state}=channel;
  let callQuestion=null,inviteDelivery,cancelledThrough=0;
  const shortcutCopies=new WeakMap();
  const statusText=()=>({
    opening:voice?.desktop?'正在电脑上准备通话。':'在开通话链接，等我一会儿。',
    ready:voice?.desktop?'我在电脑的通话页等你呢。想换手机，先发「/挂断」就好。':'邀请还有效。打开之前那条链接，或扫电脑面板的通话码。',
    connecting:'电话正在接通。',
    active:'我已经在听了。想挂断可以发 /挂断。'
  })[voice?.phase]||'还没在打电话。发「打个电话」就能找我。';
  function cancelDelivery(){
    inviteDelivery?.abort();
    inviteDelivery=null;
  }
  function stopCall(discard=false){
    cancelDelivery();
    callQuestion=null;
    if(discard)profile.invalidate();
    return voice?.stop('ended',discard);
  }
  // Local launches never send a QQ invitation.
  // A paired device may cancel only the specific invitation it created.
  // Keep this capability off the wire to the call client and out of the vault.
  const remoteInvites=new WeakMap();
  async function localCall(action,deviceTicket){
    if(deviceTicket!==undefined&&(typeof deviceTicket!=='string'||!deviceTicket||!['new','end','desktop-pet','desktop-wake'].includes(action)))return false;
    if(action==='end'){
      if(deviceTicket!==undefined&&remoteInvites.get(voice?.inviteSignal)!==deviceTicket)return false;
      stopCall();return true;
    }
    const wake=action==='desktop-wake',pet=action==='desktop-pet';
    const desktop=wake||pet||action==='desktop-voice'||action==='desktop-video';
    if((!desktop&&action!=='new')||!canCall()||!voice||voice.busy)return false;
    try{
      const opening=voice.invite(desktop?{desktop:true,video:action==='desktop-video',...(wake?{wake:true}:{}),...(pet?{pet:true}:{})}:undefined);
      if(deviceTicket!==undefined&&voice.inviteSignal)remoteInvites.set(voice.inviteSignal,deviceTicket);
      await opening;
      return true;
    }catch{return false;}
  }
  async function writeInvite(video,signal){
    usage.start();
    const result=await composeInvite({video,signal});
    usage.spent(result,profile.runId,'aux');
    memory.observe(result?.usage);
    return invitationCopy(result?.callCopy);
  }
  async function sendInvite(msg,connection,{accelerated=true,video=false,preferred,copy}={}){
    if(!canChat()||channel.generation!==connection||!voice)return;
    cancelDelivery();
    const delivery=inviteDelivery=new AbortController();
    const allowed=()=>canChat()&&channel.generation===connection&&!delivery.signal.aborted;
    let seq=0,notice;
    const passive=async text=>{
      if(!allowed())return;
      await send(msg.replyTarget,text,++seq);
      channel.sent(seq);
    };
    let url,writing,lifetime;
    const draft=new AbortController();
    let signal;
    // Do not hold up other private messages (including /挂断) while DNS propagates.
    const timer=msg?setTimeout(()=>{
      if(allowed()&&!lifetime?.aborted&&voice.phase==='opening')
        notice=passive('正在准备通话链接。发 /通话 状态 查看进度，发 /挂断 取消。').catch(()=>{});
    },4800):null;
    try{
      const opening=voice.invite({accelerated,video,...(preferred?{preferred}:{})});
      lifetime=voice.inviteSignal;
      signal=AbortSignal.any([delivery.signal,draft.signal,...(lifetime?[lifetime]:[])]);
      // Reusing an already open invitation may fail (different mode).
      // Resolve that local decision before spending tokens to write a line.
      if(voice.phase==='ready')url=await opening;
      // The normal chat decision already contains the copy. Only shortcuts
      // need a separate request. Keep it off the incoming QQ message queue.
      if(!copy&&composeInvite&&!signal.aborted&&['opening','ready'].includes(voice.phase)){
        const saved=shortcutCopies.get(lifetime);
        copy=saved?.get(video);
        if(!copy&&(voice.phase==='opening'||(voice.inviteRemaining??Infinity)>3000)){
          writing=writeInvite(video,signal).then(result=>{
            if(signal.aborted)return;
            copy=result;
            if(lifetime&&copy?.greeting)shortcutCopies.set(lifetime,(saved??new Map()).set(video,copy));
          }).catch(()=>{});
        }
      }
      url??=await opening;
    }catch(e){
      draft.abort();
      if(e.message==='cancelled'||!allowed())return;
      await notice;
      if(msg)await passive(e.message==='differentMode'?'还有一条别的通话邀请，发 /挂断 取消它再换吧。':
        ['phoneSettings','fixedTunnel'].includes(e.message)?'固定线路没接通，去电脑的「通话设置」里看看手机隧道吧。':
        e.message==='cooldown'?'缓几秒再打给我吧。':'这次没开成通话链接，稍后再发 '+(video?'/视频通话':accelerated?'/通话':'/原版通话')+' 试试。');
      else report('liveDelivery',{delivery:'unavailable'});
      return;
    }finally{clearTimeout(timer);}
    const current=()=>allowed()&&!lifetime?.aborted&&voice.phase==='ready'&&!voice.desktop&&url?.startsWith('https://');
    // A slow or unavailable model must not hold an invitation hostage. Do
    // not wait at all for a nearly expired link, or after cancellation.
    if(writing&&current()&&(voice.inviteRemaining??Infinity)>3000){
      const timeout=setTimeout(()=>draft.abort(),2400);
      const aborted=new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
      await Promise.race([writing,aborted]);
      clearTimeout(timeout);
    }
    draft.abort();
    await notice;
    if(!current())return;
    try{
      const remaining=voice.inviteRemaining;
      if(remaining===0)return;
      const invitation=inviteText(url,{greeting:copy?.greeting,autoCamera:cameraOn(callPreferences().cameraMode,video),remaining});
      if(msg)await passive(invitation);
      else await send({scope:'c2c',targetId:channel.owner},invitation);
      report('liveDelivery',{delivery:'sent'});
    }catch(e){
      const rejected=rejectedLink(e);
      report('liveDelivery',{delivery:rejected?'rejected':'unconfirmed'});
      // A test push is never retried. Only answer a QQ user request when
      // the platform specifically refused its link.
      if(msg&&rejected&&current())await passive(fallback);
    }
    if(msg&&allowed()&&!profile.pending)state('online');
  }
  let tested=false;
  async function inviteOwnerOnce({accelerated=true,video=false}={}){
    if(tested||!canChat()||!voice)return;
    tested=true;
    return sendInvite(null,channel.generation,{accelerated,video});
  }
  function callControlText(action,priority=false){
    if(priority&&action==='end')cancelledThrough=channel.serial;
    callQuestion=null;
    if(action==='status')return statusText();
    return stopCall()?'挂啦。想聊天随时叫我。':'目前没有电话或邀请。';
  }
  async function handleCall(msg,action,version,connection,{confirm=false,question,copy}={}){
    if(!voice||!canChat()||connection!==channel.generation)return;
    if(version<=cancelledThrough&&action!=='end'&&action!=='status')return;
    if(version!==channel.serial&&action!=='end'&&!String(msg.content??'').trim().startsWith('/'))return;
    if(!save())return;
    if(action==='end'||action==='status'){
      await reply(msg,callControlText(action),{version,connection});
    }else if(voice.busy&&(voice.desktop||voice.phase!=='ready'||confirm)){
      await reply(msg,statusText(),{version,connection});
    }else if(confirm){
      const sent=await reply(msg,invitationQuestion(question,action==='video'),{version,connection});
      if(sent&&version>cancelledThrough&&version===channel.serial&&channel.generation===connection)
        callQuestion={action,copy,until:now()+120000};
    }else{
      const preferred=action.startsWith('live-zh-')?'live-zh':action.startsWith('zh-')?'hybrid-zh':undefined;
      void sendInvite(msg,connection,{accelerated:action!=='original',video:action==='video'||action.endsWith('-video'),preferred,copy})
        .catch(()=>{if(connection===channel.generation)state('sendError');});
    }
    if(connection===channel.generation)state('online');
  }
  function takeQuestion(){
    const prior=callQuestion;callQuestion=null;return prior;
  }
  return {takeQuestion,localCall,handleCall,inviteOwnerOnce,callControlText,stopCall,cancelDelivery};
}
