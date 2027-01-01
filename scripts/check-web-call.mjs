// Optional, offline browser check. Build web/manage first. Point
// DRAGONBOT_PLAYWRIGHT at a local Playwright package if it is not installed
// here. No user profile, microphone, camera, model, tunnel or QQ is needed.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {existsSync,mkdirSync,mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {basename,dirname,isAbsolute,join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

const first='astra',second='b'.repeat(32);
const question='这次我们去哪里玩？',answer='一起去海边看灯塔吧。';
const require=createRequire(import.meta.url);
const playwright=process.env.DRAGONBOT_PLAYWRIGHT;
if(playwright)assert(isAbsolute(playwright),'DRAGONBOT_PLAYWRIGHT must be absolute');
const {chromium}=require(playwright||'playwright');
const browserPath=process.env.DRAGONBOT_BROWSER||[chromium.executablePath(),...['ProgramFiles','ProgramFiles(x86)'].flatMap(key=>{
  const home=process.env[key];
  return home?[join(home,'Microsoft','Edge','Application','msedge.exe'),join(home,'Google','Chrome','Application','chrome.exe')]:[];
})].find(path=>existsSync(path));
assert(browserPath,'Install a Chromium browser for Playwright');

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
}

async function until(ready,label){
  const deadline=performance.now()+12000;
  do{
    if(await ready())return;
    await delay(40);
  }while(performance.now()<deadline);
  throw Error('timeout: '+label);
}

async function run(root){
  const localRoot=join(root,'local');
  mkdirSync(localRoot);
  process.env.DRAGONBOT_MANAGED_ROOT=root;
  process.env.ASTRA_QQ_LOCAL=localRoot;
  const {createSupervisor}=await import('../src/server/supervisor.mjs');
  const {createPortal}=await import('../src/server/portal.mjs');
  const {createDialogue}=await import('../src/chat/dialogue.mjs');
  const {createCalls}=await import('../src/calls/live.mjs');
  const {openVault}=await import('../src/memory/vault.mjs');
  const rows=[{id:first,name:'测试银龙'},{id:second,name:'测试鲸鱼'}].map(p=>({...p,enabled:true,
    chatSource:'api',callSource:'api',auxSource:'api',localAsr:true,revision:'synthetic',qqBound:false}));
  const profiles={list:()=>rows,get:id=>rows.find(r=>r.id===id)??assert.fail('unexpected profile'),
    worker:id=>({profile:profiles.get(id),openaiKey:'synthetic-no-provider'})};
  const listeners=new Set(),observed=[],origins=new Set(),vaults=new Map(),refused=[];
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
    const voiceFactory=hooks=>createCalls({...hooks,desktopPort:0,companionName:name,
      localAsr:true,localService:'api',prewarm:true,
      callTuning:()=>({...hooks.callTuning(),callSound:'zh',asrPauseMs:200,topicsEnabled:false}),
      artwork:()=>null,avatar:()=>null,available:l=>l==='zh',canRecognize:()=>true,converterAvailable:()=>false,
      provider:forbid,expose:forbid,verify:forbid,describe:forbid,judge:forbid,translate:forbid,
      recognizer:()=>({ready:Promise.resolve(),close(){},async recognize(pcm){
        assert(pcm.length>6400&&pcm.some(v=>v!==0));
        observed.push([id,'asr']);return question;
      }}),
      async delegate(input){
        assert.equal(input.question,question);
        observed.push([id,'reply']);return {out:answer,tone:'warm'};
      },
      speech:()=>({ready:Promise.resolve(),close(){},async speak(line){
        assert.equal(line,answer);
        observed.push([id,'speech']);return silence();
      }}),
      onStatus(phase,url,desktop,expiresAt){
        observed.push([id,phase]);
        if(url){
          const site=new URL(url);
          assert.equal(site.hostname,'127.0.0.1');assert.notEqual(site.port,'5200');
          origins.add(site.origin);
        }
        observe({type:'liveStatus',phase,...desktop,...(url&&{localUrl:url,expiresAt})});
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
        assert.equal(item.type,'call');assert.equal(item.action,'desktop-voice');
        return {result:await dialogue.localCall(item.action)?'ok':'unavailable'};
      }};
  }
  const service=createSupervisor({profiles,root,localRoot,bridge,speech:forbid,onChange:events.emit});
  const host={root,localRoot,profiles,service,events,offline:false,draining:()=>false};
  const portal=createPortal(host);
  let browser;
  try{
    assert.deepEqual((await service.startAll()).map(s=>s.phase),['running','running']);
    const {url}=await portal.dispatch({action:'web'});
    origins.add(new URL(url).origin);
    browser=await chromium.launch({executablePath:browserPath,headless:true,args:['--mute-audio',
      '--use-fake-device-for-media-stream','--disable-background-networking','--disable-component-update',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
    const context=await browser.newContext({serviceWorkers:'block',viewport:{width:1440,height:900}});
    context.setDefaultTimeout(12000);
    await context.route('**/*',route=>{
      if(origins.has(new URL(route.request().url()).origin))return route.continue();
      refused.push('unexpected browser destination');return route.abort();
    });
    await context.addInitScript(installSyntheticDevice);
    const management=await context.newPage();
    await management.goto(url,{waitUntil:'domcontentloaded'});
    const dial=management.getByRole('button',{name:'语音通话',exact:true});
    const read=async(id,suffix)=>management.evaluate(async path=>{
      const response=await fetch(path);
      if(!response.ok)throw Error('unexpected management status '+response.status);
      return response.json();
    },'/v1/companions/'+id+'/'+suffix);
    async function exercise(id,other,remember){
      const start=observed.length;
      const prior=service.status(other).call.phase;
      assert.equal(service.status(id).call.phase,'idle');
      await dial.click();
      const link=management.getByRole('dialog').getByRole('link',{name:'打开接听页'});
      const [call]=await Promise.all([context.waitForEvent('page'),link.click()]);
      await call.locator('body[data-mode="ready"]').waitFor();
      assert.equal(await call.evaluate(()=>window.callProbe.opens),0);
      assert.equal(service.status(id).call.phase,'ready');
      assert.equal((await read(other,'settings')).call.localUrl,undefined);
      assert.deepEqual(observed.slice(start),[[id,'opening'],[id,'ready']]);
      assert(await call.locator('#remember').isChecked());
      if(!remember)await call.locator('#rememberPreference').click();
      assert.equal(await call.locator('#remember').isChecked(),remember);
      await call.locator('#start').click();
      await call.locator('body[data-mode="active"]').waitFor();
      await until(()=>service.status(id).call.phase==='active','first heartbeat');
      assert.equal(await call.evaluate(()=>window.callProbe.opens),1);
      const active=(await read(id,'settings')).call;
      assert.equal(active.phase,'active');assert.equal(active.localUrl,undefined);
      assert.equal((await read(other,'settings')).call.phase,prior);
      const receipt=call.waitForResponse(response=>response.url().endsWith('/api/action')&&
        response.request().postDataJSON().action==='played');
      await call.evaluate(()=>window.callProbe.speak());
      assert.equal((await (await receipt).json()).accepted,true);
      await call.locator('#hangup').click();
      await call.locator('body[data-mode="ended"]').waitFor();
      assert.equal(await call.evaluate(()=>window.callProbe.track.readyState),'ended');
      await call.close();
      await until(()=>service.status(id).call.phase==='ended'&&service.status(id).stats.turns===Number(remember),'archive');
      await dial.waitFor();
      const saved=await read(id,'memory?section=turns');
      assert.deepEqual(saved.items,remember?[{id:'1',user:question,assistant:answer}]:[]);
      assert.deepEqual(observed.slice(start),['opening','ready','connecting','active','asr','reply','speech','ended'].map(k=>[id,k]));
      await management.getByRole('button',{name:'记忆',exact:true}).click();
      await management.getByRole('button',{name:'近期对话',exact:true}).click();
      if(remember)await management.locator('.memory-row').filter({hasText:question}).filter({hasText:answer}).waitFor();
      else await management.getByText('还没有近期对话',{exact:true}).waitFor();
    }
    await exercise(first,second,true);
    assert.equal((await read(second,'memory?section=turns')).total,0);
    await management.getByRole('button',{name:'切换伙伴',exact:true}).click();
    await management.getByRole('dialog').getByRole('button',{name:rows[1].name}).click();
    await management.locator('nav').getByRole('button',{name:'通话中心',exact:true}).click();
    await exercise(second,first,false);
    assert.deepEqual(vaults.get(first).load().turns,[{user:question,assistant:answer,source:'call'}]);
    assert.deepEqual(vaults.get(second).load().turns,[]);
    assert.deepEqual(refused,[]);
    console.log('PASS '+basename(browserPath)+' × 2: management → invitation → synthetic microphone → encrypted audio → mock reply → played → hangup. Memory UI and vault: one saved turn, none with retention off.');
  }finally{
    await browser?.close();
    await portal.close();
    await service.close({force:true});
  }
}

const parent=realpathSync.native(tmpdir()),root=mkdtempSync(join(parent,'dragonbot-web-call-'));
try{await run(root);}
catch(error){
  // Never print a one-time browser URL or session capability in a test log.
  console.error(String(error.stack||error).replace(/#[^\s"']+/g,'#[redacted]'));
  process.exitCode=1;
}finally{
  assert.equal(realpathSync.native(root),root);
  assert.equal(dirname(root),parent);
  assert.match(basename(root),/^dragonbot-web-call-[a-z0-9]+$/i);
  rmSync(root,{recursive:true,maxRetries:3});
}
