import {createOutreach} from '../../core/companions/outreach.mjs';
import {createRuntime} from '../../core/companions/runtime.mjs';
import {callDialogue} from '../../core/sessions/call-dialogue.mjs';
import {createDiscoveryHost} from './discovery.mjs';
import {deliverOnce} from '../../core/events/delivery.mjs';
import {effectiveVoice,canUseVoice,voiceName,voiceKey,voiceKeys,callVoice} from '../../providers/realtime/voice-settings.mjs';
import {nativeMenu,parseTuning,personalVoices,findPersonal} from '../../providers/realtime/native-voice.mjs';
import {acceptsCallOption,callOptions,captionMenu,migrateCaption,replaceRemovedVoices} from '../../providers/realtime/call-options.mjs';
import {rvcOptions,rvcSelection,setRvcOption} from '../../providers/conversion/rvc-settings.mjs';
import {voiceCommand,hasCallLink,fallback,inviteText,recordingMode,callMode,cameraMode,cameraOn} from '../call/live.mjs';
import {callCandidate,mentionsCall,decision,acceptsCall,cancelsInvite,invitationCopy,invitationQuestion} from '../../providers/llm/call-skill.mjs';
import {randomInt} from 'node:crypto';
import {browseTopics,browseQuery,reserveLookup,shareKey} from '../../plugins/proactive/topics.mjs';
import {companion,chatLabel,officialChat} from '../../providers/profile.mjs';
import {ExaError} from '../../plugins/search/exa.mjs';
import {networkFailure} from '../../providers/subscription/network.mjs';
import {tailStart} from '../../core/memory/context.mjs';
import {createMemoryEditor} from '../../platform/storage/editor.mjs';
import {webPlan,webMode,webSummary,searchEngine,engineName,groundExa,wantsCitation,wantsDetail,casualReply,repeatSources,validateQuery,unsafeSearch,noSources,rejectedLink,voicedSearch} from '../../plugins/search/web.mjs';
import {planReply,pauseMs,typingPause,multiCommand,multiEnabled,preview} from '../../plugins/qq/replies.mjs';
import {voiceLine} from '../../plugins/qq/voice-reply.mjs';
import {createRecall,showNotes} from '../../providers/embedding/recall.mjs';
import {introduction} from '../../providers/llm/persona.mjs';
import {pictures,PictureError} from '../../plugins/qq/vision.mjs';
import {daily,delay,context,outreach,browsing,canBrowse,looksSecret,sensitive,command,describe,restorable} from '../../core/memory/memory.mjs';
const help=extras=>'我是 Astra，住在山顶天文台的银龙。照片、梗图和 GIF 都可以发给我。\n'+(extras?extras+'\n':'')+'想听声音就说「打个电话吧」，想让我看看就说「咱们视频一下」\n/通话 或 /视频通话  使用通话中心选好的声音，接听前也能切换\n/中文通话 或 /中文视频通话  直接准备中文声线\n在电脑「通话中心」里可直接拨号、选择声线、设置手机接听时是否开镜头\n/原版通话  这次关闭日语加速\n/语音回复 开 或 关  短消息用语音回复\n/语音回复 中文 或 日语  切换语音条语言，声线在电脑的「QQ」页选择\n/附带中文 开 或 关  语音后另发一条中文\n/声线  切换原生音色（Harema、Marin、Bailin 等），不限定回复语言\n/挂断  挂断或取消邀请\n/搜索 关键词  查公开资料\n/搜索引擎  查看或切换 Exa 和 OpenAI\n/出处  看刚才那条的来源\n/联网  查看搜索模式，支持 开、手动、关\n/人格  让我自我介绍\n/记忆 [页码]  查看长期记忆\n/回忆 主题  搜索相关记忆\n/记住 内容  固定一条偏好\n/忘记 编号  删除一条\n/上下文  查看原话、摘要和缓存用量\n/摘要  查看本机对话摘要\n/清空  清空近期上下文\n/清空记忆  删除全部记忆前确认\n/连发 开 或 /连发 关\n/连发 测试  试试三条消息\n/跟进 [页码]  查看待跟进的事\n/取消跟进 编号  取消一件\n/主动  查看主动聊天状态\n/主动 开 或 /主动 关\n/主动联网 开 或 /主动联网 关\n/状态  查看连接及用量';
function pictureSummary(response){
  const scene=response?.scene;
  return typeof scene==='string'&&!sensitive(scene)?scene.slice(0,180):'';
}
export function createDialogue({owner,setOwner,send,discovery,scheduler,openReceipts,voiceFactory,allowDeepCalls=false,voiceReplies,rvc,canConvert,captionModels=captionMenu(companion),ttsVoices=[],voiceChanges,silverVoice=null,frostVoice=null,sugarVoice=null,ask,count,summarize,reviewCall,judge,contextPolicy,search,exa,readExa,composeSearch,composeInvite,publishSources=()=>{},report,openStorage,readImages,readVoice,recall=createRecall(),now=Date.now,pause=typingPause,onNativeMenu,rehearsal=false}){
  const profiles=[silverVoice,frostVoice,sugarVoice];
  const translators=new Map(captionModels.filter(c=>c.translator).map(c=>[c.id,c.translator]));
  // Resolve old auto preferences without saving a permanent pin to this service.
  const defaultCaption=captionModels.find(c=>c.isDefault)?.id??'auto';
  const resolveCaption=id=>!id||id==='auto'?defaultCaption:id;
  function tuning(settings){
    const prefs=callOptions(settings,ttsVoices);
    prefs.captionModel=resolveCaption(prefs.captionModel);
    return prefs;
  }
  let lastLinks=[],handled=0,lastHits=0,online=false,serial=0,listening;
  let bubbles=0,searches=0,exaCalls=0,webCalls=0,typing=null,generation=0;
  const seen=new Set();
  const pin=owner?'':String(randomInt(10000000,100000000));
  // Calls and the editor belong to the local profile. QQ is a separate
  // transport: a gateway reconnect must not invalidate an active call.
  let callQuestion=null,inviteDelivery,cancelledThrough=0,qqState,receipts;
  const shortcutCopies=new WeakMap();
  const profile=createRuntime({
    id:companion.id,owner:()=>owner,openStorage,now,recall,count,summarize,contextPolicy,
    ask,reviewCall,state,prepareRecord,rehearsal,editor:createMemoryEditor(contextPolicy,now),
    allowFollow:()=>!!owner&&qqState!=='paused',
    canEdit:()=>outreachPlan.busy||voice?.settling?'busy':['connecting','active'].includes(voice?.phase)?'calling':undefined,
    afterEdit(reset){
      lastHits=0;
      if(reset){callQuestion=null;lastLinks=[];publishSources([]);}
    }
  });
  const {usage,memory,save,load,editMemory,converse}=profile;
  const canCall=()=>profile.active;
  const canChat=()=>online&&!!owner&&canCall();
  const extension=typeof discovery==='function'?discovery(()=>profile.session.slice(-3)):discovery;
  const explorer=extension&&createDiscoveryHost({...extension,get:()=>canCall()?profile.data:undefined,
    save,meter:meterDiscovery,now,subscribe:()=>scheduler?.subscribe('public',publicTick)});
  const outreachPlan=createOutreach(profile,{
    channel:{
      available:canChat,connection:()=>generation,sequence:()=>serial,
      async send(text,valid){
        if(!valid())return false;
        await send({scope:'c2c',targetId:owner},text);
        return true;
      },
      sources(links){lastLinks=links;if(links.length)publishSources(links);}
    },
    receipts:()=>receipts,explorer,calling:()=>voice?.busy,
    topics:{available:()=>!!composeSearch&&(searchEngine(profile.data)==='exa'?exa?.available()&&readExa:search),
      select:browseTopics},
    state,rejectedLink,browse,discover,onRecall:n=>{lastHits=n;},
    testMessage:'主动私聊测试～碳基工程师写出了自己的接班人，那谁来负责给我接梗？'
  });
  const {tick}=outreachPlan;
  let qqVoiceIssue='',qqVoiceSource='';
  // Older vaults followed the call's Japanese voice. Each language can
  // keep following its own call setting or pin a different local speaker.
  const voiceLanguage=()=>profile.data?.qqVoiceLanguage==='zh'?'zh':'ja';
  function qqVoices(){
    const pick=id=>id===''||typeof id==='string'&&/^[a-z][a-z0-9_-]{0,30}$/.test(id)?id:'@call';
    const qqTtsJa=pick(profile.data?.qqTtsJa),qqTtsZh=pick(profile.data?.qqTtsZh),qqVoiceLanguage=voiceLanguage();
    const zh=qqVoiceLanguage==='zh',choice=zh?qqTtsZh:qqTtsJa,key=zh?'ttsZh':'ttsJa';
    // Do not speak with another voice if a pinned WAV is no longer installed.
    const qqVoiceId=choice==='@call'?callOptions(profile.data,ttsVoices)[key]:
      acceptsCallOption(key,choice,ttsVoices)?choice:'';
    return {qqTtsJa,qqTtsZh,qqVoiceLanguage,qqVoiceId,qqVoiceResident:profile.data?.qqVoiceResident!==false};
  }
  const voiceReady=({qqVoiceId,qqVoiceLanguage}=qqVoices())=>
    !!qqVoiceId&&!!voiceReplies?.supports(qqVoiceId,qqVoiceLanguage);
  const qqVoiceOn=()=>profile.data?.qqVoice===true;
  const withCaption=()=>profile.data?.qqVoiceCaption!==false;
  function syncSpeaker(){
    const prefs=qqVoices();
    voiceReplies?.select(canChat()&&qqVoiceOn()&&voiceReady(prefs)?prefs.qqVoiceId:null,
      prefs.qqVoiceLanguage,prefs.qqVoiceResident);
  }
  function refreshVoices(removed,routes=[]){
    voiceReplies?.refresh?.(routes);
    if(canCall()){
      const patch=replaceRemovedVoices(profile.data,ttsVoices,removed);
      if(Object.keys(patch).length){
        if(!save({...profile.data,...patch}))return;
        qqVoiceIssue='';
      }
      if(removed)voice?.refreshInvitation?.(removed,ttsVoices.find(v=>v.id===removed)?.language);
      for(const {id,language} of routes)voice?.refreshInvitation?.(id,language==='zh'?'ja':'zh');
      syncSpeaker();
      if(!profile.pending&&!outreachPlan.busy)state('online');
    }
  }
  function updateVoice(name,value){
    if(name==='qqVoiceLanguage'){
      if(value!=='ja'&&value!=='zh')return 'invalid';
    }else if(name==='qqTtsJa'||name==='qqTtsZh'){
      const key=name==='qqTtsZh'?'ttsZh':'ttsJa';
      if(value!=='@call'&&!acceptsCallOption(key,value,ttsVoices))return 'invalid';
    }else if(typeof value!=='boolean'||(name==='qqVoice'&&value&&!voiceReady()))return 'invalid';
    if(!save({...profile.data,[name]:value}))return 'storage';
    if(name!=='qqVoiceCaption'){
      qqVoiceIssue='';
      syncSpeaker();
    }
    return 'ok';
  }
  // Leave old profiles untouched while the desktop mode selector is hidden.
  const callPreferences=()=>({
    callMode:allowDeepCalls?callMode(profile.data?.callMode):'live',
    cameraMode:cameraMode(profile.data?.cameraMode)
  });
  const rvcState=()=>({...rvcOptions(profile.data,rvc),rvcReady:!!canConvert?.(rvcSelection(profile.data,rvc))});
  // Private panel channel. Never put custom voice IDs, style instructions
  // or audition text in status.json, a QQ message or the browser invitation.
  function publishNative(){
    if(canCall()&&onNativeMenu)onNativeMenu(nativeMenu(profile.data,['sugar','frost','silver']
      .filter(key=>canUseVoice(key,...profiles)).map(key=>({key,name:voiceName(key),group:'本机预设'}))));
  }
  function nativeSetup(){
    if(!canCall()||!profile.persistent)return null;
    return {choice:effectiveVoice(profile.data,...profiles),context:callVoice(profile.data,...profiles),
      personal:personalVoices(profile.data),rvc:rvcOptions(profile.data,rvc),selection:rvcSelection(profile.data,rvc)};
  }
  function editNative(action,value){
    if(!canCall()||!profile.persistent)return 'offline';
    const next={...profile.data};
    if(action==='save'){
      if(profile.pending||outreachPlan.busy)return 'busy';
      const tuning=parseTuning(value);
      if(!tuning)return 'invalid';
      next.nativeTuning=tuning;
    }else if(action==='add'){
      const list=personalVoices(profile.data);
      if(list.length>=100||!personalVoices({nativeLibrary:[value]}).length||
         list.some(item=>item.key===value.key||item.id===value.id||item.name===value.name))return 'duplicate';
      next.nativeLibrary=[...list,value];
      next.voiceChoice=value.key;
    }else if(action==='remove'){
      if(profile.pending||outreachPlan.busy)return 'busy';
      if(!findPersonal(profile.data,value))return 'invalid';
      next.nativeLibrary=personalVoices(profile.data).filter(item=>item.key!==value);
      if(next.voiceChoice===value)next.voiceChoice='marin';
    }else return 'invalid';
    if(!save(next))return 'storage';
    publishNative();
    if(!outreachPlan.busy&&!profile.pending)state('online');
    return 'ok';
  }
  function refreshRvc(catalog){
    // Rebuild only the set of local choices. Each existing invitation
    // already owns a separate snapshot, and a scan never changes the vault.
    rvc=catalog;
    return rvcState();
  }
  const allowVoiceWeb=()=>webMode(profile.data)==='auto'&&searchEngine(profile.data)==='exa'&&!!exa&&!!readExa;
  function voiceDialogue(){
    // Translate the two legacy wire names here. Session policy stays
    // independent of the transport used for reasoning and frame analysis.
    const hooks=callDialogue(profile,{
      ask(messages,text,{viewDescription,reasoningSession,...ctx}){
        if(viewDescription)ctx.subscriptionView=viewDescription;
        if(reasoningSession)ctx.subscriptionPhone=reasoningSession;
        return ask(messages,text,ctx);
      },
      judge,localAsr:companion.localAsr,carrySession:companion.callSource==='subscription',state,
      defaults:record=>callVoice(record,...profiles),
      resolveTranslator(value){
        const id=resolveCaption(value);
        if(translators.has(id))return {id,translator:translators.get(id)};
      },
      web:{enabled:allowVoiceWeb,plan:webPlan,validate:validateQuery,lookup},
      showSources(links){lastLinks=links;publishSources(links);}
    });
    return {...hooks,delegate({subscriptionPhone,subscriptionView,...input}){
      return hooks.delegate({...input,reasoningSession:subscriptionPhone,viewDescription:subscriptionView});
    }};
  }
  const voice=voiceFactory?.({
    callDefaults:()=>canCall()?callPreferences():{callMode:'live',cameraMode:'off'},
    callTuning:()=>tuning(canCall()?profile.data:null),
    conversionSettings:()=>canCall()?rvcSelection(profile.data,rvc):null,
    previewVoice:()=>canCall()?effectiveVoice(profile.data,...profiles):undefined,
    recordingDefault:()=>canCall()?recordingMode(profile.data.autoRecord):'off',
    ...voiceDialogue()
  });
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
    if(!canChat()||generation!==connection||!voice)return;
    cancelDelivery();
    const delivery=inviteDelivery=new AbortController();
    const allowed=()=>canChat()&&generation===connection&&!delivery.signal.aborted;
    let seq=0,notice;
    const passive=async text=>{
      if(!allowed())return;
      await send(msg.replyTarget,text,++seq);
      if(seq===1)handled++;
      bubbles++;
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
      else await send({scope:'c2c',targetId:owner},invitation);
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
    return sendInvite(null,generation,{accelerated,video});
  }
  function callControlText(action){
    callQuestion=null;
    if(action==='status')return statusText();
    return stopCall()?'挂啦。想聊天随时叫我。':'目前没有电话或邀请。';
  }
  async function handleCall(msg,action,version,connection,{confirm=false,question,copy}={}){
    if(!voice||!canChat()||connection!==generation)return;
    if(version<=cancelledThrough&&action!=='end'&&action!=='status')return;
    if(version!==serial&&action!=='end'&&!String(msg.content??'').trim().startsWith('/'))return;
    if(!save())return;
    if(action==='end'||action==='status'){
      await reply(msg,callControlText(action),{version,connection});
    }else if(voice.busy&&(voice.desktop||voice.phase!=='ready'||confirm)){
      await reply(msg,statusText(),{version,connection});
    }else if(confirm){
      const sent=await reply(msg,invitationQuestion(question,action==='video'),{version,connection});
      if(sent&&version>cancelledThrough&&version===serial&&generation===connection)
        callQuestion={action,copy,until:now()+120000};
    }else{
      const preferred=action.startsWith('live-zh-')?'live-zh':action.startsWith('zh-')?'hybrid-zh':undefined;
      void sendInvite(msg,connection,{accelerated:action!=='original',video:action==='video'||action.endsWith('-video'),preferred,copy})
        .catch(()=>{if(connection===generation)state('sendError');});
    }
    if(connection===generation)state('online');
  }
  function callProgress(){
    return profile.data.pendingCalls?.length?'通话文字已保存，正在整理回忆。':
      profile.data.callReviewFailed?'上次通话整理未完成，已保留符合条件的原话。':'';
  }
  function showSummaries(){
    const call=profile.data.callSummary;
    return [callProgress(),call&&'通话摘要 · '+call.turns+' 轮 · '+new Date(call.at).toLocaleString('zh-CN',{hour12:false})+'\n'+call.text,
      profile.data.digest&&'早期对话摘要 · '+profile.data.digest.turns+' 轮\n'+profile.data.digest.text].filter(Boolean).join('\n\n')||
      '还没有对话摘要。没有达到整理阈值时会保留原话。';
  }
  function describeContext(){
    const m=memory.stats(profile.session,profile.data.digest);
    const recent=m.lastInput?'上次'+(m.lastMode==='chat'?'对话':'主动判断')+'输入 '+m.lastInput+
      ' tokens，带了 '+m.lastTurns+' 轮原话，缓存命中 '+m.lastCached+'，写入 '+m.lastWritten+'。':'本次连接还没有对话用量。';
    return '本机原话 '+m.contextTurns+' 轮，正文 '+m.contextChars+' 字符，长期记忆 '+profile.data.notes.length+' 条。\n'+
      '摘要覆盖 '+m.summaryTurns+' 轮，已整理 '+m.compressions+' 次。历史约 '+m.estimatedHistory+' tokens。\n'+
      '模型窗口 '+m.contextWindow+' tokens，输入约 '+m.contextTrigger+' tokens 时整理旧对话。\n'+recent+
      (m.temporary?'\n上次临时只带了近期对话，较早原话仍在本机。':'')+
      (m.summaryFailed?'\n上次摘要未成功，稍后聊天时会重试。':'')+
      (callProgress()?'\n'+callProgress():profile.data.callSummary?'\n最近一份通话摘要整理了 '+profile.data.callSummary.turns+' 轮。':'');
  }
  function state(name,extra={}){
    if(profile.data)daily(profile.data,now());
    const speech=qqVoices();
    if(name==='online'&&profile.running&&!online)name='local';
    report(profile.fault?'memoryError':name,{qqState,calls:usage.calls,tokens:usage.tokens,handled,bubbles,searches,exaCalls,webCalls,searchEngine:engineName(profile.data),webMode:webMode(profile.data),multiReply:multiEnabled(profile.data),notes:profile.data?.notes.length??0,
      ...memory.stats(profile.session,profile.data?.digest),retrieval:recall.mode,hits:lastHits,turns:profile.data?.turns?.length??0,proactive:!!profile.data?.enabled,waiting:!!profile.data?.waiting,pushed:profile.data?.pushed??0,pushLimit:outreach.limit,
      browsePreference:profile.data?.browseEnabled!==false,browseEnabled:!!profile.data&&browsing(profile.data),browsed:profile.data?.browsed??0,browseLimit:outreach.lookups,
      ...explorer?.stats(),
      chatSource:companion.chatSource,callSource:companion.callSource,auxSource:companion.auxSource,localAsr:companion.localAsr,
      chatModel:chatLabel(companion),callAvailable:!!voice,...callPreferences(),...tuning(profile.data),autoRecord:recordingMode(profile.data?.autoRecord),
      ...rvcState(),
      ...speech,qqVoice:qqVoiceOn(),qqVoiceCaption:withCaption(),qqVoiceReady:voiceReady(speech),qqVoiceIssue,qqVoiceSource,qqVoicePhase:voiceReplies?.phase??'off',
      voiceChoice:effectiveVoice(profile.data,...profiles),hasSilver:!!silverVoice,hasFrost:!!frostVoice,hasSugar:!!sugarVoice,
      result:profile.data?.lastResult??'',...extra});
  }
  // Local UI has a fixed set of options, never a text/owner-message endpoint.
  // Share the QQ command semantics without sending a reply or delaying outreach.
  function configure(name,value){
    if(!canCall()||!profile.persistent)return 'unavailable';
    // Revoking a permission must work even while selection is in flight.
    if((profile.pending||outreachPlan.busy)&&!(explorer?.owns(name)&&value===false))return 'busy';
    const next={...profile.data};
    const toggle=value===true?'开':value===false?'关':null;
    if(['qqVoice','qqVoiceResident','qqVoiceCaption','qqVoiceLanguage','qqTtsJa','qqTtsZh'].includes(name)){
      const result=updateVoice(name,value);
      if(result==='ok')state('preferences');
      return result;
    }
    if(toggle&&explorer?.owns(name))next[name]=value;
    else if(name==='multiReply'&&toggle)multiCommand(next,'/连发 '+toggle);
    else if(name==='proactive'&&toggle)command(next,'/主动 '+toggle,now());
    else if(name==='browsePreference'&&toggle)command(next,'/主动联网 '+toggle,now());
    else if(name==='webMode'&&['auto','manual','off'].includes(value)){
      webPlan(next,'/联网 '+({auto:'开',manual:'手动',off:'关'})[value],false);
    }else if(name==='searchEngine'&&['Exa','OpenAI'].includes(value)){
      if(!officialChat(companion)&&value==='OpenAI')return 'invalid';
      webPlan(next,'/搜索引擎 '+value,false);
    }else if(name==='voiceChoice'&&(canUseVoice(value,...profiles)||findPersonal(profile.data,value))){
      next.voiceChoice=value;
    }else if(name==='autoRecord'&&recordingMode(value)===value){
      next.autoRecord=value;
    }else if(allowDeepCalls&&name==='callMode'&&callMode(value)===value){
      next.callMode=value;
    }else if(name==='cameraMode'&&cameraMode(value)===value){
      next.cameraMode=value;
    }else if(acceptsCallOption(name,value,ttsVoices)){
      if(name==='captionModel'&&(companion.localAsr||!translators.has(value)))return 'invalid';
      next[name]=value;
    }else if(!setRvcOption(next,rvc,name,value))return 'invalid';
    const before=profile.data;
    if(!save(next))return 'storage';
    if(name==='ttsJa'||name==='ttsZh'){
      const {qqVoiceLanguage,qqTtsJa,qqTtsZh}=qqVoices();
      const follows=qqVoiceLanguage==='zh'?name==='ttsZh'&&qqTtsZh==='@call':name==='ttsJa'&&qqTtsJa==='@call';
      if(follows){qqVoiceIssue='';syncSpeaker();}
    }
    explorer?.changed(before);
    state('preferences');
    return 'ok';
  }
  function prepareRecord(loaded,existing){
    receipts=openReceipts?.();
    if(existing)migrateCaption(companion,loaded,captionModels);
    else loaded.independentCaptions=true;
    Object.assign(loaded,replaceRemovedVoices(loaded,ttsVoices,undefined,voiceChanges));
    // Migrate the old Chinese voice preference once. A new companion must
    // never inherit another companion's setting from the shared library.
    if(!acceptsCallOption('audioStreaming',loaded.audioStreaming)){
      const id=callOptions(loaded,ttsVoices).ttsZh;
      loaded.audioStreaming=!existing||ttsVoices.find(v=>v.id===id)?.breezeStreaming!==false;
    }
    voiceChanges=undefined;
    // A compatible model does not implicitly turn on an external search
    // service. Remember the previous mode when switching providers.
    const compatible=!officialChat(companion);
    if(compatible!==!!loaded.compatibleSearch){
      const prior=loaded.webMode??'auto';
      loaded.webMode=loaded.alternateWebMode??(compatible?'off':'auto');
      loaded.alternateWebMode=prior;
      loaded.compatibleSearch=compatible;
    }
    // Migrate the selected engine once. A later explicit switch sticks.
    if(exa&&readExa&&loaded.searchEngine==null)loaded.searchEngine='exa';
  }
  function activate(){
    const first=profile.start();
    syncSpeaker();
    if(first){
      publishNative();
      scheduler?.subscribe('outreach',tick);
      explorer?.start();
    }
    state('online');
  }
  function ready(){
    if(profile.running&&!owner)return;
    online=true;
    qqState=owner?'online':'pair';
    if(!owner)return state('pair',{pin});
    activate();
  }
  function dropTransport(){
    cancelDelivery();
    listening?.abort();
    lastLinks=[];online=false;
    generation++;
    serial++;
    typing?.abort();
    callQuestion=null;
  }
  // Only a desktop-initiated local start (or a known, previously paired
  // account) can enter here. An unfinished QQ pairing never grants access.
  function localReady(reason='unbound'){
    if(!owner&&(online||reason!=='unbound'))return;
    if(online)dropTransport();
    qqState=reason;
    activate();
  }
  function disconnect(){
    profile.stop();qqState='stopped';
    dropTransport();
    explorer?.stop();scheduler?.stop();stopCall(true);
    voiceReplies?.close();
  }
  function clear(){
    stopCall(true);
    lastLinks=[];publishSources([]);
    profile.data.browseHistory=[];profile.data.sharedPages=[];explorer?.clear();
    profile.clear();lastHits=0;
  }
  async function reply(msg,value,{split=false,version=serial,connection=generation,checkpoint,withoutLinks,spoken,valid}={}){
    const {parts,natural,late}=planReply(value,split&&version===serial);
    let firstSeq=1;
    if(spoken&&parts.length===1&&version===serial&&canChat()&&!voice?.busy){
      const ctl=typing=new AbortController();
      const caption=withCaption();
      state('speaking');
      let prepared;
      const {qqVoiceId,qqVoiceLanguage}=qqVoices();
      try{prepared=await voiceReplies.prepare(msg.replyTarget,qqVoiceId,spoken,ctl.signal,qqVoiceLanguage);}
      finally{typing=null;}
      if(connection!==generation||!canChat())return '';
      if(prepared.issue)qqVoiceIssue=prepared.issue;
      if(prepared.send&&!ctl.signal.aborted&&version===serial&&!voice?.busy){
        // Only a definite refusal may fall back to text after a send attempt.
        // A timeout or missing receipt must never trigger a duplicate message.
        const sent=await prepared.send();
        if(connection!==generation)return '';
        if(sent===true){
          handled++;bubbles++;qqVoiceIssue='';
          // The Chinese rendering represents both bubbles, including when
          // visible subtitles are off. Checkpoint before the second send.
          if(checkpoint&&!checkpoint(parts[0],!caption))return parts[0];
          if(caption){await send(msg.replyTarget,parts[0],2);bubbles++;}
          return parts[0];
        }
        if(sent!==false)throw Error('voice delivery unknown');
        firstSeq=2;qqVoiceIssue='rejected';
      }
    }
    let delivered='';
    for(let i=0;i<parts.length;i++){
      if(connection!==generation)break;
      if(i&&natural){
        if(version!==serial)break;
        const ctl=new AbortController();
        typing=ctl;
        const ms=pauseMs(parts[i],late&&i===parts.length-1);
        const start=now();
        state('typing',{done:i,total:parts.length});
        try{await pause(ms,ctl.signal);}
        finally{typing=null;}
        const elapsed=now()-start;
        if(ctl.signal.aborted||version!==serial||elapsed<0||elapsed>ms+5000)break;
      }
      let confirmed=parts[i];
      try{await send(msg.replyTarget,confirmed,i+firstSeq);}
      catch(e){
        if(!withoutLinks||parts.length!==1||!rejectedLink(e)||connection!==generation||valid&&!valid())throw e;
        confirmed=withoutLinks;
        await send(msg.replyTarget,confirmed,2);
      }
      if(valid&&!valid())break;
      if(i===0)handled++;
      bubbles++;
      delivered+=(i&&natural?'\n':'')+confirmed;
      if(checkpoint&&!checkpoint(delivered,i===parts.length-1))break;
    }
    return delivered;
  }
  async function lookup(query,time,style,live){
    const useExa=searchEngine(profile.data)==='exa';
    if(useExa&&!exa?.available())throw new ExaError(exa?'cooldown':'unavailable');
    usage.start();searches++;state('searching');
    if(useExa){
      exaCalls++;webCalls++;
      const pages=await exa.search(query,time,style);
      if(!live()||!pages.length)return {verified:false};
      usage.start();state('reading');
      const digest=await readExa(query,time,style,pages);
      usage.spent(digest,profile.runId,'aux');
      memory.observe(digest.usage);
      return groundExa(pages,digest.points,style);
    }
    const result=await search(query,time,style);
    usage.spent(result,profile.runId,'aux');
    memory.observe(result.usage);
    webCalls+=result.webCalls||0;
    return result;
  }
  async function phrase(result,question,query,ctx,scene,style){
    if(!composeSearch||!result.passages?.length)return null;
    usage.start();state(style==='share'?'considering':'thinking');
    try{
      const speech=await composeSearch({question,query,style,time:ctx.time,scene,
        notes:ctx.notes,previous:ctx.previous,recent:profile.session.slice(tailStart(profile.session,2000)),
        facts:result.passages.map(p=>p.text)});
      usage.spent(speech,profile.runId,'aux');
      memory.observe(speech?.usage);
      const next=voicedSearch(result,speech?.paragraphs);
      if(style==='share'&&next){
        const text=speech.paragraphs.join('').trim();
        if(!text||sensitive(text)||Array.from(text).length>120)return null;
      }
      return next;
    }catch{
      // A failed wording pass must not trigger another search or publication.
      return null;
    }
  }
  function meterDiscovery(name,r){
    if(name==='model')usage.start();
    if(name==='spent'){usage.spent(r,profile.runId,'aux');memory.observe(r?.usage);}
    if(name==='feed'||name==='exa'||name==='read'){webCalls++;if(name==='exa'){exaCalls++;searches++;}}
  }
  function available(){
    const version=serial,connection=generation;
    return ()=>canCall()&&version===serial&&connection===generation&&!profile.pending&&!outreachPlan.busy&&!voice?.busy;
  }
  const publicTick=()=>explorer?.pulse(available());
  const localPlugin=action=>explorer?.local(action,available());
  async function watch(msg,intent,version,connection){
    const live=()=>canChat()&&generation===connection;
    const say=text=>reply(msg,text,{version,connection});
    const command=explorer.control(intent);
    if(command?.clear){lastLinks=[];publishSources([]);}
    const notice=command?.text||explorer.notice(intent);
    if(notice){
      await say(notice);
      return state('online');
    }
    lastLinks=[];publishSources([]);state(explorer.reading);
    const item=await explorer.prepare(intent,live);
    if(!item?.live())return live()&&state('online');
    if(item.notice||!item.text){
      await say(item.notice||'我没看清这条的梗，给我指一下是哪几秒？');
      return state('online');
    }
    let delivered;
    const result=await deliverOnce({signal:item.signal,allowed:item.live,
      reserve:id=>receipts?.reserve(id,now(),msg.messageId)??true,
      dispatch:async valid=>{
        delivered=await reply(msg,item.text,{version,connection,withoutLinks:item.withoutLinks,valid});
        return !!delivered;
      },
      classify:e=>rejectedLink(e)?'failed':'unknown'});
    try{receipts?.settle(result);}catch{/* Keep the unknown attempt reserved. */}
    const privateTurn=/(?:别记|不要留存|不留记录|别留记录|不要记录|不记录|不[要用必]记|别保存|不要保存|不许记|别存|不要存|忘了这|忘掉|保密)/.test(String(msg.content));
    if(!privateTurn)item.settle(result);
    if(!item.live())return;
    if(result.status!=='sent')return state('sendError');
    profile.data.waiting=false;delay(profile.data,now());
    if(!privateTurn){
      const turn={user:item.prompt,assistant:delivered};
      if(restorable(turn))profile.session.push(turn);
      lastLinks=[item.link];publishSources(lastLinks);
    }
    save();state('answered');
  }
  async function browse(live){
    const position=explorer.reserve();
    reserveLookup(profile.data,explorer.id);
    if(!save())return null;
    state(explorer.reading);
    const item=await explorer.prepare({kind:'share'},live,position);
    if(!item?.live())return null;
    item.remember(false);
    if(!save()||!item.body||sensitive(item.body)||Array.from(item.body).length>120)return null;
    const links=[item.link];
    const key=shareKey({verified:true,links,passages:[{text:item.body}]},profile.data,profile.session);
    if(!key)return null;
    return {text:item.text,key,links,item};
  }
  function quotedMessage(msg){
    // QQ puts the quoted message in msgElements on type 103.
    return msg.msgType===103||msg.refMsgIdx||msg.messageReference||msg.message_reference;
  }
  async function receive(msg,id,version,connection){
    if(outreachPlan.outbound)await outreachPlan.outbound;
    const note=msg.attachments?.length===1?(await import('../../plugins/qq/voice.mjs')).voiceAttachment(msg):null;
    if(connection!==generation||owner&&owner!==id)return;
    let text=String(msg.content??'').trim();
    if(!owner){
      if(note||text.replace(/\s/g,'')!=='绑定'+pin)return;
      setOwner(id);
      owner=id;
      load();
      await reply(msg,'绑定成功。现在只有你能和我私聊，发一句「你好」试试吧。');
      return ready();
    }
    load();
    if(profile.fault){
      await reply(msg,'本机加密记忆暂不可用。请检查电脑上的 DragonBot 窗口后重新连接。');
      return state('memoryError');
    }
    delay(profile.data,now());
    const images=pictures(msg);
    const priorQuestion=callQuestion;callQuestion=null;
    if(note){
      const model=tuning(profile.data).asrModel;
      text='';
      if(readVoice&&(note.voice_wav_url||note.url)){
        state('thinking');
        listening=new AbortController();
        try{text=(await readVoice(note,{model,signal:listening.signal})).trim();}
        catch{text='';}
        finally{listening=null;}
        if(connection!==generation)return;
      }
      qqVoiceSource=text?model:'unavailable';
      if(!text&&typeof note.asr_refer_text==='string'){
        text=note.asr_refer_text.trim();
        if(text)qqVoiceSource='qq';
      }
      if(!text||/^[／/]/.test(text)){
        await reply(msg,text?'指令请用文字或菜单发送。':'这条语音没听清，能再说一次或发文字吗？',{version,connection});
        return state('online');
      }
    }
    if(hasCallLink(text)){
      await reply(msg,'这是私人通话链接，别转发哦。想重新接通，先发 /挂断，再发 /通话。',{version,connection});
      return state('online');
    }
    const speechCommand=!images.length&&/^\/(语音回复|附带中文)\s*(开|关|状态)?$/.exec(text);
    const languageCommand=!images.length&&/^\/语音回复\s*(中文|日语)$/.exec(text);
    if(speechCommand||languageCommand){
      const change=speechCommand?.[2]||languageCommand?.[1];
      const name=speechCommand?.[1]==='附带中文'?'qqVoiceCaption':'qqVoice';
      const result=languageCommand?updateVoice('qqVoiceLanguage',change==='中文'?'zh':'ja'):
        change==='开'||change==='关'?updateVoice(name,change==='开'):'ok';
      const label=voiceLanguage()==='zh'?'中文':'日语';
      const status=label+'语音回复'+(qqVoiceOn()?'已开':'已关')+'，附带中文'+(withCaption()?'已开':'已关')+'。';
      const answer=result==='storage'?'没能保存，检查一下电脑上的 DragonBot。':
        result==='invalid'?'电脑上还没有可用的'+label+'声线，先用文字聊吧。':
        status+(qqVoiceOn()&&!voiceReady()?label+'声线暂不可用，先用文字聊。':'')+
        (!change||change==='状态'?'\n/语音回复 开 或 关\n/语音回复 中文 或 日语\n/附带中文 开 或 关':'');
      await reply(msg,answer,{version,connection});
      return state('online');
    }
    if(!images.length&&/^\/声线/i.test(text)){
      if(companion.localAsr||companion.callSource==='subscription'){
        await reply(msg,companion.localAsr?'这条线路用本地识别和配音。在电脑的「通话中心」选中文或日语就能换声线。':
          'GPT-Live 订阅通话用 Codex 自带的声音。你也可以在通话中心选本地中文或日语配音。',{version,connection});
        return state('online');
      }
      const arg=text.slice(3).trim().toLowerCase();
      const choice=voiceKey(arg);
      const selected=effectiveVoice(profile.data,...profiles);
      const next=findPersonal(profile.data,selected)?'自定义声线':voiceName(selected);
      const options=voiceKeys.filter(k=>['silver','sugar','frost','marin','bailin','harema'].includes(k)&&canUseVoice(k,...profiles)).map(k=>'/声线 '+voiceName(k));
      const hint='发 '+options.join(' 或 ')+' 就能换音色。其他内置声线可按英文名切换，完整列表和调音在电脑「通话设置」里。原生通话里也能开关变声。';
      let answer;
      if(!arg||arg==='状态'){
        answer='「原生」下一通用'+next+'。'+hint;
      }else if(!choice||!canUseVoice(choice,...profiles)){
        answer='下一通仍用'+next+'。'+hint;
      }else{
        const ok=save({...profile.data,voiceChoice:choice});
        answer=ok?'好，「原生」下一通用'+voiceName(choice)+'。'+(voice?.phase==='active'?'这通咱们照旧聊。':''):'没能保存声线选择，请检查本机记忆。';
      }
      await reply(msg,answer,{version,connection});
      return state('online');
    }
    // Only the next verified owner message may accept a recent question.
    const quoted=quotedMessage(msg);
    if(!voice&&!note&&!images.length&&!quoted&&voiceCommand(text)){
      await reply(msg,'在电脑的「伙伴管理 → 模型与密钥」选订阅通话，或填入 OpenAI 通话密钥就能打电话。',{version,connection});
      state('online');return;
    }
    const plain=!!voice&&!images.length&&!msg.attachments?.length&&!quoted;
    if(plain){
      let action=voiceCommand(text);
      if(!action&&priorQuestion&&now()<priorQuestion.until&&acceptsCall(text))
        return handleCall(msg,priorQuestion.action,version,connection,{copy:priorQuestion.copy});
      if(!action&&cancelsInvite(text)&&['opening','ready'].includes(voice.phase))action='end';
      if(action)return handleCall(msg,action,version,connection);
    }
    const secret=looksSecret(text);
    const beforeWeb={webMode:profile.data.webMode,searchEngine:profile.data.searchEngine};
    const web=note?{reason:'off'}:secret||text.length>6000?{}:webPlan(profile.data,text,!!images.length,searches);
    if(beforeWeb.webMode!==profile.data.webMode||beforeWeb.searchEngine!==profile.data.searchEngine)
      explorer?.changed({...profile.data,...beforeWeb});
    const intent=!note&&!secret&&!images.length&&explorer?.match(text,web);
    if(intent)return watch(msg,intent,version,connection);
    if(web.repeat&&lastLinks.length){
      const cached=repeatSources(lastLinks);
      await reply(msg,cached,{version,connection,withoutLinks:cached.withoutLinks});
      if(connection===generation)state('online');
      return;
    }
    let local=secret?'这条看起来含有密钥，我没有把它传给模型。请撤销已暴露的密钥。':
      text.length>6000?'消息有点长，分成几条再发给我吧。':
      note?null:
      !text&&!images.length?'这条没收到可读的文字或图片。如果是表情包，试试从相册发原图。':
      text==='/人格'?introduction():
      text==='/上下文'?describeContext()+'\n按输入用量整理，保留最新的完整问答。发 /摘要 查看整理结果，/清空 会清除原话和摘要，保留长期记忆。':
      text==='/摘要'?showSummaries():
      text==='/连发 测试'||text==='/连发测试'?preview:
      text==='/帮助'||text==='/help'?(companion.legacy?help(explorer?.help):help(explorer?.help).replace(/^.*?。/,()=>introduction())):
      text==='/状态'||text==='/status'?companion.name+' 在线 · '+chatLabel(companion)+'\n本次连接已调用 '+usage.calls+' 次，共 '+usage.tokens+' tokens。\n自然连发'+(multiEnabled(profile.data)?'已开':'已关')+' · 已回复 '+handled+' 轮，共 '+bubbles+' 条。\n'+webSummary(profile.data,searches)+'本次用 Exa 搜了 '+exaCalls+' 次。\n'+describeContext()+'\n记忆检索 · '+recall.mode+'，上次选中 '+lastHits+' 条。\n'+describe(profile.data,now()):
      web.local??multiCommand(profile.data,text)??command(profile.data,text,now(),clear);
    if(local===null&&text.startsWith('/回忆')){
      const query=text.slice(3).trim();
      if(!query)local='发 /回忆 加主题，例如 /回忆 旅行。';
      else{
        const matches=await recall.search(profile.data,query,{explicit:true});
        lastHits=matches.length;
        local=matches.length?'找到这些相关记忆（'+recall.mode+'）\n'+showNotes(matches)+'\n/忘记 编号 可删除。':'没有找到相关记忆。可以换个说法，或发 /记忆 查看列表。';
      }
    }
    if(local!==null){
      if(text.startsWith('/记住'))await recall.sync(profile.data);
      const saved=save();
      await reply(msg,saved?local:'未能保存改动，请在电脑上检查后重新连接。',{version,connection,split:local===preview});
      if(connection===generation)state('online');
      return;
    }
    lastLinks=[];
    const turn=profile.beginChat(text,{image:!!images.length,direct:!!web.direct});
    const {ctx}=turn;
    if(note)ctx.voiceNote=true;
    if(qqVoiceOn()&&voiceReady()&&!voice?.busy&&!text.startsWith('/')&&!sensitive(text)&&!web.direct){
      ctx.qqVoice=true;
      ctx.qqVoiceLanguage=voiceLanguage();
      if(ctx.qqVoiceLanguage==='zh'&&voiceReplies.dynamicTone)ctx.qqVoiceTone=true;
    }
    ctx.multiReply=multiEnabled(profile.data)&&!ctx.qqVoice;
    ctx.web=web;
    ctx.callSupport=!!(plain&&canCall()&&!web.direct&&!web.explicit&&!web.caption&&mentionsCall(text));
    ctx.callSkill=ctx.callSupport&&callCandidate(text);
    if(images.length){
      state('viewing');
      try{ctx.images=await readImages(images);}
      catch(e){
        if(connection!==generation||(qqState&&!canChat()))return;
        await reply(msg,e instanceof PictureError?e.message:'这张图没能打开，试试发原图。',{version,connection});
        return state('pictureError');
      }
    }
    await turn.retrieve(web.direct??text);
    if(connection!==generation)return;
    lastHits=ctx.notes.length;
    let response,searching=false,sources=[];
    try{
      if(!web.direct){
        response=await turn.ask(web.caption??text,()=>connection===generation&&!profile.fault);
        if(connection!==generation)return;
        const call=ctx.callSkill&&decision(text,response);
        if(call)return handleCall(msg,call.video?'video':'invite',version,connection,
          {confirm:call.confirm,question:response.question,copy:invitationCopy(response.callCopy)});
      }
      // A model suggestion is never enough on its own. Only the local plan
      // made from the current owner's text can enable search.
      const requested=web.direct||(web.plan&&response?.searchQuery?.trim());
      if(requested){
        const query=validateQuery(requested);
        if(!query){
          await reply(msg,unsafeSearch,{connection});
          return state('online');
        }
        searching=true;
        const style=wantsDetail(text)?'detail':'chat';
        const result=await lookup(query,ctx.time,style,()=>connection===generation&&!profile.fault);
        if(connection!==generation)return;
        if(!result.verified){
          await reply(msg,noSources,{connection});
          return state('noSources');
        }
        const scene=images.length?pictureSummary(response):'';
        const final=await phrase(result,web.direct??web.caption??text,query,ctx,scene,style)??result;
        if(connection!==generation)return;
        sources=result.links??[];
        const showLinks=searchEngine(profile.data)==='openai'||wantsCitation(text,!!images.length);
        response=showLinks?{out:final.out,scene,withoutLinks:final.withoutLinks}:{out:final.plain,scene};
      }
    }catch(e){
      if(connection!==generation)return;
      if(profile.fault)return state('memoryError');
      const network=networkFailure(e);
      const problem=e instanceof ExaError?(
        e.reason==='private'?unsafeSearch:
        ['limit','cooldown'].includes(e.reason)?(officialChat(companion)?'Exa 这会儿限流了。晚点再查，或者发 /搜索引擎 OpenAI 切回去。':'Exa 暂时限流了，晚点再查吧。'):
        e.reason==='timeout'?'Exa 这次查得有点久，先不瞎猜。':'这次没能从 Exa 拿到资料，普通聊天照常。'):
        e.missingChatKey?'聊天还没配密钥。请在「模型与密钥」里填写，或把聊天也切到 ChatGPT 订阅。':
        e.subscription==='quota'?'ChatGPT 的订阅额度暂时用完了，稍后再试。':
        e.subscription==='login'?'要先在电脑上的 Codex 登录 ChatGPT，再回来找我。':
        e.subscription==='missing'?'电脑上没找到 Codex，请先安装并登录 ChatGPT。':
        e.subscription==='model'?'选的订阅模型暂时不可用，请在「模型与密钥」刷新列表，换一个或选「跟随 Codex」。':
        e.subscription==='unsupported'?'这个 Codex 版本或账号暂不支持这项功能。':
        e.subscription==='timeout'?'订阅回复超时了，可以在电脑的「偏好设置 → 网络代理」检测连接。':
        e.subscription==='connection'?'暂时连不上订阅服务，可以在电脑的「偏好设置 → 网络代理」检测连接。':
        e.subscription?'订阅连接暂时没成功，请在电脑的「模型与密钥」里检查登录。':
        e.http===401?'API 密钥不可用，请更新后再重启。':
        e.http===402||e.quota?'API 额度不足，请检查 API 账单。':
        e.http===429?'请求太快了，稍后再试。':
        searching?(network==='timeout'?'这次联网查得太久了，稍后再试试。':
          [400,403].includes(e.http)?'联网工具暂时不可用，请检查 API 项目的搜索权限。普通聊天仍可用。':
          '这次没连上搜索服务，没能核实。过一会儿再问我吧。'):
        images.length&&[400,413,422].includes(e.http)?'模型没能读这张图，试试换成较小的 JPG 或 PNG。':
        e.http===403?'暂时没有这个模型的访问权限。':
        network==='timeout'?'API 回复超时了，请检查网络代理或模型响应速度。':
        network==='connection'?'暂时连不上 API，请检查服务地址和电脑的「偏好设置 → 网络代理」。':
        '暂时没连上模型，稍后再试。';
      await reply(msg,problem,{connection});
      state(searching?'webError':'apiError',{http:Number(e.http)||0,network,...(e.subscription?{subscription:e.subscription}:{})});return;
    }
    if(connection!==generation)return;
    const spoken=ctx.qqVoice&&!searching?voiceLine(response,ctx.qqVoiceLanguage):null;
    const original=response.out;
    if(!searching)response=casualReply(response);
    const scene=pictureSummary(response);
    turn.describe(scene);
    const delivered=await reply(msg,response,{
      spoken:response.out===original?spoken:null,
      split:ctx.multiReply,version,connection,withoutLinks:searching?response.withoutLinks:undefined,
      checkpoint:turn.checkpoint
    });
    if(!delivered||profile.fault)return;
    if(connection===generation){
      lastLinks=sources;
      if(sources.length)publishSources(sources);
    }
    await turn.finish(response,{searching,spoken:!!spoken});
    if(connection===generation)state('answered');
  }
  function priorityControl(msg){
    if((!profile.pending&&!outreachPlan.busy)||!voice||!canChat()||msg.attachments?.length||quotedMessage(msg))return;
    const text=String(msg.content??'').trim();
    if(!/^[／/]/.test(text))return;
    const action=voiceCommand(text);
    if(action==='end'||action==='status')return action;
  }
  function handle(msg){
    if(qqState&&!online)return Promise.resolve();
    const id=msg?.author?.id??msg?.senderId,target=msg?.replyTarget;
    if(!id||msg.kind!=='c2c'||msg.author?.isBot||!msg.messageId||target?.scope!=='c2c'||
       target.targetId!==id||target.msgId!==msg.messageId||(owner&&owner!==id)||
       seen.has(msg.messageId))return Promise.resolve();
    const control=priorityControl(msg);
    if(!control&&profile.pending>=8)return Promise.resolve();
    const connection=generation;
    seen.add(msg.messageId);
    if(seen.size>500)seen.delete(seen.values().next().value);
    const sendError=()=>{if(connection===generation)state('sendError');};
    // Keep the chat queue and its in-flight transcription intact. A hangup
    // also cancels older dial requests that have not reached handleCall yet.
    if(control){
      if(control==='end')cancelledThrough=serial;
      return reply(msg,callControlText(control),{connection}).catch(sendError);
    }
    const version=++serial;
    typing?.abort();
    return profile.enqueue(()=>receive(msg,id,version,connection)).catch(sendError);
  }
  async function discover(id,ctx,live){
    if(!canBrowse(profile.data)||!live())return null;
    const query=browseQuery(id,ctx.browseTopics);
    if(!query||!validateQuery(query))return null;
    // Charge the attempt before IO. A timeout or restart must not turn a
    // single decision into repeated background lookups.
    reserveLookup(profile.data,id);
    if(!save())return null;
    const result=await lookup(query,ctx.time,'share',live);
    if(!live())return null;
    const key=shareKey(result,profile.data,profile.session);
    if(!key)return null;
    const answer=await phrase(result,'你自己看到这个页面，值得现在丢给他看吗？',
      query,ctx,'','share');
    if(!live()||!answer)return null;
    return {text:answer.out,key,links:answer.links};
  }
  function activity(){
    if(voice?.busy)return 'calling';
    if(profile.pending||outreachPlan.busy||outreachPlan.outbound||voice?.settling)return 'working';
    if(reviewCall&&profile.data?.pendingCalls?.length)return 'review';
    return 'idle';
  }
  return {ready,localReady,handle,tick,disconnect,configure,editMemory,nativeSetup,editNative,localCall,localPlugin,publicTick,inviteOwnerOnce,refreshRvc,refreshVoices,activity};
}
