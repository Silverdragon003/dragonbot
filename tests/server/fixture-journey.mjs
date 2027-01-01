// One isolated module graph per companion, just like a production QQ bridge.
// Only the QQ transport, recognizer, model, TTS and semantic ranking are fakes.
import assert from 'node:assert/strict';
import {mkdirSync} from 'node:fs';
import {parentPort,workerData} from 'node:worker_threads';
import {createCalls} from '../../apps/call/live.mjs';
import {createDialogue} from '../../apps/server/dialogue.mjs';
import {openReceipts} from '../../platform/storage/receipts.mjs';
import {sendQQ} from '../../plugins/qq/replies.mjs';
import {installCompanion,profileDir} from '../../providers/profile.mjs';
import {companionScope,openVault} from '../../platform/storage/vault.mjs';

const {profile,owner,root,clock,key,answers}=workerData;
assert.equal(process.env.DRAGONBOT_MANAGED_ROOT,root);
const {name,id,localAsr,callSource}=installCompanion(profile);
const folder=profileDir(root,id);
mkdirSync(folder,{recursive:true});
const secret=Buffer.from(key);
const scope=companionScope(folder,secret,id,'fake-app-'+id,owner);
const vault=openVault(folder,secret,scope.app,scope.owner);
const post=(event,value)=>parentPort.postMessage({event,value});
const observe=packet=>post('observe',packet);
const unavailable=()=>{post('forbidden',true);throw Error('unexpected external request');};
globalThis.fetch=unavailable;
let now=clock,caller,confirmPush=true;
const words=[],review=Promise.withResolvers();
// A complete, silent 450-ms mono clip. Playback is acknowledged by the test
// client without ever attaching an output device.
const wave=Buffer.alloc(44+14400);
wave.write('RIFF');wave.writeUInt32LE(wave.length-8,4);wave.write('WAVEfmt ',8);
wave.writeUInt32LE(16,16);wave.writeUInt16LE(1,20);wave.writeUInt16LE(1,22);
wave.writeUInt32LE(16000,24);wave.writeUInt32LE(32000,28);wave.writeUInt16LE(2,32);
wave.writeUInt16LE(16,34);wave.write('data',36);wave.writeUInt32LE(wave.length-44,40);
const gateway={
  async send(item){post('reply',item);return {id:'reply-'+item.target.msgId};},
  async sendText(target,content){
    post('push',{target,content});
    if(confirmPush)return {id:'synthetic-receipt'};
  }
};
const ttsVoices=[{id:'whale',name:'测试配音',language:'zh',ttsModels:{zh:'breeze-int4'}}];
const dialogue=createDialogue({
  owner,ttsVoices,now:()=>now,openStorage:()=>vault,
  openReceipts:()=>openReceipts(folder,secret,scope.app,scope.owner),
  report:(type,data)=>observe({type,...data}),
  recall:{mode:'fixture',search:async d=>d.notes.map((n,i)=>({...n,ref:i+1})),prune(){},async sync(){}},
  send:(...args)=>sendQQ(gateway,...args),
  async ask(history,text,{mode,topic,notes,hybrid}){
    post('ask',{history,text,mode,topic,notes,hybrid});
    if(mode==='active')return {out:topic?topic+'？':'',followedUp:!!topic};
    return answers[text]??unavailable();
  },
  async reviewCall({turns,notes}){
    post('review',{turns,notes});
    return review.promise;
  },
  voiceFactory:hooks=>createCalls({...hooks,companionName:name,desktopPort:0,
    prewarm:true,localAsr,localService:callSource,available:l=>l==='zh',canRecognize:()=>true,
    callTuning:()=>({...hooks.callTuning(),callSound:'zh',asrPauseMs:200,topicsEnabled:false}),
    artwork:()=>null,avatar:()=>null,converterAvailable:()=>false,
    provider:unavailable,expose:unavailable,verify:unavailable,describe:unavailable,translate:unavailable,
    recognizer:()=>{
      post('listener','opened');
      let closed=false;
      return {ready:Promise.resolve(),
        close(){if(!closed)post('listener','closed');closed=true;},
        async recognize(pcm){
          if(closed||!pcm.length||!pcm.every(b=>b===5))return unavailable();
          return words.shift()??unavailable();
        }};
    },
    speech:()=>({ready:Promise.resolve(),close(){},
      async speak(line){post('spoken',line);return {duration:450,fmt:'wav',sound:wave.toString('base64')};}}),
    onStatus(phase,url,desktop,expiresAt){
      observe({type:'liveStatus',phase,...desktop,...(phase==='opening'?{callRun:caller}:{}),
        ...(url?{localUrl:url,expiresAt}:{})});
    }})
});

async function dispatch(item){
  switch(item.type){
    case 'activity':case 'retire':return {result:dialogue.activity()};
    case 'memory':return dialogue.editMemory(item);
    case 'call':
      caller=item.owner;
      try{return {result:await dialogue.localCall(item.action,caller)?'ok':'unavailable'};}
      finally{caller=undefined;}
    case 'input':words.push(item.text);return;
    case 'proposal':review.resolve(item.value);return;
    case 'tick':now=item.at;confirmPush=item.confirm!==false;return dialogue.tick();
    case 'qq':{
      const targetId=item.sender??owner,msgId=item.messageId;
      return dialogue.handle({kind:'c2c',author:{id:targetId},messageId:msgId,content:item.content,
        replyTarget:{scope:'c2c',msgId,targetId}});
    }
    case 'stop':dialogue.disconnect();return;
    default:throw Error('unsupported fixture operation');
  }
}
parentPort.on('message',async({seq,item})=>{
  try{parentPort.postMessage({seq,result:await dispatch(item)});}
  catch(error){parentPort.postMessage({seq,error});}
  finally{if(item.type==='stop')parentPort.close();}
});
observe({type:'callMenu',voices:ttsVoices,engines:{asr:true,zh:true}});
dialogue.ready();
observe({type:'workerReady'});
