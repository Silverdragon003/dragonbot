import {randomBytes,randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {defaults} from '../calls/call-options.mjs';
import {fault,launchBridge,launchSpeech} from './worker.mjs';

// Allowlist scalar counters and preferences. Never turn worker stdout into
// a general event feed (it also carries credentials, invite links and a PIN).
const names=new Set([...Object.keys(defaults),...'qqState calls tokens handled bubbles searches exaCalls webCalls searchEngine webMode multiReply notes retrieval hits turns proactive waiting pushed pushLimit browsePreference browseEnabled browsed browseLimit biliEnabled biliSharing biliReplies biliComments biliCount chatSource callSource auxSource localAsr chatModel callAvailable callMode cameraMode autoRecord rvcModel rvcIndex rvcIndexRate rvcPitch rvcReady qqTtsJa qqTtsZh qqVoiceLanguage qqVoiceId qqVoiceResident qqVoice qqVoiceCaption qqVoiceReady qqVoiceIssue qqVoiceSource qqVoicePhase voiceChoice contextTurns contextChars contextWindow contextTrigger summaryTurns compressions estimatedHistory lastInput lastCached lastWritten lastTurns allInput allCached allWritten lastMode temporary summaryFailed'.split(' ')]);
const fatal=new Set(['noKey','badVault','memoryError','invalidProfile']);
const scalar=x=>['number','boolean'].includes(typeof x)||typeof x==='string'&&x.length<=240;
const fields=(packet,list)=>Object.fromEntries([...list].filter(k=>scalar(packet[k])).map(k=>[k,packet[k]]));
const permitted=new Set(['memory','preference','call','qqConnection','bili','phoneTunnel','nativeVoice','audition','avatarStudio','import','export']);
function needKey(config){
  const p=config.profile;
  const sources=[p.chatSource??'api',p.callSource??'api',p.auxSource??p.chatSource??'api'];
  return sources.includes('deepseek')&&!config.deepseekKey||
    sources.includes('api')&&!config.openaiKey;
}
export function createSupervisor({profiles,root,localRoot,env,offline=false,plugins,
  bridge=launchBridge,speech=launchSpeech,onChange=()=>{},voiceSync,backoff=[500,1500,5000,15000],stableMs=90000}){
  const options={root,localRoot,env};
  const slots=new Map();
  const session=randomBytes(32).toString('hex');
  let shutting=false,audio,voiceRevision;
  function member(id){
    if(!slots.has(id)){
      profiles.get(id);
      slots.set(id,{id,desired:false,phase:'stopped',attempts:0,stats:{},menus:{},call:{phase:'idle'}});
    }
    return slots.get(id);
  }
  function status(id){
    const slot=member(id);
    return {id,running:!!slot.worker,phase:slot.phase,run:slot.run,offline:!!slot.offline,
      attempts:slot.attempts,issue:slot.issue,stats:{...slot.stats},call:{...slot.call},
      ...(slot.bili?{bili:{...slot.bili}}:{})};
  }
  function notify(slot){
    onChange({type:'state',id:slot.id,phase:slot.phase,run:slot.run});
  }
  function ensureSpeech(){
    if(shutting||audio||offline)return;
    const service=audio=speech(options,session);
    service.exit.then(()=>{if(service===audio)audio=undefined;});
  }
  function observe(s,packet){
    const type=packet.type;
    if(type==='speechHost'){
      if(!s.offline)ensureSpeech();
      return;
    }
    if(type==='voiceMenu'||type==='callMenu'){
      const {v,type:ignored,...menu}=packet;
      s.menus.voice={...s.menus.voice,...menu};
      if(voiceSync?.changed(s.id,packet).failed.length)s.issue='voiceSync';
      if(packet.changed&&packet.voiceRevision!==voiceRevision){
        voiceRevision=packet.voiceRevision;
        for(const other of slots.values()){
          if(s===other||!other.worker)continue;
          try{other.worker.notify({type:'refreshVoices',removed:packet.removed});}catch{}
        }
      }
    }else if(type==='nativeMenu'){
      s.menus.native={choices:packet.choices,tuning:packet.tuning};
    }else if(type==='phoneTunnel'){
      s.menus.phone=fields(packet,['result','mode','hostname','port','external','hasToken']);
    }else if(type==='biliState'){
      s.bili=fields(packet,['phase','signed','replyCount','commentCount','paused']);
      s.menus.bili={...s.bili,name:packet.name,matrix:packet.matrix};
    }else if(type==='liveStatus'){
      s.call=fields(packet,['phase','desktop','wake','pet','video','expiresAt','portUnavailable','phoneIssue']);
      const active=['opening','ready','connecting','active'].includes(packet.phase);
      const previous=s.menus.connection;
      const callRun=packet.phase==='opening'?(packet.callRun??randomUUID()):active?previous?.callRun:undefined;
      s.menus.connection={...s.call,callRun,...(packet.phase==='ready'?{
        matrix:packet.matrix,localUrl:packet.localUrl,phoneUrl:packet.phoneUrl
      }:{})};
    }else if(type==='avatarStudio'){
      s.menus.studio=packet.localUrl;
    }else if(type==='workerReady'){
      s.phase='running';
    }else if(fatal.has(type)){
      s.phase='error';s.issue=type;
    }else if(packet.qqState&&Number.isFinite(packet.calls)){
      s.stats=fields(packet,names);
      if(voiceSync?.applied(s.id,packet).failed.length)s.issue='voiceSync';
    }else return;
    notify(s);
  }
  function restartLater(s){
    if(!s.desired||shutting||s.timer)return;
    if(s.attempts>=backoff.length){
      s.phase='paused';s.desired=false;notify(s);
      return;
    }
    s.phase='retry';
    s.timer=setTimeout(()=>{s.timer=null;void start(s.id,false).catch(()=>{});},backoff[s.attempts++]);
    notify(s);
  }
  function start(id,manual=true){
    if(shutting)throw fault('closed');
    const s=member(id);
    if(s.retiring)throw fault('busy');
    if(s.starting)return s.starting;
    if(s.worker)return Promise.resolve(status(id));
    if(manual){clearTimeout(s.timer);s.timer=null;s.attempts=0;}
    if(!profiles.get(id).enabled)throw fault('disabled');
    s.desired=true;s.phase='starting';s.issue=undefined;
    s.run=randomUUID();
    const run=s.run;
    let worker;
    try{
      let config=profiles.worker(id,{offline});
      const missing=!offline&&needKey(config);
      if(missing)config=profiles.worker(id,{offline:true});
      if(missing)s.issue='noKey';
      s.offline=!!missing||offline;
      worker=s.worker=bridge(options,{...config,offlineOnly:s.offline,
        ...(!s.offline?{speechSession:session,plugins}:{}),confirmBinding:true},
        packet=>{if(s.run===run&&s.worker===worker)observe(s,packet);});
    }catch(e){
      s.phase='error';s.issue=e.code||'invalidProfile';s.desired=false;
      notify(s);throw e;
    }
    notify(s);
    worker.exit.then(()=>{
      if(s.run!==run)return;
      clearTimeout(s.stable);
      s.worker=s.starting=undefined;
      s.menus={};s.stats={};s.bili=undefined;s.call={phase:'idle'};
      if(!s.desired||shutting){s.phase=s.issue&&fatal.has(s.issue)?'error':'stopped';notify(s);return;}
      s.issue='workerExit';restartLater(s);
    });
    const ready=worker.ready.then(()=>{
      if(s.worker!==worker)throw fault('workerExit');
      if(s.phase==='starting')s.phase='running';
      s.stable=setTimeout(()=>{if(s.worker===worker)s.attempts=0;},stableMs);
      s.stable.unref();
      notify(s);
      return status(id);
    },error=>{
      if(s.run===run){
        s.issue=error.code??'workerExit';
        if(fatal.has(s.issue)){
          s.desired=false;s.phase='error';clearTimeout(s.timer);s.timer=null;notify(s);
        }
      }
      throw error;
    }).finally(()=>{if(s.starting===ready)s.starting=undefined;});
    return s.starting=ready;
  }
  async function activity(id){
    const s=member(id);
    if(s.starting||s.retiring)return 'working';
    return s.worker?(await s.worker.request({type:'activity'})).result:'idle';
  }
  async function stop(id,{force=false,wait=0}={}){
    const s=member(id);
    if(s.retiring)return s.retiring;
    const retire=async()=>{
      const worker=s.worker,until=Date.now()+wait;
      if(worker&&!force){
        await s.starting;
        while(worker===s.worker){
          const {result}=await worker.request({type:'retire'});
          if(result==='idle')break;
          if(Date.now()>=until)throw fault(result==='calling'?'calling':'busy');
          await delay(150);
        }
      }
      s.desired=false;clearTimeout(s.timer);s.timer=null;
      if(worker)await worker.end();
      s.phase='stopped';s.issue=undefined;
      notify(s);
      return status(id);
    };
    const done=retire().finally(()=>{if(s.retiring===done)s.retiring=null;});
    return s.retiring=done;
  }
  async function command(id,message,{timeout}={}){
    const s=member(id);
    if(shutting||!s.worker||s.retiring)throw fault('offline');
    if(!permitted.has(message?.type))throw fault('invalid');
    if(s.offline&&!['memory','preference','import','export'].includes(message.type))throw fault('unavailable');
    const worker=s.worker;
    const {request,v,type,...body}=await worker.request(message,timeout);
    if(worker!==s.worker)throw fault('stale');
    return body;
  }
  async function startAll(){
    return Promise.all(profiles.list().filter(p=>p.enabled).map(async({id})=>{
      try{return await start(id);}catch{return status(id);}
    }));
  }
  async function close({force=false,wait=0}={}){
    if(!force){
      for(const id of slots.keys()){
        const reason=await activity(id);
        if(reason!=='idle'&&!wait)throw fault(reason==='calling'?'calling':'busy');
      }
    }
    shutting=true;
    try{
      await Promise.all([...slots.keys()].map(id=>stop(id,{force,wait})));
      if(audio)await audio.end();
    }catch(error){shutting=false;throw error;}
  }
  return {startAll,start,stop,command,status,activity,close,menus:id=>structuredClone(member(id).menus),
    list:()=>profiles.list().map(p=>status(p.id))};
}
