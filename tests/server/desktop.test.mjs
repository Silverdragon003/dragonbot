import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {existsSync,mkdtempSync,readFileSync,realpathSync,rmSync,unlinkSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createDialogue} from '../../apps/server/dialogue.mjs';
import {createControlClient,openControl} from '../../apps/server/control.mjs';
import {createDesktopControl} from '../../apps/server/desktop.mjs';
import {createSettings} from '../../apps/server/settings.mjs';
import {openProfiles} from '../../apps/server/profiles.mjs';
import {createSupervisor} from '../../apps/server/supervisor.mjs';

const now=Date.now();
const url='http://127.0.0.1:5200/#'+'a'.repeat(48);
const starting={phase:'opening',desktop:true,video:false,pet:true};
const mobile={phase:'opening',phoneUrl:'https://example.invalid/#'+'f'.repeat(48)};
const state={action:'desktop-state'};
const launch=(id='astra',wake=false,owner=randomUUID())=>({action:'desktop-call',id,owner,wake});
const end=(id,{owner,run})=>({action:'desktop-end',id,owner,run});
const save=(id,patch,revision)=>({action:'desktop-save',id,patch,revision});
const record=(rows,extra)=>({version:1,pets:rows,...extra});
const forbidden=/private-data|private-key|private-host|127\.0\.0\.1:5200|https:\/\//;
const check=value=>assert.doesNotMatch(JSON.stringify(value),forbidden);

// The only transport is a temporary local control pipe. No real worker,
// account, DPAPI record, microphone or HTTP service is involved.
async function fixture(t){
  const root=mkdtempSync(join(realpathSync.native(tmpdir()),'dragonbot-desktop-'));
  const path=join(root,'desktop-pets.dpapi'),localRoot=join(root,'fake-local');
  const vault=new Map(),hooks={},slots=new Map(),sent=[];
  let service,controller,listener,client,opens=0;
  t.after(async()=>{
    client?.close();
    await listener?.close();await controller?.close();await service?.close({force:true});
    assert.equal(realpathSync.native(root),root);
    rmSync(root,{recursive:true,maxRetries:4,retryDelay:40});
  });
  const protection={
    seal(plain){
      const key=randomBytes(32);
      vault.set(key.toString('hex'),Buffer.from(plain));
      hooks.onSeal?.();
      return key;
    },
    open(bytes){opens++;return Buffer.from(vault.get(bytes.toString('hex')));}
  };
  const encode=data=>protection.seal(Buffer.from(JSON.stringify(data)));
  const write=data=>writeFileSync(path,encode(data),{mode:0o600});
  const read=()=>JSON.parse(protection.open(readFileSync(path)));
  const profiles=openProfiles({root,localRoot,env:{},create:true,protection});
  const [,fish]=profiles.list(),whale=fish.id;
  profiles.setKey('astra','openai','private-key-astra');
  profiles.setKey(whale,'deepseek','private-key-fish');
  function bridge(_,config,emit){
    const {id}=config.profile,done=Promise.withResolvers();
    let owner;
    const live=fields=>{
      if(fields.phase==='opening')owner=fields.callRun;
      emit({type:'liveStatus',...fields});
    };
    const stats=(callAvailable=true,asr=true)=>{
      emit({type:'callMenu',engines:{asr},voices:[{refText:'private-data'}]});
      emit({type:'phoneTunnel',hostname:'private-host'});
      emit({qqState:'unbound',calls:0,callAvailable});
    };
    slots.set(id,{live,stats});
    const ready=Promise.resolve().then(()=>{stats();emit({type:'workerReady'});});
    async function request(message){
      if(['activity','retire'].includes(message.type))return {result:'idle'};
      assert.equal(message.type,'call');
      sent.push({id,...message});
      if(message.action==='end'){
        await hooks.beforeEnd?.(id);
        if(owner!==message.owner)return {result:'unavailable'};
        owner=undefined;live({phase:'ended'});return {result:'ok'};
      }
      assert.ok(['desktop-wake','desktop-pet','desktop-voice','desktop-video'].includes(message.action));
      const call={desktop:true,video:message.action==='desktop-video',
        ...(message.action==='desktop-wake'?{wake:true}:message.action==='desktop-pet'?{pet:true}:{})};
      await hooks.beforeOpen?.(id);
      live({phase:'opening',...call,callRun:message.owner});
      live({phase:'ready',...call,localUrl:url,expiresAt:now+60000,...hooks.ready});
      await hooks.afterOpen?.(id);
      return {result:'ok'};
    }
    return {ready,request,end:async()=>done.resolve(),exit:done.promise};
  }
  service=createSupervisor({profiles,root,localRoot,env:{},bridge,speech:()=>assert.fail('audio host')});
  await service.startAll();
  const host={profiles,root,localRoot,protection,service,offline:false,desktopOpening:new Map(),draining:()=>false};
  controller=createDesktopControl(host,{now:()=>now});
  const {dispatch}=controller;
  const get=async(id='astra')=>(await dispatch(state)).companions.find(p=>p.id===id);
  const update=async(patch,id='astra')=>dispatch(save(id,patch,(await get(id)).revision));
  const listen=async()=>{listener=await openControl({root,protection,dispatch});return listener;};
  const connect=()=>client=createControlClient({root,protection});
  return {controller,host,slots,hooks,whale,write,read,encode,path,dispatch,get,update,sent,listen,connect,opens:()=>opens};
}

test('the local client validates pipe records on each request and unwraps unchanged data once',async t=>{
  const {listen,connect,opens,host,path}=await fixture(t);
  const server=await listen(),client=connect();
  const initial=await client.send(state),first=opens();
  assert.equal(initial.localRoot,host.localRoot);assert.equal(initial.offline,false);
  const [dragon,fish]=initial.companions;
  assert.equal(dragon.options.word,'你好银龙');assert.equal(fish.options.word,'你好大肥鱼');
  assert.equal(dragon.ready,true);assert.equal(dragon.asr,true);
  for(const c of initial.companions){
    assert.equal(c.call.phase,'idle');assert.equal(c.options.listen,false);assert.equal(c.options.show,false);
    assert.equal(c.options.captionWidth,null);assert.equal(c.options.captionAutoHide,true);
    assert.equal(c.options.size,336);assert.equal(c.options.opacity,100);
  }
  assert.equal(existsSync(path),false);
  for(let i=0;i<4;i++)assert.deepEqual(await client.send(state),initial);
  assert.equal(opens(),first);
  await client.send(save('astra',{show:true},dragon.revision));
  const opening=await client.send(launch());
  assert.equal(opening.url,url);check(await client.send(state));
  assert.deepEqual(await client.send(end('astra',opening)),{ended:true});
  assert.equal(opens(),first);
  await server.close();
  await assert.rejects(client.send(state),{code:'offline'});
  await listen();
  assert.equal((await client.send(state)).companions[0].options.show,true);
  assert.equal(opens(),first+1);
  const auth=join(host.root,'.dragonbot-control');
  writeFileSync(auth,randomBytes(32));
  await assert.rejects(client.send(state),{code:'offline'});
  client.close();
  await assert.rejects(client.send(state),{code:'closed'});
});

test('legacy WPF rows round-trip in the encrypted book; the stamp belongs to one companion',async t=>{
  const {write,read,dispatch,whale,get,opens,path}=await fixture(t);
  const other={id:'ab'.repeat(16),show:true,extension:'private-data'};
  write(record([{id:'astra',show:true,listen:true,word:'你好，银龙',top:false,portrait:true,size:401.5,
    x:-1420.5,y:84,opacity:70,captionScreen:'DISPLAY2',captionX:0,captionY:1,captionSize:18,
    captionShade:30,captionWidth:620,captionAutoHide:false,captionLines:6,extension:{ref:'private-data'}},other],
    {nextVersion:'private-data'}));
  const first=await get(),n=opens(),fish=await get(whale);
  assert.equal(opens(),n);check(await dispatch(state));
  assert.equal(first.options.listen,true);assert.equal(first.options.x,-1420.5);
  assert.equal(first.options.captionX,0);assert.equal(first.options.captionY,1);
  assert.equal(first.options.portrait,true);assert.equal(first.options.captionAutoHide,false);
  assert.equal(first.options.captionLines,6);assert.equal(first.options.captionWidth,620);
  assert.notEqual(first.revision,fish.revision);
  const reset={x:null,y:null,opacity:100,captionWidth:null,captionScreen:null,captionX:null,captionY:null};
  const changed=await dispatch(save('astra',reset,first.revision));
  assert.deepEqual(changed.options,{...first.options,...reset});
  assert.equal((await get()).revision,changed.revision);
  await assert.rejects(dispatch(save('astra',{size:140},first.revision)),{code:'conflict'});
  await assert.rejects(dispatch(save('astra',{size:140},fish.revision)),{code:'conflict'});
  await dispatch(save(whale,{show:true},fish.revision));
  assert.equal(opens(),n);
  const stored=read();
  assert.deepEqual(stored.pets[0].extension,{ref:'private-data'});assert.deepEqual(stored.pets[1],other);
  assert.equal(stored.nextVersion,'private-data');assert.equal(stored.pets[2].listen,false);
  assert.equal(readFileSync(path).includes('你好'),false);
});

test('invalid form fields, duplicate normalized wake phrases and forged control actions are refused',async t=>{
  const {get,dispatch,update,whale,slots,host,sent}=await fixture(t);
  await assert.rejects(dispatch(launch()),{code:'disabled'});
  await assert.rejects(update({listen:true}),{code:'disabled'});
  const first=await update({show:true,listen:true,word:'你好银龙二号'});
  await update({show:true},whale);
  await assert.rejects(update({listen:true,word:'你好，银龙２号'},whale),{code:'duplicate'});
  await assert.rejects(dispatch(launch(whale,true)),{code:'forbidden'});
  slots.get(whale).stats(true,false);
  await assert.rejects(update({listen:true},whale),{code:'unavailable'});
  slots.get(whale).stats(false,true);
  await assert.rejects(dispatch(launch(whale)),{code:'unavailable'});
  for(const patch of [{show:'yes'},{listen:1},{word:'一二'},{word:'你好\n银龙'},{word:'x'.repeat(21)},
    {captionLines:0},{captionLines:9},{captionWidth:83},{captionWidth:32769},{captionShade:101},
    {captionScreen:'one'},{captionX:-1},{captionSize:13},{size:921},{opacity:45},{x:9},
    {y:999999,x:0},{path:'outside'},{word:'合法词',action:'other'},JSON.parse('{"__proto__":{"show":true}}')])
    await assert.rejects(dispatch(save('astra',patch,first.revision)),{code:'invalid'});
  for(const bad of [{...state,path:'outside'},{...launch(),owner:'fake'},{...launch(),id:'../'},
    {...launch(),wake:'true'},{...launch(),video:true},{...launch(),url},{action:'stop'}])
    await assert.rejects(dispatch(bad),{code:'invalid'});
  assert.deepEqual((await get()).options,first.options);
  const hidden=await update({show:false});
  assert.equal(hidden.options.listen,false);
  assert.equal((await update({show:true})).options.listen,false);
  host.offline=true;
  await assert.rejects(dispatch(launch()),{code:'unavailable'});
  assert.equal(sent.length,0);
});

test('replaced or unreadable preferences never silently overwrite a newer or unsupported book',async t=>{
  const {hooks,update,get,path,encode,write,read}=await fixture(t);
  write(record([{id:'astra',show:true,listen:true,word:'!'}]));
  assert.equal((await get()).options.listen,false);
  const newer=encode(record([{id:'astra',show:true,opacity:30}]));
  hooks.onSeal=()=>writeFileSync(path,newer);
  await assert.rejects(update({opacity:80}),{code:'conflict'});
  delete hooks.onSeal;
  assert.equal((await get()).options.opacity,30);
  for(const data of [{version:2,pets:[]},record([{id:'astra'},{id:'astra'}])]){
    write(data);
    await assert.rejects(get(),{code:'locked'});
    assert.deepEqual(read(),data);
  }
  writeFileSync(path,randomBytes(32));
  await assert.rejects(update({show:true}),{code:'locked'});
  unlinkSync(path);assert.equal((await get()).options.show,false);
});

test('desktop launches share the web gate, while only automatic wake waits for unrelated mobile calls',async t=>{
  const {controller,slots,dispatch,whale,host,update,hooks,sent}=await fixture(t);
  await update({show:true,listen:true});await update({show:true},whale);
  const peer=slots.get(whale);
  host.desktopOpening.set(whale,'web');
  await assert.rejects(dispatch(launch()),{code:'busy'});
  host.desktopOpening.delete(whale);
  peer.live({...starting,pet:undefined});
  await assert.rejects(dispatch(launch()),{code:'busy'});
  peer.live(mobile);
  await assert.rejects(dispatch(launch('astra',true)),{code:'busy'});
  await assert.rejects(dispatch(launch(whale)),{code:'busy'});
  const pause=Promise.withResolvers();
  hooks.beforeOpen=()=>pause.promise;
  const body=launch(),dialing=dispatch(body);
  try{
    assert.equal(host.desktopOpening.get('astra'),body.owner);assert.equal(controller.busy(),true);
    await assert.rejects(dispatch(launch(whale)),{code:'busy'});
    assert.equal(sent.length,1);
  }finally{pause.resolve();}
  const result=await dialing;
  assert.equal(result.url,url);assert.equal(result.owner,body.owner);
  assert.equal(sent[0].action,'desktop-pet');assert.equal(sent[0].owner,body.owner);
  assert.equal(controller.busy(),false);assert.equal(host.desktopOpening.size,0);
  check(await dispatch(state));
  await dispatch(end('astra',result));
  peer.live({phase:'ended'});
  const awake=await dispatch(launch('astra',true));
  assert.equal(sent.at(-1).action,'desktop-wake');
  assert.equal((await dispatch(end('astra',awake))).ended,true);
});

test('web and desktop share one desktop port before and after readiness, without exposing pet capabilities',async t=>{
  const {host,dispatch,update,whale,hooks,sent}=await fixture(t);
  const web=createSettings(host);
  const command=(id,action)=>web.run(id,'call',{action});
  await update({show:true});await update({show:true},whale);
  for(const action of ['desktop-pet','desktop-wake'])
    await assert.rejects(command('astra',action),{code:'forbidden'});
  const first=Promise.withResolvers();
  hooks.beforeOpen=()=>first.promise;
  const dial=dispatch(launch());
  try{
    await assert.rejects(command(whale,'desktop-voice'),{code:'busy'});
    await assert.rejects(command('astra','end'),{code:'forbidden'});
  }finally{first.resolve();}
  const call=await dial;
  const desktopView=web.view('astra').call;
  assert.equal(desktopView.phase,'ready');assert.equal(desktopView.pet,true);
  assert.equal(desktopView.localUrl,undefined);assert.equal(desktopView.owner,undefined);
  await assert.rejects(command('astra','end'),{code:'forbidden'});
  await assert.rejects(command(whale,'desktop-video'),{code:'busy'});
  await dispatch(end('astra',call));
  const pause=Promise.withResolvers();
  hooks.beforeOpen=()=>pause.promise;
  const link=command(whale,'desktop-voice');
  try{await assert.rejects(dispatch(launch()),{code:'busy'});}finally{pause.resolve();}
  assert.equal((await link).localUrl,url);
  await assert.rejects(dispatch(launch()),{code:'busy'});
  await assert.rejects(command('astra','desktop-video'),{code:'busy'});
  await command(whale,'end');
  assert.deepEqual(sent.map(m=>m.action),['desktop-pet','end','desktop-voice','end']);
});

test('a pending phrase cannot dial after changing words or restarting that worker',async t=>{
  const {host,dispatch,get,update,sent}=await fixture(t);
  await update({show:true,listen:true});
  const {run,revision}=await get();
  await update({word:'晚上好银龙'});
  await assert.rejects(dispatch({...launch('astra',true),run,revision}),{code:'conflict'});
  await host.service.stop('astra',{force:true});await host.service.start('astra');
  const newest=await get();
  await assert.rejects(dispatch({...launch('astra',true),run,revision:newest.revision}),{code:'stale'});
  assert.equal(sent.length,0);
  const ready=await dispatch({...launch('astra',true),run:newest.run,revision:newest.revision});
  assert.equal(ready.run,newest.run);
  await dispatch(end('astra',ready));
});

test('worker binds both pet entry points to a single audio-only invitation and its owner',async t=>{
  const calls=[];
  const voice={get busy(){return !!this.inviteSignal;},
    async invite(options){calls.push(options);this.inviteSignal=new AbortController().signal;},
    stop(){this.inviteSignal=undefined;}};
  const dialogue=createDialogue({send:()=>assert.fail('unexpected QQ request'),report(){},
    openStorage:()=>({load(){},save(){}}),voiceFactory:()=>voice});
  dialogue.localReady();t.after(()=>dialogue.disconnect());
  const first=randomUUID(),second=randomUUID();
  assert.equal(await dialogue.localCall('desktop-pet',first),true);
  assert.equal(await dialogue.localCall('end',second),false);
  assert.equal(await dialogue.localCall('end',first),true);
  assert.equal(await dialogue.localCall('desktop-wake',second),true);
  assert.equal(await dialogue.localCall('end',first),false);
  assert.equal(await dialogue.localCall('end',second),true);
  assert.equal(await dialogue.localCall('desktop-video',second),false);
  assert.deepEqual(calls,[{desktop:true,video:false,pet:true},{desktop:true,video:false,wake:true}]);
});

test('a call can only be ended by the matching device grant, worker generation and partner',async t=>{
  const {dispatch,get,update,whale,slots,sent,host,hooks}=await fixture(t);
  await update({show:true});await update({show:true},whale);
  const packet=launch(),active=await dispatch(packet);
  const me=slots.get('astra');
  me.live({...starting,phase:'active'});
  const current=await get();
  assert.equal(current.call.owner,active.owner);assert.equal(current.call.run,current.run);
  assert.equal((await get(whale)).call.owner,undefined);
  for(const wrong of [end(whale,active),end('astra',{...active,run:randomUUID()}),end('astra',{...active,owner:randomUUID()})])
    assert.deepEqual(await dispatch(wrong),{ended:false});
  assert.equal(sent.length,1);
  // A web invitation arrived after checking the UI, before the worker read end.
  hooks.beforeEnd=()=>me.live({...starting,pet:undefined});
  assert.deepEqual(await dispatch(end('astra',active)),{ended:false});
  assert.equal((await get()).call.owner,undefined);
  me.live({phase:'ended'});delete hooks.beforeEnd;
  await assert.rejects(dispatch(packet),{code:'stale'});
  const next=await dispatch(launch());
  assert.equal((await dispatch(end('astra',active))).ended,false);
  assert.equal((await get()).call.owner,next.owner);
  await host.service.stop('astra',{force:true});await host.service.start('astra');
  slots.get('astra').live({...starting,callRun:next.owner});
  assert.notEqual((await get()).run,next.run);assert.equal((await get()).call.owner,undefined);
  assert.equal((await dispatch(end('astra',next))).ended,false);
  assert.deepEqual(sent.map(m=>m.action),['desktop-pet','end','desktop-pet']);
});

test('a late or malformed invitation is discarded and only its own worker can be asked to clean up',async t=>{
  const {dispatch,slots,sent,hooks,update,whale,host}=await fixture(t);
  await update({show:true,listen:true});
  for(const localUrl of [url.replace('5200','5201'),url.replace('127.0.0.1','localhost'),url+'x',url.replace('/#','/other/#')]){
    hooks.ready={localUrl};
    await assert.rejects(dispatch(launch()),{code:'protocol'});
    assert.equal(sent.at(-1).action,'end');assert.equal(sent.at(-1).owner,sent.at(-2).owner);
  }
  hooks.ready={expiresAt:now};
  await assert.rejects(dispatch(launch()),{code:'stale'});
  delete hooks.ready;
  hooks.afterOpen=()=>update({listen:false});
  await assert.rejects(dispatch(launch('astra',true)),{code:'forbidden'});
  assert.equal(sent.at(-1).action,'end');
  hooks.afterOpen=()=>slots.get(whale).live(mobile);
  await update({listen:true});
  await assert.rejects(dispatch(launch('astra',true)),{code:'busy'});
  assert.equal(sent.at(-1).action,'end');
  hooks.afterOpen=()=>slots.get('astra').live(mobile);
  await assert.rejects(dispatch(launch()),{code:'stale'});
  assert.equal(sent.at(-1).action,'desktop-pet');
  assert.equal(host.desktopOpening.size,0);
});

test('closing during setup never releases the link or leaves a newly opened invitation behind',async t=>{
  const {controller,dispatch,hooks,update,sent}=await fixture(t);
  await update({show:true});
  const ready=Promise.withResolvers(),proceed=Promise.withResolvers();
  hooks.afterOpen=()=>{ready.resolve();return proceed.promise;};
  const call=dispatch(launch());
  await Promise.race([ready.promise,call]);
  const closing=controller.close();
  proceed.resolve();
  await assert.rejects(call,{code:'closed'});
  await closing;
  assert.deepEqual(sent.map(m=>m.action),['desktop-pet','end']);
  assert.equal(controller.busy(),false);
  await assert.rejects(dispatch(state),{code:'closed'});
});
