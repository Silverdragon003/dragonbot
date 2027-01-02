// Deterministic fixtures shared by the Web and Electron smoke tests.
import assert from 'node:assert/strict';
import {timingVoice} from './call-timing-fixture.mjs';
import {randomBytes} from 'node:crypto';
import {copyFileSync,mkdirSync,writeFileSync} from 'node:fs';
import {projectRoot,silverDragon,blueWhale} from '../platform/paths.mjs';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

// Exercise the reference player without installing or starting either synthesizer.
export function stageReferences(local){
  const folder=join(local,'tts','references');
  mkdirSync(folder,{recursive:true});
  for(const clip of [silverDragon,blueWhale])copyFileSync(join(projectRoot,clip.asset),join(folder,clip.asset.split('/').at(-1)));
  writeFileSync(join(local,'config.json'),JSON.stringify({
    referenceSha256:silverDragon.sha256,referenceVoices:[
      {id:'whale',name:'大肥鱼',language:'zh',sha256:blueWhale.sha256,ttsModels:{zh:'breeze-int4'},refText:blueWhale.refText}
    ]}),{flag:'wx'});
}
const first='astra',second='b'.repeat(32);
const question='这次我们去哪里玩？',answer='一起去海边看灯塔吧。';
function silence(){
  const wave=Buffer.alloc(44+8000);
  wave.write('RIFF');wave.writeUInt32LE(wave.length-8,4);wave.write('WAVEfmt ',8);
  wave.writeUInt32LE(16,16);wave.writeUInt16LE(1,20);wave.writeUInt16LE(1,22);
  wave.writeUInt32LE(16000,24);wave.writeUInt32LE(32000,28);wave.writeUInt16LE(2,32);wave.writeUInt16LE(16,34);
  wave.write('data',36);wave.writeUInt32LE(wave.length-44,40);
  return {duration:250,fmt:'wav',sound:wave.toString('base64')};
}

// Runs before any page script. There is no underlying getUserMedia call.
// Feed one generated pulse into the unmodified local-mic.js segmenter.
function installSyntheticDevice(){
  // Chromium may run a context init script twice for a new popup.
  // Keep the very first synthetic source and its counters in that document.
  if(window.callProbe?.source===navigator.mediaDevices&&window.callProbe?.source)return;
  const probe=window.callProbe={opens:0};
  Object.defineProperty(navigator,'mediaDevices',{value:{
    async getUserMedia({audio,video}){
      if(video!==false||!audio||probe.opens++)throw Error('unexpected capture');
      const ctx=new AudioContext({sampleRate:48000});
      const sink=ctx.createMediaStreamDestination();
      probe.track=sink.stream.getAudioTracks()[0];
      probe.speak=async()=>{
        await ctx.resume();
        const pulse=ctx.createOscillator(),gain=ctx.createGain();
        gain.gain.value=0.15;
        pulse.connect(gain).connect(sink);
        pulse.start(ctx.currentTime+0.15);pulse.stop(ctx.currentTime+0.6);
      };
      return sink.stream;
    }
  }});
  probe.source=navigator.mediaDevices;
}

async function until(ready,label){
  const deadline=performance.now()+12000;
  do{
    if(await ready())return;
    await delay(40);
  }while(performance.now()<deadline);
  throw Error('timeout: '+label);
}

async function callFixture(root,{desktopPort=0,avatar=()=>null,timing=false}={}){
  const localRoot=join(root,'local');
  mkdirSync(localRoot);
  process.env.DRAGONBOT_MANAGED_ROOT=root;
  process.env.ASTRA_QQ_LOCAL=localRoot;
  const {createSupervisor}=await import('../apps/server/supervisor.mjs');
  const {createPortal}=await import('../apps/server/portal.mjs');
  const {createDialogue}=await import('../apps/server/dialogue.mjs');
  const {createCalls}=await import('../apps/call/live.mjs');
  const {openVault}=await import('../platform/storage/vault.mjs');
  const rows=[{id:first,name:'测试银龙',avatar:'silver'},{id:second,name:'测试鲸鱼',avatar:'whale'}].map(p=>({...p,enabled:true,
    chatSource:'api',callSource:'api',auxSource:'api',localAsr:true,revision:'synthetic',qqBound:false}));
  const profiles={list:()=>rows,get:id=>rows.find(r=>r.id===id)??assert.fail('unexpected profile'),
    worker:id=>({profile:profiles.get(id),openaiKey:'synthetic-no-provider'})};
  const listeners=new Set(),emotes=[],observed=[],syntheses=[],origins=new Set(),vaults=new Map(),refused=[];
  const events={subscribe(fn){listeners.add(fn);return ()=>listeners.delete(fn);},
    emit(event){for(const fn of listeners)fn(event);}};
  function forbid(){refused.push('unexpected service');throw Error('external service forbidden');}

  // Substitute only the worker transport and the hardware/provider boundary.
  // The supervisor, dialogue, invitation HTTP server, call client, encrypted
  // audio relay, playback acknowledgements and memory editor are real.
  function bridge(_,config,observe){
    const {id,name}=config.profile;
    const vault=openVault(root,randomBytes(32),'fixture',id);
    vaults.set(id,vault);
    const exit=Promise.withResolvers();
    const ttsVoices=[{id:'whale',name:'测试配音',language:'zh',ttsModels:{zh:'breeze-int4'}}];
    const measure=timing&&id===second;
    let caller;
    const voiceFactory=hooks=>createCalls({...hooks,desktopPort,companionName:name,
      localAsr:true,localService:'api',prewarm:true,
      callTuning:()=>({...hooks.callTuning(),callSound:'zh',asrPauseMs:measure?600:200,topicsEnabled:false,...(measure?{callTiming:true,audioStreaming:true}:{})}),
      artwork:()=>null,avatar:()=>avatar(id),available:l=>l==='zh',canRecognize:()=>true,converterAvailable:()=>false,
      provider:forbid,expose:forbid,verify:forbid,describe:forbid,translate:forbid,
      async judge(choices,text){
        if(!choices.ids.expression.includes('neutral')||![question,answer].includes(text))return forbid();
        emotes.push([id,text===question?'input':'output']);
        return {expression:'neutral',gesture:'none',intensity:'low'};
      },
      recognizer:()=>({ready:Promise.resolve(),close(){},async recognize(pcm){
        assert(pcm.length>6400&&pcm.some(v=>v!==0));
        observed.push([id,'asr']);if(measure)await delay(40);return question;
      }}),
      async delegate(input){
        assert.equal(input.question,question);
        observed.push([id,'reply']);if(measure)await delay(100);return {out:answer,tone:'warm'};
      },
      speech:()=>measure?timingVoice(answer,()=>observed.push([id,'speech']),syntheses):({ready:Promise.resolve(),close(){},async speak(line){
        assert.equal(line,answer);
        observed.push([id,'speech']);return silence();
      }}),
      onStatus(phase,url,desktop,expiresAt){
        observed.push([id,phase]);
        if(url){
          const site=new URL(url);
          assert.equal(site.hostname,'127.0.0.1');if(desktopPort)assert.equal(Number(site.port),desktopPort);else assert.notEqual(site.port,'5200');
          origins.add(site.origin);
        }
        observe({type:'liveStatus',phase,...desktop,...(phase==='opening'&&caller?{callRun:caller}:{}),...(url&&{localUrl:url,expiresAt})});
      }});
    const dialogue=createDialogue({voiceFactory,ttsVoices,openStorage:()=>vault,send:forbid,ask:forbid,
      report:(type,data)=>observe({type,...data,localAsr:true})});
    const ready=Promise.resolve().then(()=>{
      observe({type:'callMenu',voices:ttsVoices,engines:{asr:true,zh:true}});
      dialogue.localReady();
      observe({type:'workerReady'});
    });
    return {ready,exit:exit.promise,end(){dialogue.disconnect();exit.resolve();},
      async request(item){
        if(item.type==='memory')return dialogue.editMemory(item);
        if(item.type==='activity')return {result:dialogue.activity()};
        assert.equal(item.type,'call');assert(['desktop-voice','desktop-pet','end'].includes(item.action));
        caller=item.owner;
        try{return {result:await dialogue.localCall(item.action,item.owner)?'ok':'unavailable'};}
        finally{caller=undefined;}
      }};
  }
  const service=createSupervisor({profiles,root,localRoot,bridge,speech:forbid,onChange:events.emit});
  const host={root,localRoot,profiles,service,events,desktopOpening:new Map(),offline:false,draining:()=>false};
  const portal=createPortal(host);
  return {host,service,portal,observed,origins,refused,vaults,rows,emotes,syntheses};
}
export {callFixture,until,installSyntheticDevice,first,second,question,answer};
