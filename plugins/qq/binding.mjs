import {randomInt} from 'node:crypto';
import {privateMessage,validLogin} from './message.mjs';

export async function openBot({appId,appSecret}){
  const {QQBot}=await import('@tencent-connect/qqbot-nodejs');
  return new QQBot({appId:String(appId),appSecret,markdownSupport:false});
}
const connector=async()=>(await import('@tencent-connect/qqbot-connector')).startQrConnect;

// The connector and a full gateway have separate lifetimes. A scanOnly
// helper can report credentials on its private pipe but never launch a bot.
export function createQQBinding({emit,matrixOf,onLogin,load=connector}){
  let phase='idle',dispose,choices,pending,scanOnly=false,confirm=false;
  function leave(next){
    phase=next;
    const stop=dispose;
    dispose=undefined;choices=undefined;pending=undefined;
    stop?.();
  }
  function fail(){
    if(phase!=='scan')return;
    leave('done');
    emit('badScan');
  }
  function offer(login){
    leave(scanOnly||!confirm?'done':'confirm');
    if(confirm){
      if(!scanOnly)pending=login;
      emit('binding',{login});
    }else{
      emit('vault',{login});
      onLogin(login);
    }
  }
  function found(items){
    if(phase!=='scan')return;
    const all=new Map();
    if(Array.isArray(items))for(const item of items){
      const login={appId:String(item?.appId??''),appSecret:item?.appSecret,userOpenid:item?.userOpenid||''};
      if(validLogin(login))all.set(login.appId,login);
    }
    if(!all.size)return fail();
    if(confirm&&all.size>1){
      leave('select');choices=all;
      emit('chooseBot',{apps:[...choices.keys()]});
    }else offer(all.values().next().value);
  }
  async function start(options={}){
    if(phase!=='idle')return;
    scanOnly=options.scanOnly===true;
    confirm=scanOnly||options.confirmBinding===true;
    phase='scan';
    try{
      const begin=await load();
      if(phase!=='scan')return;
      const stop=begin({
        onQrDisplayed(link){
          if(phase!=='scan')return;
          try{
            const url=new URL(link);
            if(url.protocol!=='https:'||url.origin!=='https://q.qq.com'||url.username||url.password)return fail();
            emit('qr',{matrix:matrixOf(link)});
          }catch{fail();}
        },
        onQrExpired(){if(phase==='scan')emit('refresh');},
        onSuccess:found,onFailure:fail
      },{displayQrCodeToConsole:false});
      if(phase==='scan')dispose=stop;
      else stop?.(); // A synchronous callback may already have completed it.
    }catch{fail();}
  }
  function command(item){
    if(item?.type==='selectBot'&&phase==='select'){
      const login=choices.get(item.appId);
      if(login)offer(login);
      return true;
    }
    if(item?.type==='confirmBinding'&&phase==='confirm'){
      const login=pending;
      leave('done');
      if(item.accepted===true)onLogin(login);
      return true;
    }
    return false;
  }
  return {start,command,close:()=>leave('closed')};
}

// A verifier has no send, model or storage capability. The local host owns
// AppID reservation, expiry, user confirmation and the final account swap.
export function createPinVerifier(bot,{challenge,verified,failed}){
  let running=false,closed=false,pin;
  function stop(){
    if(closed)return;
    closed=true;pin=undefined;
    for(const [event,fn] of Object.entries(events))bot.off?.(event,fn);
    bot.stop();
  }
  function lost(){
    if(closed)return;
    stop();failed();
  }
  const events={
    ready(){
      if(closed||pin)return;
      pin=String(randomInt(10000000,100000000));
      challenge(pin);
    },
    error:lost,disconnected:lost,
    message(_ctx,input){
      if(closed||!pin)return;
      const msg=privateMessage(input);
      if(msg?.content.replace(/\s/g,'')!=='绑定'+pin)return;
      stop();verified(msg.author.id);
    }
  };
  function start(){
    if(closed||running)return;
    running=true;
    for(const [event,fn] of Object.entries(events))bot.on(event,fn);
    try{Promise.resolve(bot.start()).catch(lost);}catch{lost();}
  }
  return {start,stop};
}
