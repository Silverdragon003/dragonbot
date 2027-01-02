import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,webcrypto} from 'node:crypto';
import {mkdtempSync,readdirSync,rmdirSync,unlinkSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setImmediate as tick} from 'node:timers/promises';
import {createDialogue} from '../../apps/server/dialogue.mjs';
import {openVault} from '../../platform/storage/vault.mjs';
import {cameraMode,createCalls} from '../../apps/call/live.mjs';

test('desktop calls ignore legacy routing without rewriting it across camera changes and cold starts',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'astra-settings-')),key=randomBytes(32);
  t.after(()=>{
    for(const name of readdirSync(dir))if(/^memory-[a-f0-9]+\.enc$/.test(name))unlinkSync(join(dir,name));
    rmdirSync(dir);
  });
  let api,stats,failed=false;
  const messages=[];
  function start(owner){
    const bot=createDialogue({
      owner,openStorage:id=>{
        const store=openVault(dir,key,'demo',id);
        return {load:store.load,save:data=>{if(failed)throw Error('disk');store.save(data);}};
      },
      voiceFactory:hooks=>{api=hooks;return {stop(){},phase:'ready',invite:async()=>'https://example.invalid/'};},
      send:async(_,content)=>messages.push(content),ask:()=>assert.fail('no model call'),
      report:(_,data)=>{if(data?.callMode)stats=data;},recall:{mode:'local',prune(){},search:async()=>[]}
    });
    assert.equal(api.callDefaults().cameraMode,'off');
    assert.equal(bot.configure('cameraMode','on'),'unavailable');
    bot.ready();
    return bot;
  }
  const defaults={callMode:'live',cameraMode:'on'};
  const old=openVault(dir,key,'demo','first');
  let bot=start('first');
  assert.deepEqual(api.callDefaults(),defaults);
  assert.equal(stats.callMode,'live');assert.equal(stats.cameraMode,'on');
  for(const v of [null,undefined,false,true,0,NaN,{},['deep'],'live ','ON','auto','realtime','video']){
    for(const name of ['callMode','cameraMode'])assert.equal(bot.configure(name,v),'invalid');
  }
  for(const value of [null,{},1,'ON','video'])assert.equal(cameraMode(value),'off');
  assert.deepEqual(api.callDefaults(),defaults);
  assert.equal(bot.configure('autoRecord','video'),'ok');
  bot.disconnect();
  old.save({...old.load(),callMode:'deep'});
  bot=start('first');
  const callMode='live';
  for(const cameraMode of ['off','on','invite']){
    assert.equal(bot.configure('callMode',callMode),'invalid');
    assert.equal(bot.configure('cameraMode',cameraMode),'ok');
    assert.deepEqual(api.callDefaults(),{callMode,cameraMode});
    assert.equal(stats.cameraMode,cameraMode);assert.equal(stats.callMode,callMode);
    bot.disconnect();assert.equal(api.callDefaults().cameraMode,'off');
    bot=start('first');assert.deepEqual(api.callDefaults(),{callMode,cameraMode});
    assert.equal(api.recordingDefault(),'video');
    const ctx=await api.readContext();
    assert.ok(ctx&&!('cameraMode' in ctx)&&!('callMode' in ctx));
  }
  // A saved 'deep' choice must neither strand someone on a hidden route
  // nor be rewritten by an unrelated save in the shipping configuration.
  bot.disconnect();bot=start('first');
  assert.deepEqual(api.callDefaults(),{callMode:'live',cameraMode:'invite'});
  assert.equal(stats.callMode,'live');
  assert.equal(bot.configure('callMode','deep'),'invalid');
  assert.equal(bot.configure('inviteMinutes',22),'ok');
  bot.disconnect();bot=start('first');
  assert.deepEqual(api.callDefaults(),{callMode:'live',cameraMode:'invite'});
  assert.equal(old.load().callMode,'deep');
  assert.equal(messages.length,0);
  for(const [content,button] of [['/通话','语音接听'],['/视频通话','开视频接听']]){
    await bot.handle({kind:'c2c',messageId:content,author:{id:'first'},content,replyTarget:{scope:'c2c',targetId:'first',msgId:content}});
    await tick();
    assert.ok(messages.at(-1).includes(button));assert.doesNotMatch(messages.at(-1),/只接语音/);
  }
  bot.disconnect();bot=start('second');assert.deepEqual(api.callDefaults(),defaults);
  bot.disconnect();bot=start('first');
  failed=true;assert.equal(bot.configure('cameraMode','on'),'storage');
  assert.equal(api.callDefaults().cameraMode,'off');bot.disconnect();
  failed=false;bot=start('first');assert.equal(api.callDefaults().cameraMode,'invite');bot.disconnect();
});

const audio='v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=fingerprint:sha-256 F1:02\r\na=ice-ufrag:uFrG\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n';
const video=audio+'m=video 9 UDP/TLS/RTP/SAVPF 96\r\na=sendonly\r\na=rtpmap:96 H264/90000\r\n';
async function invite(t,{callDefaults,videoInvite=false,preferred,onConnect}={}){
  const connections=[];
  const calls=createCalls({key:'unused',callDefaults,readContext:async()=>({}),prewarm:true,
    expose:async({port})=>({origin:'http://127.0.0.1:'+port,stop(){}}),verify:async()=>{},
    available:()=>true,speech:()=>({ready:Promise.resolve({accelerated:true}),close(){}}),
    provider:async o=>{connections.push(o);onConnect?.();return {sdp:'answer',close(){}};}});
  t.after(()=>calls.stop());
  const {origin,hash}=new URL(await calls.invite({video:videoInvite,preferred}));
  const post=(name,body={})=>fetch(origin+'/api/'+name,{method:'POST',headers:{Origin:origin,
    'Content-Type':'application/json'},body:JSON.stringify({token:hash.slice(1),...body})});
  const check=await (await post('check')).json();
  assert.equal(connections.length,0);
  assert.equal(check.video,videoInvite);
  assert(!('callMode' in check||'cameraMode' in check||'realtime' in check));
  const connect=async body=>{
    const res=await post('session',{control:randomBytes(24).toString('hex'),mode:'native',sdp:video,...body});
    assert.equal(res.status,201);
    assert.equal(connections.length,1);
    const opts=connections[0];
    assert(!('autoCamera' in opts||'callMode' in opts||'cameraMode' in opts));
    return {opts,answer:await res.json()};
  };
  return {check,connect,calls};
}

for(const [mode,videoInvite,expected] of [
  [undefined,false,true],['on',true,true],['on',false,true],['invite',true,true],
  ['invite',false,false],['off',false,false],['off',true,false],['invalid',true,false],['error',true,false]
]){
  test('camera '+(mode??'default')+' with '+(videoInvite?'video':'plain')+' invitation',async t=>{
    const {check,connect}=await invite(t,{videoInvite,callDefaults:mode===undefined?undefined:()=>{
      if(mode==='error')throw Error('not available');
      return {cameraMode:mode,callMode:'deep'};
    }});
    assert.equal(check.autoCamera,expected);
    const {opts,answer}=await connect({autoCamera:true,remember:false});
    assert.equal(answer.autoCamera,expected?true:undefined);
    assert.equal(opts.hybrid,undefined);assert.equal(answer.realtime,undefined);
    assert.equal(opts.remember,false);
  });
}

for(const reason of ['changed before','changed during','new voice invitation','not requested','wrong type','no video track','changed after preview']){
  test('automatic camera start is cancelled when '+reason,async t=>{
    let setting=reason==='changed after preview'?'off':'invite';
    const {check,connect,calls}=await invite(t,{videoInvite:true,callDefaults:()=>({cameraMode:setting}),
      onConnect(){if(reason==='changed during')setting='off';}});
    assert.equal(check.autoCamera,setting==='invite');
    if(reason==='changed before')setting='off';
    if(reason==='changed after preview')setting='on';
    if(reason==='new voice invitation')await calls.invite({video:false});
    const {answer}=await connect({autoCamera:reason==='wrong type'?'true':reason==='not requested'?undefined:check.autoCamera,
      sdp:reason==='no video track'?audio:video});
    assert(!('autoCamera' in answer));
  });
}

for(const lang of ['ja','zh'])for(const route of ['live','deep']){
  test(lang+' is routed by the PC at answer time using '+route,async t=>{
    let callMode=route==='live'?'deep':'live';
    const {check,connect}=await invite(t,{preferred:lang,callDefaults:()=>({callMode})});
    assert.equal(check.preferred,lang);
    const pair=await webcrypto.subtle.generateKey({name:'ECDH',namedCurve:'P-256'},false,['deriveKey']);
    const pub=Buffer.from(await webcrypto.subtle.exportKey('raw',pair.publicKey)).toString('base64');
    callMode=route;
    const {answer,opts}=await connect({mode:lang,pub,callMode:route==='live'?'deep':'live',realtime:route!=='live'});
    assert.ok(opts.hybrid&&answer.pub);
    assert.equal(answer.realtime,route==='live');
    assert.equal(opts.hybrid.kind,route==='live'?'live-'+lang:undefined);
  });
}
