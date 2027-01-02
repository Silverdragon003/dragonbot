import {createInvitations} from './invitations.mjs';
import {createOutreach} from '../../core/companions/outreach.mjs';
import {createRuntime} from '../../core/companions/runtime.mjs';
import {callDialogue} from '../../core/sessions/call-dialogue.mjs';
import {createDiscoveryHost} from './discovery.mjs';
import {deliverOnce} from '../../core/events/delivery.mjs';
import {acceptsCallOption,callOptions,captionMenu,migrateCaption} from '../../providers/realtime/call-options.mjs';
import {speechPreferences} from './speech-preferences.mjs';
import {voiceCommand,hasCallLink,recordingMode,cameraMode} from '../call/live.mjs';
import {callCandidate,mentionsCall,decision,acceptsCall,cancelsInvite,invitationCopy} from '../../providers/llm/call-skill.mjs';
import {randomInt} from 'node:crypto';
import {browseTopics,browseQuery,reserveLookup,shareKey} from '../../plugins/proactive/topics.mjs';
import {traits,companion,chatLabel,officialChat} from '../../providers/profile.mjs';
import {ExaError} from '../../plugins/search/exa.mjs';
import {networkFailure} from '../../providers/subscription/network.mjs';
import {tailStart} from '../../core/memory/context.mjs';
import {createMemoryEditor} from '../../platform/storage/editor.mjs';
import {webPlan,webMode,webSummary,searchEngine,engineName,groundExa,wantsCitation,wantsDetail,casualReply,repeatSources,validateQuery,unsafeSearch,noSources,rejectedLink,voicedSearch} from '../../plugins/search/web.mjs';
import {planReply,pauseMs,typingPause,multiCommand,multiEnabled,preview} from '../../plugins/qq/replies.mjs';
import {voiceLine} from '../../plugins/qq/voice-reply.mjs';
import {createRecall} from '../../providers/embedding/recall.mjs';
import {introduction} from '../../providers/llm/persona.mjs';
import {pictures,PictureError} from '../../plugins/qq/vision.mjs';
import {daily,delay,context,outreach,browsing,canBrowse,looksSecret,sensitive,restorable} from '../../core/memory/memory.mjs';
import {createInbox,quotedMessage} from '../../plugins/qq/message.mjs';
import {memoryActions} from '../../core/memory/actions.mjs';
import {command,describe,help,showNotes} from '../../plugins/qq/commands.mjs';
function pictureSummary(response){
  const scene=response?.scene;
  return typeof scene==='string'&&!sensitive(scene)?scene.slice(0,180):'';
}
export function createDialogue(options){
  // The bridge supplies capabilities by concern. Small adapters may still
  // implement just a few hooks directly, e.g. a text-only offline channel.
  const {transport=options,models=options,storage=options,media=options,
    discovery,scheduler,now=Date.now,pause=typingPause,report,rehearsal=false}=options;
  let {owner}=transport;
  const {send,setOwner,readImages,readVoice,publishSources=()=>{}}=transport;
  const {openStorage,openReceipts,recall=createRecall(),contextPolicy}=storage;
  const {ask,count,summarize,reviewCall,judge,search,exa,readExa,composeSearch,composeInvite}=models;
  const {ttsVoices=[],voiceFactory,voiceReplies,captionModels=captionMenu(companion)}=media;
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
  const accept=createInbox();
  const pin=owner?'':String(randomInt(10000000,100000000));
  // Calls and the editor belong to the local profile. QQ is a separate
  // transport: a gateway reconnect must not invalidate an active call.
  let qqState,receipts;
  const profile=createRuntime({
    id:companion.id,owner:()=>owner,openStorage,now,recall,count,summarize,contextPolicy,
    ask,reviewCall,state,prepareRecord,rehearsal,editor:createMemoryEditor(contextPolicy,now),
    allowFollow:()=>!!owner&&qqState!=='paused',
    canEdit:()=>outreachPlan.busy||voice?.settling?'busy':['connecting','active'].includes(voice?.phase)?'calling':undefined,
    afterEdit(reset){
      lastHits=0;
      if(reset){takeQuestion();lastLinks=[];publishSources([]);}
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
  const speech=speechPreferences({profile,media,canChat,getCall:()=>voice,
    busy:()=>profile.pending||outreachPlan.busy,changed:()=>state('online')});
  // Read legacy profiles without reactivating their retired call mode.
  const callPreferences=()=>({
    callMode:'live',
    cameraMode:cameraMode(profile.data?.cameraMode)
  });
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
      defaults:speech.callVoice,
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
    conversionSettings:()=>canCall()?speech.conversion():null,
    previewVoice:()=>canCall()?speech.preview():undefined,
    recordingDefault:()=>canCall()?recordingMode(profile.data.autoRecord):'off',
    ...voiceDialogue()
  });
  const {takeQuestion,localCall,handleCall,inviteOwnerOnce,callControlText,stopCall,cancelDelivery}=createInvitations({
    profile,voice,callPreferences,composeInvite,now,
    channel:{canCall,canChat,send,reply,report,state,
      get owner(){return owner;},get serial(){return serial;},get generation(){return generation;},
      sent(seq){if(seq===1)handled++;bubbles++;}
    }
  });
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
    if(name==='online'&&profile.running&&!online)name='local';
    report(profile.fault?'memoryError':name,{qqState,calls:usage.calls,tokens:usage.tokens,handled,bubbles,searches,exaCalls,webCalls,searchEngine:engineName(profile.data),webMode:webMode(profile.data),multiReply:multiEnabled(profile.data),notes:profile.data?.notes.length??0,
      ...memory.stats(profile.session,profile.data?.digest),retrieval:recall.mode,hits:lastHits,turns:profile.data?.turns?.length??0,proactive:!!profile.data?.enabled,waiting:!!profile.data?.waiting,pushed:profile.data?.pushed??0,pushLimit:outreach.limit,
      browsePreference:profile.data?.browseEnabled!==false,browseEnabled:!!profile.data&&browsing(profile.data),browsed:profile.data?.browsed??0,browseLimit:outreach.lookups,
      ...explorer?.stats(),
      chatSource:companion.chatSource,callSource:companion.callSource,auxSource:companion.auxSource,localAsr:companion.localAsr,
      chatModel:chatLabel(companion),callAvailable:!!voice,...callPreferences(),...tuning(profile.data),autoRecord:recordingMode(profile.data?.autoRecord),
      ...speech.status(),
      result:profile.data?.lastResult??'',...extra});
  }
  // Local UI has a fixed set of options, never a text/owner-message endpoint.
  // Share the QQ command semantics without sending a reply or delaying outreach.
  function configure(name,value){
    if(!canCall()||!profile.persistent)return 'unavailable';
    // Revoking a permission must work even while selection is in flight.
    if((profile.pending||outreachPlan.busy)&&!(explorer?.owns(name)&&value===false))return 'busy';
    const next={...profile.data};
    const toggle=typeof value==='boolean';
    if(['qqVoice','qqVoiceResident','qqVoiceCaption','qqVoiceLanguage','qqTtsJa','qqTtsZh'].includes(name)){
      const result=speech.updateVoice(name,value);
      if(result==='ok')state('preferences');
      return result;
    }
    if(toggle&&explorer?.owns(name))next[name]=value;
    else if(name==='multiReply'&&toggle)next.multiReply=value;
    else if((name==='proactive'||name==='browsePreference')&&toggle){
      const actions=memoryActions(next,now());
      if(name==='proactive')actions.setOutreach(value);
      else actions.setBrowsing(value);
    }else if(name==='webMode'&&['auto','manual','off'].includes(value)){
      next.webMode=value;
    }else if(name==='searchEngine'&&['Exa','OpenAI'].includes(value)){
      if(!officialChat(companion)&&value==='OpenAI')return 'invalid';
      next.searchEngine=value.toLowerCase();
    }else if(name==='voiceChoice'&&speech.accepts(value)){
      next.voiceChoice=value;
    }else if(name==='autoRecord'&&recordingMode(value)===value){
      next.autoRecord=value;
    }else if(name==='cameraMode'&&cameraMode(value)===value){
      next.cameraMode=value;
    }else if(acceptsCallOption(name,value,ttsVoices)){
      if(name==='captionModel'&&(companion.localAsr||!translators.has(value)))return 'invalid';
      next[name]=value;
    }else if(!speech.setRvcOption(next,name,value))return 'invalid';
    const before=profile.data;
    if(!save(next))return 'storage';
    speech.follow(name);
    explorer?.changed(before);
    state('preferences');
    return 'ok';
  }
  function prepareRecord(loaded,existing){
    receipts=openReceipts?.();
    if(existing)migrateCaption(companion,loaded,captionModels);
    else loaded.independentCaptions=true;
    speech.prepareRecord(loaded,existing);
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
    speech.syncSpeaker();
    if(first){
      speech.publishNative();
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
    takeQuestion();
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
      const caption=speech.withCaption();
      state('speaking');
      let prepared;
      const {qqVoiceId,qqVoiceLanguage}=speech.qqVoices();
      try{prepared=await voiceReplies.prepare(msg.replyTarget,qqVoiceId,spoken,ctl.signal,qqVoiceLanguage);}
      finally{typing=null;}
      if(connection!==generation||!canChat())return '';
      if(prepared.issue)speech.delivery.issue=prepared.issue;
      if(prepared.send&&!ctl.signal.aborted&&version===serial&&!voice?.busy){
        // Only a definite refusal may fall back to text after a send attempt.
        // A timeout or missing receipt must never trigger a duplicate message.
        const sent=await prepared.send();
        if(connection!==generation)return '';
        if(sent===true){
          handled++;bubbles++;speech.delivery.issue='';
          // The Chinese rendering represents both bubbles, including when
          // visible subtitles are off. Checkpoint before the second send.
          if(checkpoint&&!checkpoint(parts[0],!caption))return parts[0];
          if(caption){await send(msg.replyTarget,parts[0],2);bubbles++;}
          return parts[0];
        }
        if(sent!==false)throw Error('voice delivery unknown');
        firstSeq=2;speech.delivery.issue='rejected';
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
      const phrasing=await composeSearch({question,query,style,time:ctx.time,scene,
        notes:ctx.notes,previous:ctx.previous,recent:profile.session.slice(tailStart(profile.session,2000)),
        facts:result.passages.map(p=>p.text)});
      usage.spent(phrasing,profile.runId,'aux');
      memory.observe(phrasing?.usage);
      const next=voicedSearch(result,phrasing?.paragraphs);
      if(style==='share'&&next){
        const text=phrasing.paragraphs.join('').trim();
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
    const priorQuestion=takeQuestion();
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
      speech.delivery.source=text?model:'unavailable';
      if(!text&&typeof note.asr_refer_text==='string'){
        text=note.asr_refer_text.trim();
        if(text)speech.delivery.source='qq';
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
    const speechAnswer=!images.length&&speech.command(text);
    if(speechAnswer){
      await reply(msg,speechAnswer,{version,connection});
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
      text==='/帮助'||text==='/help'?(traits().intro?help(explorer?.help):help(explorer?.help).replace(/^.*?。/,()=>introduction())):
      text==='/状态'||text==='/status'?companion.name+' 在线 · '+chatLabel(companion)+'\n本次连接已调用 '+usage.calls+' 次，共 '+usage.tokens+' tokens。\n自然连发'+(multiEnabled(profile.data)?'已开':'已关')+' · 已回复 '+handled+' 轮，共 '+bubbles+' 条。\n'+webSummary(profile.data,searches)+'本次用 Exa 搜了 '+exaCalls+' 次。\n'+describeContext()+'\n记忆检索 · '+recall.mode+'，上次选中 '+lastHits+' 条。\n'+describe(memoryActions(profile.data,now(),clear)):
      web.local??multiCommand(profile.data,text)??command(memoryActions(profile.data,now(),clear),text);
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
    if(speech.qqVoiceOn()&&speech.voiceReady()&&!voice?.busy&&!text.startsWith('/')&&!sensitive(text)&&!web.direct){
      ctx.qqVoice=true;
      ctx.qqVoiceLanguage=speech.voiceLanguage();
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
    const entry=accept(msg,owner,profile.pending>=8,priorityControl);
    if(!entry)return Promise.resolve();
    const {id,control}=entry,connection=generation;
    const sendError=()=>{if(connection===generation)state('sendError');};
    // Keep the chat queue and its in-flight transcription intact. A hangup
    // also cancels older dial requests that have not reached handleCall yet.
    if(control){
      return reply(msg,callControlText(control,true),{connection}).catch(sendError);
    }
    const version=++serial;
    typing?.abort();
    return profile.enqueueMessage(()=>receive(msg,id,version,connection)).catch(sendError);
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
  return {ready,localReady,handle,tick,disconnect,configure,editMemory,localCall,localPlugin,publicTick,inviteOwnerOnce,activity,
    nativeSetup:speech.nativeSetup,editNative:speech.editNative,refreshRvc:speech.refreshRvc,refreshVoices:speech.refreshVoices};
}
