import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {existsSync,mkdtempSync,readFileSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename,dirname,join} from 'node:path';
import {createDialogue} from '../../apps/server/dialogue.mjs';
import {defaults} from '../../providers/realtime/call-options.mjs';
import {makeVoice,tuningDefaults} from '../../providers/realtime/native-voice.mjs';
import {nativeStudio} from '../../providers/realtime/native-studio.mjs';
import {readSelected} from '../../platform/imports.mjs';
import {initial} from '../../core/memory/memory.mjs';
import {createSettings} from '../../apps/server/settings.mjs';
import {createSupervisor} from '../../apps/server/supervisor.mjs';

const invalid={code:'invalid'},forbidden={code:'forbidden'},conflict={code:'conflict'};
const id='astra',phone={remote:true,deviceId:'one'},other={remote:true,deviceId:'two'};
const ticket='7'.repeat(48),localUrl='http://127.0.0.1:5200/#'+ticket,phoneUrl='https://test-app.trycloudflare.com/#'+ticket;
const matrix=['010','101','010'];
const stamp='8'.repeat(64);
function sample(){
  const stats={...defaults,chatSource:'api',callSource:'api',localAsr:false,callAvailable:true,webMode:'auto',searchEngine:'Exa',
    qqTtsJa:'@call',qqTtsZh:'@call',qqVoice:true,qqVoiceLanguage:'ja',qqVoiceResident:true,qqVoiceCaption:true,
    multiReply:true,proactive:true,browsePreference:true,autoRecord:'off',cameraMode:'on',voiceChoice:'marin',
    rvcModel:'m1',rvcIndex:'none',rvcPitch:0,rvcIndexRate:0,biliEnabled:true,biliComments:false,
    tokens:42,pin:'hidden-value',captionModel:'gpt-6-luna'};
  const menus={voice:{
    voices:[{id:'iro',name:'银龙',language:'ja',file:'hidden-value',sha256:'hidden-value',legacy:true,originalName:'hidden-old',
      voiceStyles:{ja:{dynamic:true,prompt:'hidden-style'}}},
      {id:'whale',name:'大肥鱼',language:'zh',ttsModels:{zh:'breeze-int4'},refText:'hidden-ref',file:'hidden-value'}],
    hiddenVoices:[{id:'old',name:'hidden-voice'}],voiceRevision:stamp,
    engines:{models:{'breeze-int4':true,irodori:true,custom:'hidden-value'},asr:true},rvc:{models:[{name:'RVC',id:'m1',file:'hidden-value'}]},
    captionModels:[{id:'gpt-6-luna',name:'Luna',translator:{key:'hidden-value'}}]},
    native:{choices:[{key:'marin',name:'Marin',id:'hidden-value'}],tuning:{...tuningDefaults,style:'hidden-native'}},
    phone:{mode:'fixed',port:5201,hostname:'calls.example.com',token:'hidden-value',hasToken:true},
    bili:{phase:'qr',matrix,name:'hidden-account',auth:'hidden-value'},
    connection:{phase:'idle'}};
  const status={stats,running:true,phase:'running',run:randomUUID(),call:{phase:'idle'}};
  const commands=[];
  const service={
    status:()=>status,menus:()=>menus,
    async command(target,item){
      commands.push(item);
      assert.equal(target,id);
      if(item.type==='preference')stats[item.name]=item.value;
      if(item.type==='call'){
        const desktop=item.action.startsWith('desktop-');
        menus.connection=item.action==='end'?{phase:'ended'}:
          {phase:'ready',desktop,expiresAt:Date.now()+10000,callRun:item.owner??randomUUID(),matrix,localUrl,phoneUrl};
        status.call={phase:menus.connection.phase,desktop};
      }
      return {result:'ok',file:'hidden-value',payload:'hidden-value'};
    }
  };
  return {service,status,stats,menus,commands,...createSettings({service})};
}

test('allowlisted projections omit paths, passwords, worker-only prompts and QR codes on untrusted surfaces',()=>{
  const {view,menus}=sample();
  const local=view(id),remote=view(id,phone);
  assert.doesNotMatch(JSON.stringify(local),/hidden-value|sha256|\.wav/);
  assert.doesNotMatch(JSON.stringify(remote),/hidden-|calls\.example|rvcModel|matrix|cameraMode|autoRecord/);
  assert.equal(local.voices[0].voiceStyles.ja.prompt,'hidden-style');
  assert.equal(local.voices[0].legacy,true);
  assert.equal(local.voices[0].originalName,'hidden-old');
  assert.equal(remote.voices[0].legacy,undefined);
  assert.equal(local.voices[1].refText,'hidden-ref');
  assert.equal(local.native.tuning.style,'hidden-native');
  assert.deepEqual(local.bili.matrix,matrix);
  assert.deepEqual(local.choices.ttsZh,[{id:'whale',name:'大肥鱼'}]);
  assert.equal(remote.choices.qqTtsJa[0].id,'@call');
  assert.equal(local.preferences.inviteMinutes,5);
  assert.equal(local.ranges.inviteMinutes.max,1440);
  menus.connection={phase:'ready',desktop:true,expiresAt:Date.now()+5000,localUrl,matrix,phoneUrl};
  assert.equal(view(id).call.localUrl,localUrl);
  assert.equal(view(id).call.matrix,undefined);
  assert.equal(view(id,phone).call.localUrl,undefined);
  menus.connection.localUrl='http://127.0.0.1:5200@evil.invalid/#'+ticket;
  assert.equal(view(id).call.localUrl,undefined);
});

test('settings are versioned per worker and partner, unaffected by counters, with mode-specific validation',async()=>{
  const {run,view,commands,stats,status}=sample();
  const {revision}=view(id);
  stats.tokens++;
  assert.equal(view(id).revision,revision);
  assert.notEqual(view('another').revision,revision);
  for(const [name,value] of [['callMinutes',61],['inviteMinutes',0],['sightIdle',1.2],['captionModel','other'],
    ['voiceChoice','wrong'],['ttsJa','whale'],['qqVoice',1],['callMode','deep'],['tokens',100],['__proto__',{}]])
    await assert.rejects(run(id,'preference',{name,value,revision}),invalid);
  assert.equal(commands.length,0);
  const result=await run(id,'preference',{name:'inviteMinutes',value:1440,revision});
  assert.equal(result.preferences.inviteMinutes,1440);
  assert.deepEqual(commands[0],{type:'preference',name:'inviteMinutes',value:1440});
  await assert.rejects(run(id,'preference',{name:'inviteMinutes',value:10,revision}),conflict);
  status.run=randomUUID();
  await assert.rejects(run(id,'preference',{name:'inviteMinutes',value:10,revision:result.revision}),conflict);
  stats.localAsr=true;
  stats.callSource='deepseek';
  const next=view(id);
  assert.deepEqual(next.choices.callSound.map(c=>c.id),['zh','ja']);
  assert.equal(next.choices.asrModel[1].disabled,true);
  assert.equal(next.preferences.captionModel,undefined);
  assert.equal(next.preferences.asrPauseMs,600);
  await assert.rejects(run(id,'preference',{name:'sightActive',value:2.55,revision:next.revision}),invalid);
  await assert.rejects(run(id,'preference',{name:'asrModel',value:next.choices.asrModel[1].id,revision:next.revision}),invalid);
  assert.equal((await run(id,'preference',{name:'sightActive',value:2.6,revision:next.revision})).result,'ok');
  stats.callSource='subscription';stats.localAsr=false;
  const relay=view(id);
  assert.equal(relay.preferences.sightActive,2.6);
  assert.equal(relay.preferences.voiceChoice,undefined);
  assert.equal(relay.preferences.asrModel,undefined);
  assert.deepEqual(relay.choices.callSound.map(c=>c.id),['zh','ja','native']);
});

test('remote grants cannot become desktop, login, camera, recording, disk or bulk export capabilities',async()=>{
  const {run,view,commands}=sample();
  for(const action of ['voiceEdit','voiceImport','audition','nativeVoice','avatarStudio','phoneTunnel','bili'])
    await assert.rejects(run(id,action,{},phone),forbidden);
  for(const action of ['desktop-pet','desktop-wake','desktop-voice','desktop-video'])
    await assert.rejects(run(id,'call',{action},phone),forbidden);
  for(const name of ['cameraMode','autoRecord','biliComments','rvcModel'])
    await assert.rejects(run(id,'preference',{name,value:true,revision:view(id,phone).revision},phone),forbidden);
  for(const action of ['import','export'])
    await assert.rejects(run(id,'memory',{action,step:'preview'},phone),forbidden);
  for(const ctx of [phone,{}]){
    for(const extra of [{file:'not-a-path'},{type:'export'},{kind:'memory'},{request:3},{owner:'another'}])
      await assert.rejects(run(id,'memory',{section:'notes',action:'list',...extra},ctx),invalid);
    await assert.rejects(run(id,'call',{action:'new',owner:'spoof'},ctx),invalid);
  }
  await assert.rejects(run(id,'voiceImport',{step:'preview',file:'unauthorized'}),invalid);
  await assert.rejects(run(id,'memory',{action:'import',step:'preview',format:'../bad',payload:'AAA='}),invalid);
  assert.deepEqual(commands,[]);
});

test('an invitation and its cancellation belong to the creating phone session and that call only',async()=>{
  const {run,view,status,menus,commands}=sample();
  await assert.rejects(run(id,'call',{action:'new'},{remote:true}),forbidden);
  const first=await run(id,'call',{action:'new'},phone);
  assert.deepEqual(first.matrix,matrix);assert.equal(first.phoneUrl,phoneUrl);assert.equal(first.localUrl,undefined);
  assert.equal(first.callRun,undefined);assert.equal(first.owned,true);
  assert.equal(view(id,other).call.matrix,undefined);
  assert.equal(view(id,other).call.phoneUrl,undefined);
  await assert.rejects(run(id,'call',{action:'end'},other),forbidden);
  await assert.rejects(run(id,'call',{action:'new'},other),{code:'busy'});
  for(const url of ['http://calls.example.com/#'+ticket,'https://user@calls.example.com/#'+ticket,
    'https://127.0.0.1/#'+ticket,'https://calls.example.com/#bad','https://calls.example.com/?q=#'+ticket]){
    menus.connection.phoneUrl=url;
    assert.equal(view(id,phone).call.phoneUrl,undefined);
  }
  menus.connection.phoneUrl='https://calls.example.com/call/'+('3'.repeat(16))+'/#'+ticket;
  assert.equal(view(id,phone).call.phoneUrl,menus.connection.phoneUrl);
  menus.connection.expiresAt=1;
  assert.equal(view(id,phone).call.phoneUrl,undefined);
  assert.equal(view(id,phone).call.matrix,undefined);
  assert.equal((await run(id,'call',{action:'end'},phone)).phase,'ended');
  assert.equal(commands[1].owner,commands[0].owner);
  await run(id,'call',{action:'new'},phone);
  menus.connection.callRun=randomUUID(); // A replacement initiated from QQ
  await assert.rejects(run(id,'call',{action:'end'},phone),forbidden);
  assert.equal(view(id,phone).call.matrix,undefined);
  menus.connection.callRun=commands.at(-1).owner;
  status.run=randomUUID();
  await assert.rejects(run(id,'call',{action:'end'},phone),forbidden);
  await run(id,'call',{action:'end'});
  assert.equal((await run(id,'call',{action:'desktop-video'})).localUrl,localUrl);
});

test('concurrent invites cannot replace a pending grant before the first worker status',async()=>{
  const {service,run,view}=sample();
  const launch=service.command,gate=Promise.withResolvers();
  service.command=async(...args)=>{await gate.promise;return launch(...args);};
  const owner=run(id,'call',{action:'new'},phone);
  await assert.rejects(run(id,'call',{action:'new'},other),{code:'busy'});
  gate.resolve();
  assert.equal((await owner).phoneUrl,phoneUrl);
  assert.equal(view(id,other).call.phoneUrl,undefined);
});

test('shared voice library mutations exclude competing writes even from a different companion',async()=>{
  const {service,run,view}=sample();
  const gate=Promise.withResolvers();
  service.command=()=>gate.promise;
  const edit={operation:'rename',voiceId:'iro',revision:stamp,name:'雪花'};
  const pending=run(id,'voiceEdit',edit);
  await assert.rejects(run('another','voiceEdit',edit),{code:'busy'});
  await assert.rejects(run('another','voiceImport',{step:'apply'}),{code:'busy'});
  await assert.rejects(run('another','preference',{name:'ttsJa',value:'iro',revision:view('another').revision}),{code:'busy'});
  gate.resolve({result:'storage'});
  assert.equal((await pending).result,'storage');
  service.command=async()=>({result:'ok'});
  assert.equal((await run('another','voiceEdit',edit)).result,'ok');
});

test('deleted voices stay out of local and remote settings, edits and auditions, even with an old worker menu',async()=>{
  const {menus,stats,commands,view,run}=sample();
  menus.voice.voices.push({id:'buried',name:'旧录音',hidden:true,language:'ja'});
  stats.ttsJa='buried';stats.qqTtsJa='old';
  for(const ctx of [{},phone]){
    const settings=view(id,ctx);
    assert.doesNotMatch(JSON.stringify(settings),/hiddenVoices|hidden-voice|buried|旧录音/);
    assert.equal(settings.preferences.ttsJa,'');
    assert.equal(settings.preferences.qqTtsJa,'');
    assert.deepEqual(settings.choices.ttsJa,[{id:'iro',name:'银龙'}]);
  }
  for(const voiceId of ['old','buried']){
    await assert.rejects(run(id,'voiceEdit',{voiceId,operation:'restore',revision:stamp}),invalid);
    await assert.rejects(run(id,'voiceEdit',{voiceId,operation:'remove',revision:stamp}),invalid);
    await assert.rejects(run(id,'audition',{voiceId,mode:'reference'}),invalid);
  }
  assert.deepEqual(commands,[]);
});

test('local tools use fixed message types, validate destinations and never pass raw worker results through',async()=>{
  const {service,run,menus,commands,view}=sample();
  menus.studio=localUrl;
  assert.deepEqual(await run(id,'avatarStudio'),{result:'ok',localUrl});
  menus.studio='https://other.example.com/#'+ticket;
  assert.equal((await run(id,'avatarStudio')).result,'unavailable');
  await assert.rejects(run(id,'bili',{action:'login',target:'prohibited'}),invalid);
  assert.equal((await run(id,'bili',{action:'login'})).bili.phase,'qr');
  assert.deepEqual(commands.at(-1),{type:'bili',action:'login'});
  const save={action:'save',mode:'fixed',port:5201,hostname:'calls.example.com',external:true};
  for(const change of [{hostname:'localhost'},{port:5200},{hostname:'https://calls.example.com/user'},{token:'x'}])
    await assert.rejects(run(id,'phoneTunnel',{...save,...change}),invalid);
  menus.phone.result='saved';
  const reply=await run(id,'phoneTunnel',{...save,revision:view(id).revision});
  assert.equal(reply.result,'saved');
  assert.equal(reply.phone.hasToken,true);
  assert.deepEqual(commands.at(-1),{type:'phoneTunnel',...save,token:''});
  assert.doesNotMatch(JSON.stringify(reply),/hidden-value/);
  const tuning={...tuningDefaults,gain:1,pitch:2};
  await assert.rejects(run(id,'nativeVoice',{action:'save',tuning:{...tuning,voiceId:'x'}}),invalid);
  await run(id,'nativeVoice',{action:'save',tuning,revision:view(id).revision});
  assert.deepEqual(commands.at(-1),{type:'nativeVoice',action:'save',tuning});
  await assert.rejects(run(id,'audition',{voiceId:'iro',language:'zh'}),invalid);
  await assert.rejects(run(id,'voiceEdit',{voiceId:'iro',operation:'rename',revision:stamp,name:'x',file:'no'}),invalid);
  await assert.rejects(run(id,'voiceEdit',{voiceId:'iro',operation:'update',revision:stamp,name:'x',
    ttsModels:{ja:'other'},language:'ja'}),invalid);
  const sound=syntheticWav().toString('base64');
  service.command=async()=>({result:'ok',sound,duration:1,secret:'hidden-value'});
  assert.deepEqual(await run(id,'audition',{language:'ja',voiceId:'iro'}),{result:'ok',sound,duration:1});
});

test('project voices are linked and removed through the existing studio without network or project-ID disclosure',async t=>{
  const {service,run,view,stats,menus}=sample();
  let disk=initial(Date.now()),request=0;
  const never=()=>assert.fail('no network, chat or audio requests permitted');
  const bot=createDialogue({report:(_name,event)=>Object.assign(stats,event),ask:never,send:never,
    voiceFactory:()=>({stop(){},phase:'idle'}),onNativeMenu:menu=>{menus.native=menu;},
    openStorage:()=>({load:()=>structuredClone(disk),save:d=>{disk=structuredClone(d);}}),
    recall:{mode:'fixture',prune(){},search:never}});
  bot.localReady();
  const studio=nativeStudio({dialogue:bot,calling:()=>false,previews:{busy:false,play:never,close(){}},
    design:(spec,key,signal)=>makeVoice(spec,key,signal,never)});
  t.after(()=>{studio.close();bot.disconnect();});
  service.command=async(target,item)=>{
    assert.equal(target,id);
    assert.equal(item.type,'nativeVoice');
    assert.ok(['link','remove'].includes(item.action));
    const out=await studio.handle({...item,request:++request});
    return {...out,record:disk.nativeLibrary?.[0],recovery:'voice_hidden000',file:'hidden-value'};
  };
  const action=params=>run(id,'nativeVoice',{confirmed:true,revision:view(id).revision,...params});
  const first={action:'link',name:'  夜空  ',voiceId:'voice_123456789'};
  const second={action:'link',name:'晨光',voiceId:'voice-QWERTY12345'};
  const linked=await action(first);
  assert.equal(linked.result,'ok');
  const a=view(id).preferences.voiceChoice;
  assert.match(a,/^v[a-f0-9]{16}$/);
  assert.equal(disk.nativeLibrary[0].id,first.voiceId);
  assert.deepEqual(linked.native.choices[0],{id:a,key:a,name:'夜空',group:'我的声线'});
  assert.doesNotMatch(JSON.stringify([linked,view(id),view(id,phone)]),/voice[_-]|hidden-value|recovery/);
  assert.equal((await action({...first,name:'改名'})).result,'duplicate');
  assert.equal((await action({...second,name:'夜空'})).result,'duplicate');
  assert.equal((await action(second)).result,'ok');
  const b=view(id).preferences.voiceChoice;
  assert.notEqual(a,b);
  assert.equal((await action({action:'remove',choice:a})).result,'ok');
  assert.equal(view(id).preferences.voiceChoice,b);
  assert.equal((await action({action:'remove',choice:b})).result,'ok');
  assert.equal(view(id).preferences.voiceChoice,'marin');
  assert.deepEqual(disk.nativeLibrary,[]);
});

test('project voice editing is local, confirmed, current, idle and limited to an active native API route',async()=>{
  const {service,run,view,status,stats,menus,commands}=sample();
  const choice='v0123456789abcdef',raw='voice_123456789';
  menus.native.choices.push({key:choice,name:'星空',group:'我的声线',id:raw},{key:raw,name:'bad key'},
    {key:'sugar',name:'bad '+raw},{key:'frost',name:'C:\\private\\file'});
  stats.voiceChoice=raw;
  assert.doesNotMatch(JSON.stringify([view(id),view(id,phone)]),/voice_123456789|bad key|private/);
  menus.native.choices[1].name='旧名称 '+raw;
  assert.equal(view(id).native.choices.find(v=>v.id===choice).name,'项目声线 2');
  assert.doesNotMatch(JSON.stringify([view(id),view(id,phone)]),/voice_123456789/);
  menus.native.choices[1].name='星空';
  stats.voiceChoice=choice;
  const revision=view(id).revision;
  const link={action:'link',revision,confirmed:true,name:'晨光',voiceId:raw};
  const remove={action:'remove',revision,confirmed:true,choice};
  for(const params of [link,remove]){
    await assert.rejects(run(id,'nativeVoice',params,phone),forbidden);
    await assert.rejects(run(id,'nativeVoice',{...params,revision:view('other').revision}),conflict);
    await assert.rejects(run(id,'nativeVoice',{...params,confirmed:false}),invalid);
    await assert.rejects(run(id,'nativeVoice',{...params,confirmed:undefined}),invalid);
    await assert.rejects(run(id,'nativeVoice',{...params,prompt:'not allowed'}),invalid);
    status.call=menus.connection={phase:'active'};
    await assert.rejects(run(id,'nativeVoice',params),{code:'calling'});
    status.call=menus.connection={phase:'idle'};
  }
  for(const patch of [{voiceId:'bad'},{voiceId:''},{name:''},{name:'C:\\private'},{name:raw},
    {action:'preview'},{action:'detail'},{action:'create'},{action:'cancel'},{type:'call'}])
    await assert.rejects(run(id,'nativeVoice',{...link,...patch}),invalid);
  for(const key of [raw,'marin','silver','sugar','frost'])
    await assert.rejects(run(id,'nativeVoice',{...remove,choice:key}),invalid);
  await assert.rejects(run(id,'nativeVoice',{...remove,choice:'v1111111111111111'}),conflict);
  for(const [obj,patch] of [[status,{offline:true}],[status,{running:false}],[stats,{callAvailable:false}],
    [stats,{localAsr:true}],[stats,{callSource:'subscription'}],[stats,{callSource:'custom'}]]){
    const original={...obj};
    Object.assign(obj,patch);
    for(const params of [link,remove])
      await assert.rejects(run(id,'nativeVoice',{...params,revision:view(id).revision}),{code:'unavailable'});
    Object.assign(obj,original);status.offline=false;
  }
  const stale=createSettings({service,profiles:{get:()=>({enabled:true,callSource:'subscription',hasOpenAI:true})}});
  await assert.rejects(stale.run(id,'nativeVoice',{...link,revision:stale.view(id).revision}),{code:'unavailable'});
  menus.native.choices[1].name='已变更';
  await assert.rejects(run(id,'nativeVoice',remove),conflict);
  assert.deepEqual(commands,[]);
  const gate=Promise.withResolvers(),now=view(id).revision;
  service.command=()=>gate.promise;
  const pending=run(id,'nativeVoice',{...link,revision:now});
  await assert.rejects(run(id,'nativeVoice',{...remove,revision:now}),{code:'busy'});
  gate.resolve({result:'ok'});
  await pending;
  await assert.rejects(run(id,'nativeVoice',{...remove,revision:now}),conflict);
  service.command=async()=>({result:'changed'});
  await assert.rejects(run(id,'nativeVoice',{...remove,revision:view(id).revision}),conflict);
});

test('local forms reject stale revisions even when only the hidden tunnel token changed',async()=>{
  const {run,view,menus,status,commands}=sample();
  menus.phone.external=false;
  const token=Buffer.from(JSON.stringify({a:'test',s:'AA==',t:randomUUID()})).toString('base64');
  const save={action:'save',mode:'fixed',port:5201,hostname:'calls.example.com',external:false,token};
  const clear={action:'clear'},native={action:'save',tuning:{...tuningDefaults,pitch:1}};
  const revision=view(id).revision,remote=view(id,phone).revision;
  for(const [name,params] of [['phoneTunnel',save],['phoneTunnel',clear],['nativeVoice',native]]){
    await assert.rejects(run(id,name,params),conflict);
    await assert.rejects(run(id,name,{...params,revision:view('different').revision}),conflict);
    await assert.rejects(run(id,name,{...params,revision:remote}),conflict);
  }
  assert.deepEqual(commands,[]);
  menus.phone.result='tested';
  assert.equal((await run(id,'phoneTunnel',{action:'test'})).result,'tested');
  assert.equal(view(id).revision,revision);
  menus.phone.result='saved';
  const saved=await run(id,'phoneTunnel',{...save,revision});
  assert.equal(saved.result,'saved');
  assert.ok(!JSON.stringify([saved,view(id)]).includes(token));
  assert.equal(view(id,phone).revision,remote);
  const next=view(id).revision;
  assert.notEqual(next,revision);
  assert.deepEqual(commands.at(-1),{type:'phoneTunnel',...save});
  await assert.rejects(run(id,'phoneTunnel',{...save,revision}),conflict);
  await assert.rejects(run(id,'phoneTunnel',{...clear,revision}),conflict);
  await assert.rejects(run(id,'nativeVoice',{...native,revision}),conflict);
  assert.equal(commands.length,2);
  menus.phone.result='cleared';
  assert.equal((await run(id,'phoneTunnel',{...clear,revision:next})).result,'cleared');
  assert.deepEqual(commands.at(-1),{type:'phoneTunnel',action:'clear'});
  await assert.rejects(run(id,'phoneTunnel',{...save,revision:next}),conflict);
  const before=view(id).revision;
  assert.equal((await run(id,'nativeVoice',{...native,revision:before})).result,'ok');
  await assert.rejects(run(id,'nativeVoice',{...native,revision:before}),conflict);
  const edited=view(id).revision;
  menus.native.tuning.pitch=2;
  await assert.rejects(run(id,'nativeVoice',{...native,revision:edited}),conflict);
  const latest=view(id).revision;
  menus.phone.port++;
  await assert.rejects(run(id,'phoneTunnel',{...clear,revision:latest}),conflict);
  const previousWorker=view(id).revision;
  status.run=randomUUID();
  await assert.rejects(run(id,'nativeVoice',{...native,revision:previousWorker}),conflict);
  assert.equal(commands.length,4);
});

test('local editors serialize writes with preferences and release the lock on failure',async()=>{
  const {run,view,menus,service}=sample(),gate=Promise.withResolvers();
  const revision=view(id).revision;
  const clear={action:'clear',revision},native={action:'save',tuning:tuningDefaults,revision};
  const original=service.command;
  service.command=()=>gate.promise;
  const pending=run(id,'phoneTunnel',clear);
  await assert.rejects(run(id,'nativeVoice',native),{code:'busy'});
  await assert.rejects(run(id,'phoneTunnel',clear),{code:'busy'});
  await assert.rejects(run(id,'preference',{name:'inviteMinutes',value:10,revision}),{code:'busy'});
  gate.reject(new Error('temporary'));
  await assert.rejects(pending,/temporary/);
  service.command=original;
  menus.phone.result='storage';
  assert.equal((await run(id,'phoneTunnel',clear)).result,'storage');
  assert.equal(view(id).revision,revision);
  assert.equal((await run(id,'nativeVoice',native)).result,'ok');
});

test('follow-up numbers survive sorting, completion and failed writes without enabling outreach',async t=>{
  const ms=Date.UTC(2027,1,2),hour=3600000;
  let disk={...initial(ms),enabled:false,followSeq:6,
    followUps:[{id:6,topic:'一起看流星',createdAt:ms,at:ms+48*hour}]},fail=false;
  const bot=createDialogue({now:()=>ms,send:()=>assert.fail('must stay local'),report(){},
    openStorage:()=>({load:()=>structuredClone(disk),save:d=>{
      if(fail)throw Error('storage unavailable');
      disk=structuredClone(d);
    }})});
  bot.localReady();
  t.after(()=>bot.disconnect());
  const controller=createSettings({service:{command:(_,p)=>bot.editMemory(p)}});
  const edit=(action,options={})=>controller.run(id,'memory',{section:'followUps',action,...options},phone);
  const {revision,items}=await edit('list');
  assert.deepEqual(items,[{id:'6',text:'一起看流星',at:ms+48*hour}]);
  for(const [text,at] of [['已经过期',ms-48*hour],['无效时间',1.2],['密码是0000000',ms]])
    assert.equal((await edit('add',{revision,text,at})).result,'invalid');
  assert.equal((await edit('add',{revision,text:'一起 看流星。',at:ms})).result,'duplicate');
  const added=await edit('add',{revision,text:'明天开箱',at:ms+24*hour});
  assert.deepEqual(added.items.map(r=>r.id),['7','6']);
  assert.equal(added.selected,'7');
  assert.equal((await edit('delete',{id:'6',revision})).result,'conflict');
  const update={id:'7',revision:added.revision,text:'周末开箱',at:ms+60*hour};
  fail=true;
  assert.equal((await edit('save',update)).result,'storage');
  assert.deepEqual(await edit('list'),{...added,selected:''});
  fail=false;
  const saved=await edit('save',update);
  assert.deepEqual(saved.items.map(r=>r.id),['6','7']);
  assert.equal(saved.items[1].text,update.text);
  assert.equal((await edit('list',{query:'周末'})).filtered,1);
  assert.deepEqual((await edit('complete',{id:'7',revision:saved.revision})).items,items);
  assert.equal(disk.followSeq,7);
  assert.equal(disk.enabled,false);
  assert.deepEqual(disk.followUps.map(f=>f.id),[6]);
});

test('worker checks the invitation identity again after QQ replaces a call',async t=>{
  const voice={phase:'idle',get busy(){return !!this.inviteSignal;},
    async invite(){this.inviteSignal=new AbortController().signal;this.phase='ready';},
    stop(){this.inviteSignal=undefined;this.phase='idle';}};
  const bot=createDialogue({send:()=>assert.fail('must stay local'),report(){},voiceFactory:()=>voice,
    openStorage:()=>({load(){},save(){}})});
  bot.localReady();t.after(()=>bot.disconnect());
  const owner=randomUUID();
  assert.equal(await bot.localCall('new',owner),true);
  assert.equal(await bot.localCall('end',randomUUID()),false);
  assert.equal(voice.busy,true);
  voice.stop();
  await voice.invite(); // No remote ticket for a replacement initiated by QQ.
  assert.equal(await bot.localCall('end',owner),false);
  assert.equal(await bot.localCall('new',owner),false);
  assert.equal(voice.busy,true);
  assert.equal(await bot.localCall('end'),true);
  assert.equal(await bot.localCall('new',owner),true);
  assert.equal(await bot.localCall('end',owner),true);
  assert.equal(voice.busy,false);
});

function syntheticWav(){
  const b=Buffer.alloc(16044);
  b.write('RIFF');b.writeUInt32LE(b.length-8,4);b.write('WAVEfmt ',8);
  b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);
  b.writeUInt32LE(8000,24);b.writeUInt32LE(16000,28);b.writeUInt16LE(2,32);b.writeUInt16LE(16,34);
  b.write('data',36);b.writeUInt32LE(16000,40);
  return b;
}

test('an offline managed worker receives encrypted uploads, persists settings and offers scoped exports',async t=>{
  const parent=realpathSync.native(tmpdir()),root=mkdtempSync(join(parent,'dragonbot-settings-'));
  t.after(()=>{
    assert.equal(realpathSync.native(root),root);
    assert.equal(dirname(root),parent);
    assert.match(basename(root),/^dragonbot-settings-[a-z0-9]+$/i);
    rmSync(root,{recursive:true,maxRetries:3});
  });
  const profile={id,name:'示例',enabled:true};
  const env={SystemRoot:process.env.SystemRoot,windir:process.env.SystemRoot,TEMP:parent,TMP:parent,TMPDIR:parent,
    APPDATA:root,LOCALAPPDATA:root,HOME:root,USERPROFILE:root};
  const profiles={get:()=>profile,list:()=>[profile],worker:()=>({profile,memoryKey:Buffer.alloc(32,8).toString('base64')})};
  const worker=createSupervisor({profiles,root,localRoot:join(root,'local'),offline:true,env});
  const paths=[];
  const service={...worker,async command(target,msg,options){
    if(msg.file){
      const file=msg.file;
      const path=join(parent,'dragonbot-upload-'+file.id,'content.bin');
      paths.push(path);
      const content=readFileSync(path);
      assert.equal(content.includes('灯塔'),false);
      assert.equal(content.includes('WAVEfmt '),false);
      assert.throws(()=>readSelected(file,[file.extension],4194304)); // The browser host is not a managed child.
      const badTag=(file.tag[0]==='0'?'1':'0')+file.tag.slice(1);
      assert.equal((await worker.command(target,{...msg,file:{...file,tag:badTag}})).result,'file');
    }
    return worker.command(target,msg,options);
  }};
  const {view,run}=createSettings({root,service});
  try{
    await worker.start(id);
    const prefs=await run(id,'preference',{name:'inviteMinutes',value:67,revision:view(id).revision});
    assert.equal(prefs.result,'ok');
    assert.equal(prefs.preferences.inviteMinutes,67);
    const notes=[{text:'周末去看灯塔',pinned:true}];
    const payload=Buffer.from(JSON.stringify({version:2,notes})).toString('base64');
    const prepare=await run(id,'memory',{action:'import',step:'preview',payload});
    assert.equal(prepare.result,'preview');
    assert.equal(prepare.counts.notes,1);
    const apply={action:'import',step:'apply',payload,revision:prepare.revision};
    const changed=Buffer.from(JSON.stringify({version:2,notes},null,2)).toString('base64');
    assert.equal((await run(id,'memory',{...apply,payload:changed})).result,'conflict');
    assert.equal((await run(id,'memory',apply)).result,'ok');
    const check=await run(id,'memory',{action:'export',step:'preview'});
    assert.equal(check.payload,undefined);
    assert.equal(check.counts.notes,1);
    const exported=await run(id,'memory',{action:'export',step:'apply',revision:check.revision,sections:['notes']});
    assert.equal(exported.result,'ok');
    assert.deepEqual(JSON.parse(Buffer.from(exported.payload,'base64')).notes,notes);
    const audio=syntheticWav().toString('base64');
    const wav=await run(id,'voiceImport',{step:'preview',payload:audio});
    assert.equal(wav.result,'preview');
    assert.equal(wav.info.seconds,1);
    const imported=await run(id,'voiceImport',{step:'apply',revision:wav.revision,payload:audio,name:'测试声线',
      language:'ja',ttsModels:{ja:'irodori'}});
    assert.equal(imported.result,'ok');
    const edit={operation:'rename',voiceId:imported.id,revision:view(id).voiceRevision,name:'新名字'};
    assert.equal((await run(id,'voiceEdit',edit)).result,'ok');
    await assert.rejects(run(id,'voiceEdit',edit),conflict);
    await worker.stop(id);
    await worker.start(id);
    const restored=view(id);
    assert.equal(restored.preferences.inviteMinutes,67);
    assert.equal(restored.voices.find(v=>v.id===imported.id)?.name,'新名字');
    assert.deepEqual((await run(id,'memory',{section:'notes',action:'list'},phone)).items,[{id:'1',...notes[0]}]);
    const remove=await run(id,'voiceEdit',{operation:'remove',voiceId:imported.id,revision:restored.voiceRevision});
    assert.equal(remove.result,'ok');
    assert.equal(remove.voices.some(v=>v.id===imported.id),false);
    assert.equal(paths.length,5);
  }finally{
    await worker.close({force:true});
    for(const file of paths)assert.equal(existsSync(dirname(file)),false);
  }
});
