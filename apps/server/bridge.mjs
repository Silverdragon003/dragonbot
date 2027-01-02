import {searchWeb} from '../../plugins/search/service.mjs';
import {commandLimit,createCommandReader,validStartup,workerVersion} from '../../sdk/worker.mjs';
import {traits,installCompanion,companion,contextPolicy,profileDir} from '../../providers/profile.mjs';
import {configureProvider,forCall,request} from '../../providers/llm/provider.mjs';
import {frameReader} from '../../providers/vision/frame.mjs';
import {checkSubscription,closeSubscriptions} from '../../providers/subscription/codex.mjs';
import {loadAvatar} from '../call/avatar.mjs';
import {judgeReaction} from '../../providers/realtime/aux-reaction.mjs';
import {openReceipts} from '../../platform/storage/receipts.mjs';
import {createScheduler} from '../../core/scheduler/scheduler.mjs';
import QRCode from 'qrcode-terminal/vendor/QRCode/index.js';
import levels from 'qrcode-terminal/vendor/QRCode/QRErrorCorrectLevel.js';
import { createInterface } from 'node:readline';
import { createCalls } from '../call/live.mjs';
import {openPhoneSettings,phoneControl} from '../call/phone-tunnel.mjs';
import {probeFixed} from '../call/live-tunnel.mjs';
import {openAvatarStudio} from '../call/avatar-studio.mjs';
import { readLocalVoices } from '../../providers/realtime/voice-settings.mjs';
import {nativeStudio} from '../../providers/realtime/native-studio.mjs';
import {installReferenceLibrary,configuredReferences,voicePaths,breezeHome,breezeInt4Home} from '../../providers/tts/voice-paths.mjs';
import {openReferenceLibrary,breezeTranscripts} from '../../providers/tts/voice-import.mjs';
import {rvcCatalog,rvcMenu} from '../../providers/conversion/rvc-settings.mjs';
import {canConvert} from '../../providers/conversion/live-vc-worker.mjs';
import {asrAvailable,qwenAsr} from '../../providers/asr/local-asr.mjs';
import {hasModel,modelAvailability} from '../../providers/tts/live-speech.mjs';
import {sharedSpeech} from '../../providers/tts/speech-ipc.mjs';
import {changedRoutes,modelFor} from '../../providers/tts/tts-models.mjs';
import {styleMenu} from '../../providers/tts/voice-styles.mjs';
import {callRanges,captionMenu} from '../../providers/realtime/call-options.mjs';
import { createDialogue } from './dialogue.mjs';
import {createAuditions} from './audition.mjs';
import { createExa } from '../../plugins/search/exa.mjs';
import { answer,readExa,composeSearch,composeInvite,countInput,summarize,reviewCall,chatInstructions } from '../../providers/llm/model.mjs';
import {createQQ} from '../../plugins/qq/plugin.mjs';
import {createQQBinding} from '../../plugins/qq/binding.mjs';
import {createVoiceReplies} from '../../plugins/qq/voice-reply.mjs';
import { createRecall } from '../../providers/embedding/recall.mjs';
import { companionScope,openVault } from '../../platform/storage/vault.mjs';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {dataRoot,localRoot,managedRoot} from '../../platform/paths.mjs';

// A private parent pipe, never a console or an HTTP event stream. Managed
// workers speak v1. WPF keeps its original wire format.
const acceptCommand=createCommandReader();
const emit=(type,extra={})=>process.stdout.write(JSON.stringify({type,...extra,...(managedRoot?{v:workerVersion}:{})})+'\n');
let key=managedRoot?undefined:process.env.OPENAI_API_KEY;
let offlineOnly=false,activity,inflight=0,openingOwner;
delete process.env.OPENAI_API_KEY;
const recall=createRecall();
let registerBili,scheduler;
let qq,configure,editMemory,localCall,localBili,disconnect,refreshRvc,active=false,memoryKey,testOnce=false,liveOnce=false;
const sharedRoot=dataRoot();
let folder=sharedRoot,subscriptionCatalog,speech,qqDisabled=false;
let studio,native,phone,voiceLibrary,importVoice,reloadVoices,voiceChanges,voiceReplies,auditions,closing=false;
const input=createInterface({input:process.stdin,terminal:false});
const fatal=()=>{emit('failed');setTimeout(()=>process.exit(1),200);};
process.stdout.on('error',()=>process.exit(0));
process.on('uncaughtException',fatal);
process.on('unhandledRejection',fatal);
function matrixOf(link){
  const qr=new QRCode(-1,levels.M);qr.addData(link);qr.make();
  return qr.modules.map(row=>row.map(v=>v?'1':'0').join(''));
}
const binding=createQQBinding({emit,matrixOf,onLogin:startProfile});
function startProfile(login,rehearsal=false){
  let scope,calls;
  if(login&&!offlineOnly&&!qqDisabled)qq=createQQ({login,emit});
  const exa=createExa();
  const discovery=registerBili&&(context=>registerBili({
    exa,publicBio:traits().publicBio,privateInstructions:chatInstructions,context,
    request:(payload,options)=>request(key,payload,options),
    open:()=>openVault(folder,memoryKey,'bili-account:'+scope.app,scope.owner),
    notify:({qrURL,...visible})=>emit('biliState',{...visible,...(qrURL?{matrix:matrixOf(qrURL)}:{})})
  }));
  const menu=voiceLibrary.menu(configuredReferences());
  let priorVoices=menu.voices;
  // Keep old playback preferences only for the first load of existing vaults.
  const voiceOption=({id,language,breezeStreaming})=>({id,language,
    breezeStreaming:voicePaths.breezeStreaming&&breezeStreaming!==false});
  const ttsOptions=menu.voices.map(voiceOption);
  reloadVoices=(changed=false,editedId)=>{
    const next=voiceLibrary.menu(configuredReferences());
    const before=ttsOptions.find(v=>v.id===editedId);
    const after=next.voices.find(v=>v.id===editedId);
    // A restriction removes this ID from just one language picker. Edits
    // that only rename or broaden support must leave existing choices alone.
    const dropped=next.voiceRevision&&before&&(!after||(after.language&&after.language!==before.language))
      ?before.id:undefined;
    ttsOptions.splice(0,ttsOptions.length,...next.voices.map(voiceOption));
    emit('voiceMenu',{...styleMenu(next,modelFor,voicePaths.breezeEmotion),changed,removed:dropped});
    if(next.voiceRevision){
      const routes=changedRoutes(priorVoices,next.voices);
      priorVoices=next.voices;
      dialogue.refreshVoices(dropped,routes);
    }
  };
  importVoice=req=>{
    const shared=configuredReferences();
    const outcome=req.kind==='voiceEdit'?voiceLibrary.edit(req,shared):
      voiceLibrary.ingest(req,shared);
    if(outcome.result==='ok'||outcome.result==='conflict'){
      reloadVoices(outcome.result==='ok',outcome.id);
    }
    return outcome;
  };
  const rvc=rvcCatalog();
  // Private one-time panel message. Never add the file catalog to call
  // context, status.json, model instructions or the phone API.
  const captionModels=captionMenu(companion,{catalog:subscriptionCatalog,hasApi:!!key});
  emit('callMenu',{ranges:callRanges,...styleMenu(menu,modelFor,voicePaths.breezeEmotion),captionModels:captionModels.map(({id,name,hint})=>({id,name,hint})),rvc:rvcMenu(rvc),
    engines:{models:modelAvailability(),ja:hasModel('ja'),zh:hasModel('zh'),
      asr:asrAvailable(),qwenAsr:asrAvailable(undefined,qwenAsr)}});
  voiceReplies=createVoiceReplies({upload:qq?.upload,
    speech:speech?options=>speech({...options,call:false}):undefined,
    onPhase:phase=>emit('qqSpeech',{phase})});
  auditions=createAuditions({localRoot,speaker:voiceReplies,calling:()=>!!calls?.busy,
    nativeSetup:companion.callSource==='api'&&!companion.localAsr?()=>dialogue.nativeSetup():undefined});
  const dialogue=createDialogue({
    rehearsal,discovery,scheduler,report:emit,
    transport:{
      owner:login?.userOpenid,setOwner:qq?.setOwner,send:qq?.send,
      readImages:qq?.readImages,readVoice:qq?.readVoice,publishSources:items=>emit("sources",{items})
    },
    storage:{
      recall,contextPolicy:contextPolicy(companion,subscriptionCatalog),
      openReceipts:()=>openReceipts(folder,memoryKey,scope.app,scope.owner),
      openStorage:id=>{
        // With PIN pairing this runs only after the owner has been verified.
        scope=companionScope(folder,memoryKey,companion.id,login?.appId,id);
        phone=phoneControl({settings:openPhoneSettings(folder,memoryKey,scope.app),probe:probeFixed,
          busy:()=>!!calls?.busy,notify:data=>emit('phoneTunnel',data)});
        void phone.handle({action:'read'});
        return openVault(folder,memoryKey,scope.app,scope.owner);
      }
    },
    models:{
      ask:(hist,txt,context)=>answer(key,hist,txt,context),
      count:(hist,txt,context)=>countInput(key,hist,txt,context),
      summarize:(prior,turns)=>summarize(key,prior,turns),
      reviewCall:offlineOnly?undefined:forCall(input=>reviewCall(key,input)),
      judge:forCall((choices,text,options)=>judgeReaction(key,choices,text,options)),
      search:(query,time,style)=>searchWeb(key,query,time,style),
      exa,readExa:(query,time,style,pages)=>readExa(key,query,time,style,pages),
      composeSearch:input=>composeSearch(key,input),
      composeInvite:input=>composeInvite(key,input)
    },
    media:{
      voiceReplies,rvc,canConvert,captionModels,ttsVoices:ttsOptions,voiceChanges,
      onNativeMenu:menu=>emit('nativeMenu',auditions.menu(menu)),
      localVoices:readLocalVoices(folder),
      voiceFactory:offlineOnly||!key&&companion.callSource==='api'?undefined:hooks=>calls=createCalls({
        ...hooks,key:companion.callSource==='api'&&!companion.localAsr?key:undefined,subscription:companion.callSource==='subscription',
        localAsr:companion.localAsr,localService:companion.callSource,
        describe:frameReader(forCall((payload,options)=>request(key,payload,options))),
        delegate:forCall(hooks.delegate),translate:companion.localAsr?undefined:forCall(hooks.translate),
        phoneRoute:()=>phone.route(),prewarm:true,speech,residentSpeech:voiceReplies,
        companionName:companion.name,avatar:()=>loadAvatar(undefined,companion.avatar),
        ...(!traits().artwork?{artwork:()=>null}:{}),
        onStatus:(phase,url,local,expiresAt)=>{
        if(phase==='opening'){auditions?.cancel();native?.cancel();}
        const caller=phase==='opening'&&openingOwner?{callRun:openingOwner}:{};
        // Only the panel's private pipe receives the loopback capability.
        if(local?.desktop)emit('liveStatus',{phase,...caller,desktop:true,video:local.video,...(local.wake?{wake:true}:{}),...(local.pet?{pet:true}:{}),
          ...(local.portUnavailable?{portUnavailable:true}:{}),...(url?{localUrl:url,expiresAt}:{})});
        else emit('liveStatus',{phase,...caller,...(local?.fixed?{fixed:true,phoneIssue:local.phoneIssue}:{}),
          ...(url?{matrix:matrixOf(url),expiresAt,...(managedRoot?{phoneUrl:url}:{})}:{})});
      }})
    }
  });
  native=companion.callSource!=='api'||companion.localAsr?undefined:nativeStudio({key,dialogue,calling:()=>!!calls?.busy,
    progress:(request,stage)=>emit('nativeProgress',{request,stage})});
  configure=dialogue.configure;
  editMemory=dialogue.editMemory;
  refreshRvc=dialogue.refreshRvc;
  localCall=dialogue.localCall;
  localBili=dialogue.localPlugin;
  disconnect=dialogue.disconnect;
  activity=dialogue.activity;
  function connected(){
    dialogue.ready();
    if(liveOnce){
      liveOnce=false;
      void dialogue.inviteOwnerOnce().catch(()=>emit('liveDelivery',{delivery:'unconfirmed'}));
    }
    if(testOnce){
      testOnce=false;
      void dialogue.tick({test:true});
    }
  }
  if(qq)qq.start({ready:connected,handle:dialogue.handle,localReady:dialogue.localReady});
  else dialogue.localReady(login?'paused':'unbound');
  if(managedRoot)emit('workerReady',{offline:offlineOnly});
}
input.on('line',async line=>{
  if(closing)return;
  inflight++;
  try{await processLine(line);}
  catch{fatal();}
  finally{inflight--;}
});
async function processLine(line){
  if(active){
    // The panel escapes Unicode on stdin. Allow one full exchange only on the
    // private memory channel; other controls keep their original bounds.
    if(line.length>commandLimit)return;
    let item;
    try{item=JSON.parse(line);}catch{return;}
    const respond=result=>{
      if(managedRoot&&Number.isSafeInteger(item?.request)&&item.request>0)emit('controlResult',{request:item.request,result});
    };
    if(managedRoot){
      if(!acceptCommand(item))return respond('protocol');
      if(['activity','retire'].includes(item.type)){
        const reason=inflight>1?'working':activity?.()??'idle';
        if(item.type==='retire'&&reason==='idle'){
          // Stop taking new work in the same tick as the final idle check.
          closing=true;
          respond('idle');
          return finish();
        }
        return respond(reason);
      }
      const playback=item.type==='audition'&&(item.cancel===true||['reference','native'].includes(item.mode));
      if(offlineOnly&&!playback&&!['memory','preference','refreshVoices','refreshRvc','import','export'].includes(item.type))
        return respond('unavailable');
      if(offlineOnly&&item.type==='memory'&&item.kind)return respond('unavailable');
    }
    if(binding.command(item))return;
    if(item?.type==='qqConnection'&&typeof item.enabled==='boolean'){
      return respond(qq?.setEnabled(item.enabled)?'ok':'unavailable');
    }
    if(item?.type==='memory'){
      if(!Number.isSafeInteger(item.request)||item.request<1)return;
      let response;
      try{response=editMemory?.(item)??{result:'offline'};}catch{response={result:'error'};}
      emit('memoryResult',{request:item.request,...response});
      return;
    }
    if(item?.type==='nativeVoice'){
      if(item.action==='cancel'){native?.cancel();return;}
      if(!Number.isSafeInteger(item.request)||item.request<1)return;
      let response;
      try{
        response=line.length>30000?{result:'invalid'}:await native?.handle(item)??{result:'offline'};
      }catch{response={result:'failed'};}
      if(!closing)emit('nativeResult',{request:item.request,...response});
      return;
    }
    const voiceImport=item?.type==='import'&&['voice','voiceEdit'].includes(item.kind);
    if(line.length>(voiceImport?32768:8192))return respond('invalid');
    if(item?.type==='refreshVoices'){reloadVoices?.(false,item.removed);return;}
    if(item?.type==='import'||item?.type==='export'){
      if(!Number.isSafeInteger(item.request)||item.request<1||!['preview','apply'].includes(item.action))return;
      let response;
      try{
        if(item.kind==='memory')response=editMemory?.(item);
        if(item.type==='import'&&['voice','voiceEdit'].includes(item.kind))response=importVoice?.(item);
      }catch{response={result:'file'};}
      emit('importResult',{request:item.request,...(response??{result:'offline'})});
      return;
    }
    if(item?.type==='phoneTunnel'){
      if(phone)await phone.handle(item);
      else emit('phoneTunnel',{result:'offline'});
      respond(phone?'ok':'unavailable');
      return;
    }
    if(line.length>160)return respond('invalid');
    if(item?.type==='audition'){
      if(item.cancel===true){auditions?.cancel(item.target);return;}
      if(!Number.isSafeInteger(item.request)||item.request<1||typeof item.voiceId!=='string'||
         !/^[a-z][a-z0-9_-]{0,30}$/.test(item.voiceId)||
         (!managedRoot&&(item.mode!==undefined||!['ja','zh'].includes(item.language))))return;
      native?.cancel();
      const result=await auditions?.play(item);
      emit('auditionResult',{request:item.request,...(result??{result:'failed'})});
      return;
    }
    if(item?.type==='avatarStudio'){
      try{
        if(!studio||studio.closed)studio=await openAvatarStudio(undefined,{selection:companion.avatar});
        emit('avatarStudio',{localUrl:studio.url});
      }catch{emit('avatarStudio');}
      respond(studio&&!studio.closed?'ok':'unavailable');
      return;
    }
    if(item?.type==='refreshRvc'&&refreshRvc){
      auditions?.cancelConversion();
      native?.refresh();
      const catalog=rvcCatalog();
      emit('rvcMenu',{rvc:rvcMenu(catalog),...refreshRvc(catalog)});
      return;
    }
    if(item?.type==='bili'&&['login','cancel','logout','resume'].includes(item.action)){
      if(!localBili)return respond('unavailable');
      void localBili(item.action)?.catch(()=>emit('biliState',{phase:'error'}));
      respond('ok');return;
    }
    if(item?.type==='call'&&['new','end','desktop-voice','desktop-video','desktop-wake','desktop-pet'].includes(item.action)){
      // invite() reports 'opening' synchronously before its first await.
      // A later QQ invite can never inherit a remote client's grant.
      let launch;
      try{
        if(managedRoot&&typeof item.owner==='string'&&/^[a-f0-9-]{36}$/.test(item.owner))openingOwner=item.owner;
        launch=localCall?.(item.action,openingOwner);
      }finally{openingOwner=undefined;}
      const accepted=await launch;
      respond(accepted||item.action==='end'&&accepted!==false?'ok':'unavailable');
      if(!accepted&&item.action==='new')emit('inviteDeclined');
      if(!accepted&&item.action.startsWith('desktop-'))emit('desktopDeclined',
        item.action==='desktop-wake'?{wake:true}:item.action==='desktop-pet'?{pet:true}:{});
      return;
    }
    if(item?.type!=='preference')return respond('invalid');
    if(['callSound','voiceChoice','rvcModel','rvcIndex','rvcIndexRate','rvcPitch'].includes(item.name)){
      auditions?.cancelConversion();
      native?.cancel();
    }
    const reason=configure?.(item.name,item.value)??'unavailable';
    respond(reason);
    if(reason!=='ok')emit('preferenceError',{reason});
    return;
  }
  active=true;
  if(managedRoot&&line.length>commandLimit)return emit('invalidProfile');
  const config=JSON.parse(line);
  if(managedRoot&&!validStartup(config))return emit('invalidProfile');
  const {login}=config;
  if(managedRoot)offlineOnly=config.offlineOnly===true;
  qqDisabled=config.plugins?.qq===false;
  if(qqDisabled&&(config.scan||config.scanOnly))return emit('badScan');
  // A disposable QR helper never opens a vault or starts a QQ gateway.
  if(managedRoot&&config.scanOnly===true){
    return binding.start({scanOnly:true});
  }

  try{
    installCompanion(config.profile);
    folder=profileDir(folder,companion.id);
    const transcripts=new Map([...breezeTranscripts(breezeInt4Home()),...breezeTranscripts(breezeHome())]);
    voiceLibrary=openReferenceLibrary(sharedRoot,transcripts,voicePaths);
    voiceChanges=config.voiceChanges;
    installReferenceLibrary(voiceLibrary);
    if(config.speechSession)speech=sharedSpeech(config.speechSession,()=>emit('speechHost'));
    if(config.openaiKey!==undefined)key=config.openaiKey;
    const sources=[companion.chatSource,companion.callSource,companion.auxSource];
    if(!sources.includes('api'))key=undefined;
    if(typeof key!=='string'&&key!=null||key&&!/^[\x21-\x7e]{1,4096}$/.test(key))throw Error('credential');
    if(!offlineOnly&&sources.includes('deepseek')&&!config.deepseekKey)return emit('noKey');
    if(!offlineOnly&&companion.chatSource!=='subscription')configureProvider(config.customKey,undefined,config.deepseekKey);
  }catch{return emit('invalidProfile');}
  memoryKey=Buffer.from(config.memoryKey,'base64');
  if(memoryKey.length!==32)return emit('memoryError');
  liveOnce=config.liveOnce===true&&!!login?.userOpenid;
  testOnce=!liveOnce&&config.testOnce===true && !!login?.userOpenid;
  if(!offlineOnly&&!key&&companion.chatSource==='api'&&companion.callSource==='api')return emit('noKey');
  mkdirSync(folder,{recursive:true});
  // Resolve the active Codex default once per worker, alongside local warmup.
  // A missing CLI must not prevent a separate API call connection starting.
  const liveSubscription=!companion.localAsr&&[companion.callSource,companion.auxSource].includes('subscription');
  await Promise.all([!offlineOnly&&recall.warm(),!offlineOnly&&(companion.chatSource==='subscription'||liveSubscription)?
    checkSubscription({chatOnly:true}).then(catalog=>{
      subscriptionCatalog=catalog;
      if(companion.chatSource==='subscription')configureProvider(config.customKey,catalog,config.deepseekKey);
    }):undefined]);
  if(closing)return;
  if(!offlineOnly){
    scheduler=createScheduler();
    if(config.plugins?.bilibili!==false){
      try{({registerBili}=await import('../../plugins/bilibili/plugin.mjs'));}
      catch{emit('biliState',{phase:'unavailable',signed:false});}
    }
  }
  if(closing)return;
  const rehearsal=!!managedRoot&&offlineOnly&&config.rehearsal===true;
  if(config.scan===true){
    await binding.start({confirmBinding:config.confirmBinding});
  }else if(!login)startProfile(null,rehearsal);
  else if(login.appId&&(offlineOnly||login.appSecret)&&login.userOpenid)startProfile(login,rehearsal);
  else emit('badVault');
}
input.on('close',()=>{if(!closing){closing=true;finish();}});
function finish(){
  phone?.cancel();
  auditions?.cancel();
  native?.close();
  studio?.close();
  binding.close();qq?.close();disconnect?.();
  // Give the live sideband a brief chance to flush session.close.
  if([companion.chatSource,companion.callSource,companion.auxSource].includes('subscription')){
    setTimeout(()=>void closeSubscriptions().finally(()=>process.exit(0)),350);
  }else setTimeout(()=>process.exit(0),350).unref();
}
