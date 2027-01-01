import {randomInt,randomUUID} from 'node:crypto';
import {fault,launchBridge} from './worker.mjs';
import {catalog,lookupModels} from './catalog.mjs';

const botId=id=>typeof id==='string'&&/^[a-zA-Z0-9_-]{1,64}$/.test(id);
const ownerId=id=>typeof id==='string'&&/^[A-Za-z0-9_-]{1,256}$/.test(id);
const matrix=m=>Array.isArray(m)&&m.length>0&&m.length<=177&&
  m.every(row=>typeof row==='string'&&row.length===m.length&&/^[01]+$/.test(row));
const known=new Set(['duplicateBot','invalid','conflict','busy','calling','locked','missing','expired',
  'unavailable','pauseRequired','badLogin','badScan','closed','offline','stale','failed']);
const reason=e=>known.has(e?.code)?e.code:'failed';

async function openVerifier({appId,appSecret}){
  const {QQBot}=await import('@tencent-connect/qqbot-nodejs');
  return new QQBot({appId,appSecret,markdownSupport:false});
}

function verifiedUser(msg,pin){
  const id=msg?.author?.id??msg?.senderId,target=msg?.replyTarget;
  if(!ownerId(id)||msg.kind!=='c2c'||msg.author?.isBot||!msg.messageId||
     target?.scope!=='c2c'||target.targetId!==id||target.msgId!==msg.messageId||
     msg.attachments?.length||msg.msgType===103||msg.refMsgIdx||msg.messageReference||msg.message_reference||
     typeof msg.content!=='string')return;
  if(msg.content.replace(/\s/g,'')==='绑定'+pin)return id;
}

// The authenticated local route owns this object. Neither its private scan
// state nor any QR/PIN appears in supervisor status, logs or shared events.
export function createConnections(host,{bridge=launchBridge,makeVerifier=openVerifier,lookup=lookupModels,
    ttlMs=300000,now=Date.now}={}){
  const {service,profiles,root,localRoot,env}=host;
  const active=new Map(),last=new Map(),owners=new Map(),working=new Set(),jobs=new Set();
  const cancel=new AbortController();
  const closing=()=>cancel.signal.aborted||host.draining?.();
  const current=s=>active.get(s.id)===s;
  const track=promise=>{
    jobs.add(promise);
    const done=()=>jobs.delete(promise);
    promise.then(done,done);
    return promise;
  };
  function retireHelper(s){
    const helper=s.helper;
    s.helper=null;
    if(helper)track(Promise.resolve().then(()=>helper.end()));
  }
  function stopVerifier(s){
    const bot=s.bot;
    s.bot=null;s.pin=undefined;
    bot?.stop();
  }
  function finish(s,phase,issue){
    if(!current(s))return;
    clearTimeout(s.timer);
    active.delete(s.id);
    retireHelper(s);
    stopVerifier(s);
    if(owners.get(s.appId)===s)owners.delete(s.appId);
    s.login=null;
    last.set(s.id,{phase,...(issue?{issue}:{})});
  }
  function live(s){
    if(!current(s))return false;
    if(!s.committed&&now()>=s.expiresAt)finish(s,'error','expired');
    return current(s)&&!closing();
  }
  function check(s){
    if(!live(s))throw fault('expired');
    const row=profiles.get(s.id);
    if(row.revision!==s.revision)throw fault('conflict');
    return row;
  }
  function available(s,appId){
    if(!botId(appId))throw fault('invalid');
    if(owners.has(appId)&&owners.get(appId)!==s)throw fault('duplicateBot');
    profiles.checkBinding(s.id,appId);
  }
  function reserve(s,appId){
    if(s.appId&&s.appId!==appId)throw fault('invalid');
    available(s,appId);
    owners.set(appId,s);s.appId=appId;
  }
  function onScan(s,packet){
    if(!live(s)||!s.helper)return;
    const {type,login}=packet;
    if(type==='qr'||type==='refresh'){
      if(s.appId||s.apps)return;
      if(type==='qr'&&!matrix(packet.matrix))throw fault('badScan');
      s.matrix=type==='qr'?[...packet.matrix]:undefined;
      s.phase=type;
    }else if(type==='chooseBot'&&!s.appId){
      if(!Array.isArray(packet.apps)||!packet.apps.every(botId))throw fault('badScan');
      s.apps=[...new Set(packet.apps)].filter(appId=>{
        try{available(s,appId);return true;}
        catch(e){if(e.code==='duplicateBot')return false;throw e;}
      });
      if(!s.apps.length)throw fault('duplicateBot');
      s.matrix=undefined;s.phase='chooseBot';
    }else if(type==='binding'){
      if(s.apps||!botId(login?.appId)||typeof login.appSecret!=='string'||!/^[\x21-\x7e]{1,4096}$/.test(login.appSecret)||
         login.userOpenid&&!ownerId(login.userOpenid))throw fault('badScan');
      reserve(s,login.appId);
      s.login={appId:s.appId,appSecret:login.appSecret,userOpenid:login.userOpenid||''};
      s.matrix=undefined;s.phase='confirm';
      // scanOnly never receives confirmBinding or a memory key. In particular
      // it cannot activate the dialogue while PIN verification is pending.
      retireHelper(s);
    }else if(['badScan','failed','badLogin','badVault'].includes(type))throw fault('badScan');
  }
  function scan(id){
    if(active.has(id))throw fault('busy');
    const s={id,session:randomUUID(),revision:profiles.get(id).revision,phase:'opening',expiresAt:now()+ttlMs};
    active.set(id,s);
    s.timer=setTimeout(()=>finish(s,'error','expired'),ttlMs);
    s.timer.unref();
    const lost=()=>{if(s.helper)finish(s,'error','badScan');};
    try{
      s.helper=bridge({root,localRoot,env},{scanOnly:true},packet=>queueMicrotask(()=>{
        try{onScan(s,packet);}catch(e){finish(s,'error',reason(e));}
      }));
      s.helper.ready.catch(lost);
      s.helper.exit.then(lost,lost);
    }catch{finish(s,'error','badScan');throw fault('badScan');}
  }

  async function commit(s){
    const {id}=s;
    check(s);available(s,s.appId);
    const before=service.status(id);
    const restart=before.running||before.phase==='retry';
    let stopped=false;
    s.phase='connecting';
    try{
      // The existing account stays live throughout scanning. Only the final
      // verified exchange may retire it, using the ordinary idle-only path.
      await service.stop(id);
      stopped=true;
      check(s);available(s,s.appId);
      if(service.status(id).running)throw fault('busy');
      profiles.bind(id,s.login);
      s.committed=true;s.login=null;
      clearTimeout(s.timer);
    }finally{
      if(stopped&&restart&&!closing()&&profiles.get(id).enabled&&!service.status(id).running)await service.start(id);
    }
    finish(s,'done');
  }
  function failed(s,e){
    const code=reason(e);
    if(!s.committed&&current(s)&&['busy','calling','pauseRequired'].includes(code)){
      s.phase='confirm';s.issue=code;
    }else finish(s,'error',code);
    return fault(code);
  }
  async function confirm(s){
    try{
      const row=check(s);
      available(s,s.appId);
      s.issue=undefined;
      if(s.login.userOpenid)return await commit(s);
      // A second gateway for the same AppID must never race the old worker.
      // Pausing is explicit and durable, so a restart cannot undo the guard.
      const slot=service.status(s.id);
      if(profiles.isBoundTo(s.id,s.appId)&&(!row.qqPaused||
         slot.running&&!slot.offline&&slot.stats?.qqState!=='paused'))throw fault('pauseRequired');
      s.phase='connecting';
      const bot=await makeVerifier({appId:s.appId,appSecret:s.login.appSecret});
      if(!live(s)){bot.stop();return;}
      s.bot=bot;
      check(s);available(s,s.appId);
      const valid=()=>live(s)&&s.bot===bot;
      const lost=()=>{if(valid())finish(s,'error','badLogin');};
      bot.on('ready',()=>{
        if(!valid()||s.phase==='pair')return;
        s.pin=String(randomInt(10000000,100000000));s.phase='pair';
      });
      bot.on('error',lost);
      bot.on('disconnected',lost);
      bot.on('message',(_ctx,msg)=>{
        if(!valid()||s.phase!=='pair')return;
        const owner=verifiedUser(msg,s.pin);
        if(!owner)return;
        s.login.userOpenid=owner;
        stopVerifier(s);
        track(commit(s).catch(e=>{failed(s,e);}));
      });
      Promise.resolve(bot.start()).catch(lost);
    }catch(e){throw failed(s,e);}
  }

  async function pause(id,paused){
    const s=active.get(id);
    if(s&&(!paused||s.phase!=='confirm'||s.issue!=='pauseRequired'))throw fault('busy');
    if(s)check(s);
    const slot=service.status(id);
    if(slot.phase==='starting')throw fault('busy');
    // Persist first. If the worker exits during its acknowledgement, its
    // replacement will observe the requested state before opening a gateway.
    const row=profiles.pauseQQ(id,paused);
    if(s)s.revision=row.revision;
    if(slot.running&&!slot.offline&&!host.offline){
      const reply=await service.command(id,{type:'qqConnection',enabled:!paused});
      if(reply.result!=='ok')throw fault('unavailable');
    }
    if(s)s.issue=undefined;
    return {qqBound:row.qqBound,qqPaused:row.qqPaused};
  }
  function status(id){
    const s=active.get(id);
    if(!s||!live(s))return {...(last.get(id)??{phase:'idle'})};
    const {session,expiresAt,phase,matrix,apps,appId,pin,issue}=s;
    return {session,expiresAt,phase,...(matrix?{matrix:[...matrix]}:{}),...(apps?{apps:[...apps]}:{}),
      ...(appId?{appId}:{}),...(pin?{pin}:{}),...(issue?{issue}:{})};
  }
  async function execute(id,action,params){
    if(closing())throw fault('closed');
    if(host.offline&&!['qq.pause','qq.cancel'].includes(action))throw fault('unavailable');
    if(!params||typeof params!=='object'||Array.isArray(params))throw fault('invalid');
    if(action==='models')return catalog(host,id,params,lookup,cancel.signal);
    if(action==='qq.pause'||action==='qq.resume')return pause(id,action==='qq.pause');
    if(action==='qq.scan')scan(id);
    else{
      const s=active.get(id);
      if(!s||!live(s)||params.session!==s.session)throw fault('stale');
      if(s.committed)throw fault('busy');
      if(action==='qq.cancel')finish(s,'idle');
      else if(action==='qq.select'&&s.phase==='chooseBot'&&s.apps.includes(params.appId)){
        check(s);reserve(s,params.appId);
        s.apps=undefined;s.phase='opening';
        try{s.helper.notify({type:'selectBot',appId:s.appId});}
        catch{finish(s,'error','badScan');throw fault('badScan');}
      }else if(action==='qq.confirm'&&s.phase==='confirm')await confirm(s);
      else throw fault('invalid');
    }
    const {phase,session}=status(id);
    return {phase,...(session?{session}:{})};
  }
  async function run(id,action,params={}){
    if(action==='qq.cancel')return execute(id,action,params);
    if(working.has(id))throw fault('busy');
    working.add(id);
    try{return await track(execute(id,action,params));}
    finally{working.delete(id);}
  }
  async function close(){
    cancel.abort();
    for(const s of active.values())finish(s,'idle');
    await Promise.allSettled([...jobs]);
    last.clear();
  }
  const busy=id=>id===undefined?!!(active.size||working.size||jobs.size):active.has(id)||working.has(id);
  return {run,status,close,busy};
}
