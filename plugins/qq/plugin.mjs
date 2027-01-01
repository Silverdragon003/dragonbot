import {openBot} from './binding.mjs';
import {privateMessage,sendQQ,validLogin,validOwner} from './message.mjs';
import {readPictures} from './vision.mjs';

const voice=()=>import('./voice.mjs');
const unavailable=()=>new Error('QQ unavailable');

// A stopped gateway cannot keep the chat queue blocked. The SDK times out
// its own requests; cancellation here also discards a late upload / receipt.
// A started send without a receipt is never reported as a refusal or retried.
async function run(signal,task){
  signal.throwIfAborted();
  const lost=Promise.withResolvers();
  const cancel=()=>lost.resolve();
  signal.addEventListener('abort',cancel,{once:true});
  try{
    const value=await Promise.race([lost.promise,task()]);
    signal.throwIfAborted();
    return value;
  }finally{signal.removeEventListener('abort',cancel);}
}

// One plugin instance per companion. The only private capability delivered
// to the dialogue is a current message target or attachment, never the SDK.
export function createQQ({login,emit,makeBot=openBot,loadVoice=voice,request,timeoutMs=30000}){
  const account=login&&{...login,appId:String(login.appId??'')};
  let hooks,gateway,paused=false,closed=false;
  function state(reason){
    if(account?.userOpenid)hooks.localReady(reason);
    else emit(reason);
  }
  function detach(g){
    const session=g.session;
    g.session=undefined;
    session?.controller.abort();
  }
  function retire(){
    const g=gateway;
    if(!g)return;
    gateway=undefined;
    detach(g);
    if(!g.bot)return;
    for(const [event,fn] of Object.entries(g.events))g.bot.off?.(event,fn);
    g.bot.stop();
  }
  async function connect(g){
    const current=()=>gateway===g;
    try{
      const bot=await makeBot({appId:account.appId,appSecret:account.appSecret});
      if(!current()){bot.stop();return;}
      const ready=()=>{
        if(!current()||g.session)return;
        g.session={bot,controller:new AbortController(),anchors:new WeakSet(),media:new WeakSet(),pairing:new Set()};
        hooks.ready();
      };
      g.bot=bot;
      g.events={
        ready,resumed:ready,
        disconnected(event){
          if(!current())return;
          detach(g);
          state(event?.willReconnect?'retry':'disconnected');
        },
        error(){if(current()&&!g.session)state('retry');},
        async message(_ctx,input){
          if(!current()||!g.session)return;
          const msg=privateMessage(input,account.userOpenid);
          if(!msg)return;
          const s=g.session;
          s.anchors.add(msg.replyTarget);
          for(const item of msg.attachments)s.media.add(item);
          if(account.userOpenid)return hooks.handle(msg);
          s.pairing.add(msg);
          try{return await hooks.handle(msg);}
          finally{s.pairing.delete(msg);}
        }
      };
      for(const [event,fn] of Object.entries(g.events))bot.on(event,fn);
      await bot.start();
    }catch(e){
      if(!current())return;
      retire();
      state(e?.code==='GATEWAY_FATAL_CLOSE'?'blocked':'badLogin');
    }
  }
  function enable(on){
    if(!on){
      if(!paused){
        paused=true;
        retire();
        state('paused');
      }
    }else if(!gateway){
      paused=false;
      state('connecting');
      gateway={};
      void connect(gateway);
    }
  }
  function start({ready,localReady,handle}){
    if(closed||hooks)return;
    hooks={ready,localReady,handle};
    if(!account)return localReady('unbound');
    if(!validLogin(account))return emit('badVault');
    enable(account.paused!==true);
  }
  function setEnabled(on){
    if(closed||!hooks||!account?.userOpenid||!validLogin(account)||typeof on!=='boolean')return false;
    enable(on);return true;
  }
  function setOwner(id){
    const s=gateway?.session;
    if(!s||account.userOpenid||!validOwner(id)||![...s.pairing].some(msg=>msg.author.id===id))throw unavailable();
    account.userOpenid=id;
    emit('vault',{login:{...account}});
  }
  function session(){
    if(!gateway?.session||!account.userOpenid)throw unavailable();
    return gateway.session;
  }
  function authorize(s,target){
    if(target?.scope!=='c2c'||target.targetId!==account.userOpenid||
       target.eventId||target.msgId&&!s.anchors.has(target))throw unavailable();
  }
  const deadline=s=>AbortSignal.any([s.controller.signal,AbortSignal.timeout(timeoutMs)]);
  async function send(target,text,sequence){
    const s=session();
    authorize(s,target);
    const {id}=await run(deadline(s),()=>sendQQ(s.bot,target,text,sequence));
    return {id};
  }
  async function upload(target,clip){
    const s=session();
    authorize(s,target);
    const signal=deadline(s);
    const commit=await run(signal,async()=>{
      const api=await loadVoice();
      signal.throwIfAborted();
      return api.uploadQQVoice(s.bot,target,clip);
    });
    return ()=>run(deadline(s),commit);
  }
  function media(s,items,signal){
    if(!items.every(item=>s.media.has(item)))throw unavailable();
    return {signal,request,token:()=>{signal.throwIfAborted();return s.bot.api.getToken();}};
  }
  async function readImages(items){
    const s=session(),signal=s.controller.signal;
    return run(signal,()=>readPictures(items,media(s,items,signal)));
  }
  async function readVoice(item,{model,signal:cancel}={}){
    const s=session(),signal=cancel?AbortSignal.any([cancel,s.controller.signal]):s.controller.signal;
    const options=media(s,[item],signal);
    return run(signal,async()=>{
      const api=await loadVoice();
      signal.throwIfAborted();
      return api.readVoiceAudio(item,{...options,model});
    });
  }
  function close(){
    closed=true;
    retire();hooks=undefined;
    if(account)account.appSecret='';
  }
  return {start,setEnabled,setOwner,send,upload,readImages,readVoice,close};
}
