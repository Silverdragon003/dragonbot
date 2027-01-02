import {defaultGreeting} from '../../providers/presets.mjs';
import {avatarLibrary} from '../call/avatar.mjs';
import {createOperations} from './operations.mjs';
import {requireHttp,profileId} from './auth.mjs';
import {fault} from './worker.mjs';
import {platformReport} from '../../platform/runtime/report.mjs';
import {modelConnection} from './catalog.mjs';
import {createProxyEditor} from './proxy.mjs';
import {primary} from '../../providers/profile.mjs';

const names=new Set(['start','stop','reload','models','qq.scan','qq.select','qq.confirm','qq.cancel','qq.pause','qq.resume',
  'preference','memory','call','voiceImport','voiceEdit','audition','phoneTunnel','nativeVoice','avatarStudio','bili']);
const readKeys='id name greeting enabled preset avatar revision qqBound qqPaused'.split(' ');
const privateFields=new Set(['endpoint','useEnv','useDeepLocal','hasOpenAI','hasDeepSeek','hasCustom','customProtocol']);
const identityFields=new Set(['name','greeting','avatar','personality','voiceStyle']);
const remoteAllowed=(profile,name)=>identityFields.has(name)||
  ['window','model','apiVoiceModel','apiAuxModel','apiChatEffort','apiCallEffort','apiVoiceEffort'].includes(name)||
  /^(?:subscription|deepseek)(?:ChatModel|CallModel|VoiceModel|AuxModel|Window|ChatEffort|CallEffort|VoiceEffort|AuxEffort)$/.test(name);
const statusCodes={forbidden:403,missing:404,invalid:400,disabled:409,offline:409,conflict:409,
  duplicateBot:409,busy:409,calling:409,locked:423,timeout:504,unavailable:503,primary:409,nameConflict:409,storage:500};
const select=(obj,fields)=>Object.fromEntries(fields.filter(k=>Object.hasOwn(obj,k)).map(k=>[k,obj[k]]));
const object=v=>!!v&&typeof v==='object'&&!Array.isArray(v);
const isCalling=state=>['opening','ready','connecting','active'].includes(state.call.phase);
const permitted=(session,id,grant='read')=>!session.remote||!!session.grants?.[id]?.includes(grant);
const access=(session,id,grant)=>requireHttp(profileId(id)&&permitted(session,id,grant),'forbidden',403);
const local=session=>requireHttp(!session.remote,'forbidden',403);
const data=(data,status=200,etag)=>({data,status,etag});
const tagConflict=profile=>data({error:'conflict',revision:profile.revision},412,profile.revision);
function granted(session,id,action){
  if(!session.remote)return;
  const grant={memory:'memory',preference:'edit',call:'call'}[action];
  requireHttp(grant,'forbidden',403);
  access(session,id,grant);
}
function visibleProfile(session,profile){
  if(!session.remote)return profile;
  if(!permitted(session,profile.id,'edit'))return select(profile,readKeys);
  return Object.fromEntries(Object.entries(profile).filter(([k])=>!privateFields.has(k)&&!k.startsWith('custom')));
}

// A save persists immediately. A live conversation keeps its own snapshot.
// Avoid an implicit restart of a manually stopped companion. Recheck both the
// active call and worker's retire gate in case work arrived between requests.
export function createManagement(host,{settings,connections,devices,operations=createOperations(),retryMs=1000,proxyProbe}){
  const {profiles,service,events}=host;
  const proxy=createProxyEditor(host,proxyProbe);
  const capabilities=platformReport({env:host.env,kind:host.kind});
  const pending=new Map(),applying=new Set(),timers=new Map(),actions=new Map();
  const removing=new Set();
  let closed=false;
  const changed=id=>events.emit({id,type:'profile'});
  const connecting=id=>connections.busy?.(id,{includeLookups:false});
  function summary(session,p){
    const {id}=p;
    const state=service.status(id);
    const result={...select(p,readKeys),greeting:defaultGreeting(p),state:{...state,apply:pending.get(id)?.phase??''}};
    if(!session.remote){
      Object.assign(result,select(p,['hasOpenAI','hasDeepSeek','hasCustom','chatSource','callSource','auxSource','localAsr']));
      result.connection=connections.status(id).phase;
    }else{
      const {phase,running,offline,call,issue,stats}=state;
      result.state={phase,running,offline,issue,call:select(call,['phase','desktop','video']),stats:select(stats,
        ['qqState','calls','tokens','notes','turns','handled','lastInput','lastCached','lastWritten','lastTurns','allInput','allCached','allWritten','contextWindow','callAvailable'])};
    }
    return result;
  }
  function enqueue(id,start=false){
    const entry={start:start||pending.get(id)?.start||service.status(id).running,phase:'pending'};
    pending.set(id,entry);
    changed(id);
    if(!applying.has(id))return apply(id);
  }
  async function apply(id){
    if(closed||host.draining()||applying.has(id)||!pending.has(id))return;
    clearTimeout(timers.get(id));timers.delete(id);
    applying.add(id);
    const entry=pending.get(id);
    try{
      if(isCalling(service.status(id))||actions.has(id)||connecting(id)||
          await service.activity(id)!=='idle')throw fault('busy');
      if(closed||host.draining())return;
      const p=profiles.get(id);
      if(service.status(id).running||!p.enabled)await service.stop(id);
      if(p.enabled&&entry.start&&!closed&&!host.draining())await service.start(id);
      if(pending.get(id)===entry)pending.delete(id);
      changed(id);
    }catch(e){
      if(!['calling','busy','stale'].includes(e.code)){
        entry.phase='error';changed(id);
      }
    }finally{
      applying.delete(id);
      if(!closed&&pending.get(id)?.phase==='pending')
        timers.set(id,setTimeout(()=>void apply(id),retryMs).unref());
    }
  }
  async function run(session,id,action,params){
    if(closed||host.draining())throw fault('busy');
    if(action==='models')return connections.run(id,action,params);
    const context={remote:session.remote,deviceId:session.id};
    // Synthesis can take a minute. Its per-companion lease in settings
    // must never hold the primary command lock needed to place a call.
    const listening=action==='audition';
    const path=action==='call'&&params.action==='end'?'end':action==='qq.cancel'?'cancel':'main';
    const lock=path==='main'?id:id+'.'+path;
    if(!(listening&&params.cancel===true)&&(applying.has(id)||actions.has(lock)))throw fault('busy');
    if(!listening)actions.set(lock,true);
    try{
      if(['start','reload','stop'].includes(action)){
        if(connecting(id))throw fault('busy');
        // A failed restart leaves a stopped companion with just a Start
        // button. Retry it without bypassing an in-call deferral or treating
        // an already-running worker with the previous settings as updated.
        const waiting=pending.get(id);
        if(action==='start'&&waiting&&(waiting.phase!=='error'||service.status(id).running))throw fault('busy');
        if(action!=='start')await service.stop(id);
        if(action!=='stop')await service.start(id);
        pending.delete(id);
        changed(id);
        return {phase:service.status(id).phase};
      }
      if(action.startsWith('qq.')){
        const reply=await connections.run(id,action,params);
        changed(id);
        return reply;
      }
      const result=await settings.run(id,action,params,context);
      if(result?.result&&!['ok','ready','saved','cleared','playing','opening','done','preview','unchanged','tested'].includes(result.result))
        throw fault(result.result);
      if(action==='call'){
        // Store only the invitation generation. A retry cannot resurrect
        // an expired address or gain access to a later invite.
        const grant=service.menus?.(id)?.connection?.callRun;
        return {phase:result.phase,...(grant?{grant}:{})};
      }
      if(result?.call){const {call,...rest}=result;return rest;}
      return result;
    }finally{if(!listening)actions.delete(lock);}
  }
  function project(session,operation){
    if(operation.action!=='call'||operation.status!=='done')return operation;
    const {target,result}=operation;
    const active=service.menus?.(target)?.connection?.callRun;
    if(!result.grant||!active||result.grant!==active)return {...operation,result:{phase:'ended'}};
    return {...operation,result:settings.view(target,{remote:session.remote,deviceId:session.id}).call};
  }
  async function recycle(id,profile){
    const before=service.status(id);
    requireHttp(!isCalling(before),'calling',409);
    requireHttp(!applying.has(id)&&pending.get(id)?.phase!=='pending'&&!actions.has(id)&&!operations.busy(id)&&
      !connections.busy(id)&&!host.desktopOpening?.has(id),'busy',409);
    removing.add(id);
    let stopped=false;
    try{
      // Retire also cancels a scheduled restart, and rejects incoming calls
      // or work that arrived since the dialog opened. Never force a stop.
      await service.stop(id);
      stopped=true;
      requireHttp(!closed&&!host.draining()&&!service.status(id).running&&!host.desktopOpening?.has(id),'busy',409);
      profiles.recycle(id,profile.revision);
      stopped=false;
      clearTimeout(timers.get(id));timers.delete(id);pending.delete(id);
      operations.forget(id);service.forget?.(id);
      changed(id);
    }finally{
      try{
        if(stopped&&(before.running||before.phase==='retry')&&!closed&&!host.draining()&&!service.status(id).running)
          await service.start(id);
      }finally{removing.delete(id);}
    }
  }
  async function route({method,path,session,body={},query=new URLSearchParams(),match,signal}){
    requireHttp(!closed&&!host.draining(),'busy',503);
    if(path==='/v1/proxy'||path==='/v1/proxy/test'){
      const view=await proxy.request({method,path,session,body,query,match,signal});
      return data(view,200,view.revision);
    }
    if(path==='/v1/model-connection'){
      local(session);
      requireHttp(method==='GET','method',405);
      requireHttp(!query.size);
      return data(modelConnection(host));
    }
    if(path==='/v1/companions'){
      if(method==='GET'){
        const visible=profiles.list().filter(p=>permitted(session,p.id));
        return data({companions:visible.map(p=>summary(session,p)),offline:host.offline,platform:process.platform,
          ...(!session.remote&&{capabilities,trash:profiles.trash?.()??[]}),
          plugins:session.remote||host.plugins?.bilibili===false?[]:['bilibili']});
      }
      local(session);
      requireHttp(method==='POST'&&object(body)&&Object.keys(body).every(k=>identityFields.has(k)||k==='preset'));
      const profile=profiles.add(body);
      await enqueue(profile.id,true);
      return data(profile,201,profile.revision);
    }
    if(path.startsWith('/v1/devices')){
      local(session);
      return data(await devices({method,path,body}));
    }
    const op=/^\/v1\/operations\/([a-f0-9-]{36})$/.exec(path);
    if(op&&method==='GET'){
      const result=operations.get(session,op[1]);
      access(session,result.target);
      granted(session,result.target,result.action);
      return data(project(session,result));
    }
    const hit=/^\/v1\/companions\/([a-z0-9]+)(?:\/([a-z-]+))?$/.exec(path);
    requireHttp(hit,'missing',404);
    const [,id,area='']=hit;
    access(session,id);
    if(method==='DELETE'&&(area===''||area==='trash')||method==='POST'&&area==='restore'){
      local(session);
      requireHttp(!query.size&&object(body)&&body.confirm===true&&
        Object.keys(body).every(k=>k==='confirm'||area==='trash'&&k==='name'),'confirm',403);
      requireHttp(id!==primary,'primary',409);
      requireHttp(match,'revision',428);
      requireHttp(!removing.has(id),'busy',409);
      const row=area?profiles.trash().find(item=>item.id===id):profiles.get(id);
      requireHttp(row,'missing',404);
      if(match!==row.revision)return tagConflict(row);
      if(!area)await recycle(id,row);
      else if(area==='restore'){
        const {enabled}=profiles.restore(id,match);
        if(enabled)await enqueue(id,true);
        else changed(id);
      }else{
        requireHttp(body.name===row.name,'confirm',403);
        try{profiles.purge(id,match,body.name);}finally{changed(id);}
      }
      return data({ok:true});
    }
    requireHttp(!removing.has(id),'busy',409);
    const profile=profiles.get(id),context={remote:session.remote,deviceId:session.id};
    if(area===''&&method==='GET'){
      let avatars=[];
      if(!session.remote){
        try{avatars=avatarLibrary(host.localRoot).models.map(({id,label,kind})=>({id,label,kind}));}catch{}
      }
      return data({profile:visibleProfile(session,profile),...summary(session,profile),avatars},200,profile.revision);
    }
    if(method==='PATCH'&&area===''||area==='credential'&&method==='PUT'){
      if(area==='credential')local(session);else access(session,id,'edit');
      requireHttp(match,'revision',428);
      if(match!==profile.revision)return tagConflict(profile);
      requireHttp(!actions.has(id)&&!applying.has(id)&&!connecting(id),'busy',409);
      requireHttp(object(body)&&Object.keys(body).length);
      let saved;
      if(area==='credential'){
        requireHttp(body.confirm===true&&Object.keys(body).every(k=>['provider','value','confirm'].includes(k)),'confirm',403);
        saved=profiles.setKey(id,body.provider,body.value);
      }else{
        if(session.remote){
          requireHttp(Object.keys(body).every(k=>remoteAllowed(profile,k)),'forbidden',403);
          // Editing a model may not implicitly change the call architecture.
          if(Object.hasOwn(body,'apiVoiceModel'))requireHttp(profile.callSource==='api'&&profile.localAsr&&
            !/^gpt-live/i.test(body.apiVoiceModel),'forbidden',403);
          if(Object.hasOwn(body,'subscriptionVoiceModel'))requireHttp(profile.callSource==='subscription'&&
            profile.localAsr&&body.subscriptionVoiceModel!=='@live','forbidden',403);
        }
        saved=profiles.save(id,body,match);
      }
      await enqueue(id,!profile.enabled&&saved.enabled);
      return data({profile:visibleProfile(session,saved),...summary(session,saved)},200,saved.revision);
    }
    if(method==='GET'){
      if(area==='settings'){
        if(session.remote&&!permitted(session,id,'edit'))return data({
          call:permitted(session,id,'call')?settings.view(id,context).call:summary(session,profile).state.call
        });
        return data(settings.view(id,context));
      }
      if(area==='qq'){local(session);return data(connections.status(id));}
      if(area==='memory'){
        access(session,id,'memory');
        const result=await settings.run(id,'memory',{section:query.get('section')??'notes',action:'list',
          page:Number(query.get('page')??1),query:query.get('q')??''},context);
        return data(result,200,result.revision);
      }
    }
    requireHttp(area==='commands'&&method==='POST','missing',404);
    const {action,params={}}=body;
    requireHttp(names.has(action)&&object(params));
    granted(session,id,action);
    if(session.remote&&action==='memory')requireHttp(['list','add','delete','save','complete'].includes(params.action),'forbidden',403);
    if(session.remote&&action==='call')requireHttp(['new','end'].includes(params.action),'forbidden',403);
    // Desktop-only launch originates from the narrow Electron control bridge.
    if(action==='call')requireHttp(!['desktop-pet','desktop-wake'].includes(params.action),'forbidden',403);
    const opResult=operations.start(session,id,body,()=>run(session,id,action,params));
    return data(project(session,opResult),opResult.status==='running'?202:200);
  }
  async function request(input){
    try{return await route(input);}
    catch(e){
      if(e.status)throw e;
      const code=Object.hasOwn(statusCodes,e?.code)?e.code:'failed';
      requireHttp(false,code,statusCodes[code]??500);
    }
  }
  async function close(){
    closed=true;
    for(const timer of timers.values())clearTimeout(timer);
    timers.clear();
    // Cancel auditions, scans and model discovery before waiting for their operations.
    settings?.close?.();
    await Promise.allSettled([connections.close(),operations.close(),proxy.close()]);
  }
  return {request,close,busy:()=>operations.busy()||applying.size>0||removing.size>0||connections.busy()||proxy.busy()};
}
