import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {linkSync,mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename,dirname,join} from 'node:path';
import {setImmediate as tick} from 'node:timers/promises';
import {createAuditions} from '../../apps/server/audition.mjs';
import {createSettings} from '../../apps/server/settings.mjs';
import {createManagement} from '../../apps/server/management.mjs';
import {createSupervisor} from '../../apps/server/supervisor.mjs';
import {tuningDefaults} from '../../providers/realtime/native-voice.mjs';
import {wav} from '../../providers/realtime/native-preview.mjs';
import {parseWav} from '../../providers/tts/voice-import.mjs';
import {validCommand,workerVersion as v} from '../../sdk/worker.mjs';

const id='astra',peer='1'.repeat(32),local={remote:false,id:'one'},other={remote:false,id:'two'};
const remote={remote:true,id:'phone',grants:{[id]:['read','edit','call']}};
const line={voiceId:'iro',language:'ja'},native={voiceId:'marin',mode:'native'};
const fixtureAudio=(value=1,rate=24000)=>Buffer.from(wav(Buffer.alloc(rate*2,value),rate).sound,'base64');

function fixture(t){
  const parent=realpathSync.native(tmpdir()),root=mkdtempSync(join(parent,'dragonbot-audition-'));
  t.after(()=>{
    assert.equal(dirname(root),parent);
    assert.match(basename(root),/^dragonbot-audition-[a-z0-9]+$/i);
    assert.equal(realpathSync.native(root),root);
    rmSync(root,{recursive:true,maxRetries:3});
  });
  const localRoot=join(root,'local'),assets=join(localRoot,'assets');
  mkdirSync(assets,{recursive:true});
  const asset=key=>join(assets,'voice-'+key+'.wav');
  const sample=Buffer.concat([fixtureAudio(),Buffer.from('LIST\x0c\0\0\0private-path')]);
  sample.writeUInt32LE(sample.length-8,4);
  writeFileSync(asset('marin'),sample);
  return {root,localRoot,asset};
}

test('an offline worker serves only the selected local native sample and visible verified library IDs',async t=>{
  const {root,localRoot,asset}=fixture(t);
  const profile={id,name:'离线样例',enabled:true};
  const profiles={list:()=>[profile],get:()=>profile,worker:()=>({profile,memoryKey:Buffer.alloc(32,5).toString('base64')})};
  const env={SystemRoot:process.env.SystemRoot,windir:process.env.SystemRoot,HOME:root,USERPROFILE:root,
    TEMP:tmpdir(),TMP:tmpdir(),TMPDIR:tmpdir(),LOCALAPPDATA:root,APPDATA:root};
  const service=createSupervisor({profiles,root,localRoot,offline:true,env,speech:()=>assert.fail('unexpected speech host')});
  const {view,run}=createSettings({service,root,localRoot,offline:true});
  const play=p=>run(id,'audition',{trialId:randomUUID(),...p});
  try{
    await service.start(id);
    const state=view(id);
    assert.equal(state.preferences.voiceChoice,'marin');
    assert.equal(state.native.choices.find(v=>v.id==='marin').hasSample,true);
    assert.equal(state.choices.voiceChoice.find(v=>v.id==='marin').hasSample,true);
    assert.doesNotMatch(JSON.stringify(view(id,{remote:true})),/hasSample/);
    const abort=new AbortController();
    const cancelled=service.command(id,{type:'audition',...native},{signal:abort.signal});
    abort.abort();
    await assert.rejects(cancelled,{code:'cancelled'});
    const audio=await play(native);
    assert.deepEqual(audio,{result:'ok',duration:1000,sound:fixtureAudio().toString('base64')});
    await assert.rejects(play({...native,voiceId:'harema'}),{code:'noVoice'});
    await assert.rejects(play({...native,file:asset('marin')}),{code:'invalid'});
    await assert.rejects(play({...native,voiceId:'../marin'}),{code:'invalid'});
    await assert.rejects(play({...native,confirmed:true,text:'不发送台词'}),{code:'invalid'});
    await assert.rejects(service.command(id,{type:'audition',...line}),{code:'unavailable'});
    await assert.rejects(service.command(id,{type:'audition',...native,mode:'vc'}),{code:'unavailable'});
    writeFileSync(asset('marin'),fixtureAudio(2));
    assert.deepEqual(await play(native),{result:'noVoice'});

    const payload=fixtureAudio(3,48000).toString('base64');
    const preview=await run(id,'voiceImport',{step:'preview',payload});
    const clip=await run(id,'voiceImport',{step:'apply',payload,revision:preview.revision,
      name:'离线问候',language:'ja',ttsModels:{ja:'irodori'}});
    const reference={voiceId:clip.id,mode:'reference'};
    assert.deepEqual(await play(reference),{result:'ok',sound:payload,duration:1000});
    await assert.rejects(play({...reference,language:'ja'}),{code:'invalid'});
    await assert.rejects(play({...reference,voiceId:'unknown'}),{code:'invalid'});
    await assert.rejects(play({...line,voiceId:clip.id}),{code:'unavailable'});
    writeFileSync(join(root,'references',clip.id+'.wav'),fixtureAudio(4,48000));
    assert.deepEqual(await play(reference),{result:'noVoice'});
    const large=wav(Buffer.alloc(96000*56,5),48000).sound;
    const before=await run(id,'voiceImport',{step:'preview',payload:large});
    const long=await run(id,'voiceImport',{step:'apply',payload:large,revision:before.revision,
      name:'较长的参考音',language:'ja',ttsModels:{ja:'irodori'}});
    const segment=await play({voiceId:long.id,mode:'reference'});
    const bytes=Buffer.from(segment.sound,'base64');
    assert.equal(bytes.length,5*1024*1024);
    assert.equal(segment.duration,Math.ceil(parseWav(bytes).info.seconds*1000));
    assert.equal(await service.activity(id),'idle');
    assert.doesNotMatch(JSON.stringify([state,audio,service.list()]),/\.wav|sha256|dragonbot-audition-|voice-marin/);
  }finally{await service.close({force:true});}
});

test('sample validation, saved gain, RVC selection, conversion cancellation and call priority stay local',async t=>{
  const {localRoot,asset}=fixture(t);
  writeFileSync(asset('alloy'),fixtureAudio(2,48000));
  writeFileSync(asset('v0123456789abcdef'),fixtureAudio());
  writeFileSync(asset('ash'),Buffer.from('invalid wav'));
  writeFileSync(asset('echo'),fixtureAudio());
  linkSync(asset('echo'),asset('sage'));
  const selection={weights:'private.pth',pitch:4,index:'private.index',rate:14};
  let busy=false,enabled=true;
  const calls=[];
  const trials=createAuditions({localRoot,calling:()=>busy,nativeSetup:()=>({choice:'marin',selection,
    context:{nativeTuning:{...tuningDefaults,gain:6}}}),available:()=>enabled,
    convert(pcm,options,signal){
      assert.equal(options,selection);
      assert.equal(pcm.readInt16LE(0),Math.round(257*10**.3));
      const task=Promise.withResolvers();
      calls.push({...task,signal});
      return task.promise;
    }});
  const keys=['marin','alloy','ash','sage','v0123456789abcdef','../marin'];
  const menu=trials.menu({choices:keys.map(key=>({key}))});
  assert.deepEqual(menu.choices.filter(v=>v.hasSample).map(v=>v.key),['marin']);
  assert.doesNotMatch(JSON.stringify(menu),/private|\.wav|sha256|hash/);
  const converted={voiceId:'marin',mode:'vc'};
  enabled=false;
  assert.equal((await trials.play({...converted,request:1})).result,'noModel');
  enabled=true;
  const old=trials.play({...converted,request:2});
  trials.cancel(1);
  assert.equal(calls[0].signal.aborted,false);
  assert.equal((await trials.play({...native,request:3})).result,'busy');
  trials.cancel(2);
  assert.equal(calls[0].signal.aborted,true);
  assert.equal((await old).result,'cancelled');
  const current=trials.play({...converted,request:4});
  calls[0].resolve(Buffer.alloc(96000,1));
  trials.cancel(2);
  assert.equal(calls[1].signal.aborted,false);
  calls[1].resolve(Buffer.alloc(96000,2));
  const reply=await current;
  assert.deepEqual(reply,{result:'ok',duration:1000,sound:fixtureAudio(2,48000).toString('base64')});
  const prior=trials.play({...converted,request:5});
  busy=true;trials.cancel();
  assert.equal((await prior).result,'cancelled');
  assert.equal(calls[2].signal.aborted,true);
  assert.equal((await trials.play({...native,request:6})).result,'calling');
});

test('a cancelled shared greeting does not await warmup or release a newer greeting',async()=>{
  let stops=0;
  const gates=[];
  const trials=createAuditions({calling:()=>false,speaker:{
    audition(lang,id){
      assert.deepEqual([lang,id],['ja','iro']);
      const task=Promise.withResolvers();gates.push(task);
      return task.promise;
    },
    cancelAudition(){stops++;}
  }});
  const one=trials.play({...line,request:1});
  trials.cancel(1);
  const two=trials.play({...line,request:2});
  assert.deepEqual(await one,{result:'cancelled'});
  gates[0].resolve({result:'ok',sound:'stale'});
  trials.cancel(1);
  assert.equal(stops,1);
  assert.equal((await trials.play({...line,request:3})).result,'busy');
  gates[1].resolve({result:'ok',sound:'current'});
  assert.deepEqual(await two,{result:'ok',sound:'current'});
});

test('worker accepts bounded ID-only playback and sequence-scoped cancellation',()=>{
  const request={v,type:'audition',request:3};
  assert.ok(validCommand({...request,...line}));
  for(const mode of ['reference','native','vc'])assert.ok(validCommand({...request,mode,voiceId:'marin'}));
  for(const extra of [{mode:'unknown'},{mode:'native',language:'ja'},{mode:'native',voiceId:'../marin'},
    {mode:'vc',path:'../private.wav'},{mode:'native',text:'not a script'},{mode:'vc',confirmed:true}])
    assert.equal(validCommand({...request,voiceId:'marin',...extra}),false);
  assert.ok(validCommand({v,type:'audition',cancel:true,target:3}));
  assert.equal(validCommand({v,type:'audition',cancel:true,target:0}),false);
});

test('management isolates trials by device and companion, permits preference changes and calls and cancels on close',async t=>{
  const jobs=[],state={phase:'running',running:true,call:{phase:'idle'},stats:{voiceChoice:'marin',callSource:'api',localAsr:false}};
  const service={
    status:()=>state,menus:()=>({voice:{voices:[{id:'iro',name:'demo',language:'ja'}]},native:{choices:[{key:'marin',name:'Marin',hasSample:true}]}}),
    async command(id,item,options){
      if(item.type==='call'||item.type==='preference')return {result:'ok'};
      assert.deepEqual(item,{type:'audition',...line});
      const task=Promise.withResolvers(),{signal}=options;
      signal.addEventListener('abort',()=>task.resolve({result:'cancelled'}),{once:true});
      jobs.push({id,signal,...task});
      return task.promise;
    }
  };
  const host={service,profiles:{get:id=>({id})},draining:()=>false};
  const settings=createSettings(host),api=createManagement(host,{settings,connections:{close(){},busy:()=>false}});
  t.after(()=>api.close());
  const command=async(params,target=id,session=local,action='audition')=>
    (await api.request({method:'POST',path:'/v1/companions/'+target+'/commands',session,body:{action,params,requestId:randomUUID()}})).data;
  async function get(op,session=local){
    await tick();
    return (await api.request({method:'GET',path:'/v1/operations/'+op.id,session})).data;
  }
  const trialId=randomUUID(),start={...line,trialId},cancel={cancel:true,trialId};
  for(const p of [start,native,cancel,{mode:'reference',voiceId:'iro'},{...native,mode:'vc'}]){
    await assert.rejects(command(p,id,remote),{code:'forbidden'});
    await assert.rejects(settings.run(id,'audition',p,remote),{code:'forbidden'});
  }
  const first=await command(start),second=await command(start,peer);
  assert.equal((await get(await command({...start,trialId:randomUUID()}))).error,'busy');
  assert.equal((await get(await command(cancel,id,other),other)).status,'done');
  assert.equal((await get(await command({...cancel,trialId:randomUUID()}))).status,'done');
  assert.equal((await get(await command({cancel:true}))).error,'invalid');
  assert.equal((await get(await command({name:'voiceChoice',value:'marin',revision:settings.view(id).revision},
    id,local,'preference'))).status,'done');
  assert.deepEqual(jobs.map(j=>j.signal.aborted),[false,false]);
  assert.equal((await get(await command(cancel))).status,'done');
  assert.equal((await get(first)).error,'cancelled');
  assert.equal((await get(second)).status,'running');
  const third=await command({...start,trialId:randomUUID()});
  await command(cancel);
  assert.deepEqual(jobs.map(j=>j.signal.aborted),[true,false,false]);
  const call=await command({action:'new'},id,local,'call');
  assert.equal((await get(call)).status,'done');
  assert.equal((await get(third)).error,'cancelled');
  assert.deepEqual(jobs.map(j=>j.signal.aborted),[true,false,true]);
  const early=randomUUID();
  await command({cancel:true,trialId:early});
  assert.equal((await get(await command({...line,trialId:early}))).error,'cancelled');
  await api.close();
  assert.ok(jobs.every(job=>job.signal.aborted));
});
