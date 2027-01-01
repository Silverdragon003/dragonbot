import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {resolve} from 'node:path';
import {createPets,panelUpdate} from '../../desktop/electron/pets.mjs';

const a='astra',b='b'.repeat(32);
const home=resolve('simulated-resources');
const flush=()=>new Promise(resolve=>setImmediate(resolve));
const error=code=>Object.assign(new Error(code),{code});
const rev=i=>i.toString(16).padStart(64,'0');
const person=(id,listen=false)=>({
  id,name:id===a?'Astra':'鲸&鲸',avatar:id,enabled:true,ready:true,callAvailable:true,asr:true,
  run:randomUUID(),call:{phase:'idle'},revision:rev(id===a?1:2),
  options:{show:true,listen,word:id===a?'你好银龙':'你好鲸鲸',top:true,portrait:false,x:null,y:null,
    size:336,opacity:100,captionAutoHide:true,captionLines:2,captionWidth:null,captionShade:70,captionSize:22}
});

// Each reply is a copy, just as on the authenticated local control pipe.
// No Electron process, network listener, real preferences or audio devices.
function fixture(t,{hidden=false}={}){
  t.mock.timers.enable({apis:['setTimeout','setInterval']});
  const p=person(a,true),q=person(b);
  const state={offline:false,companions:[p,q],localRoot:home};
  const sent=[],windows=[],resources=[],issues=[],syncs=[],block=new Map(),waiters=[];
  let tick=2,listener,closing,stopped=false;
  function edit(row,patch){
    row.options={...row.options,...patch};
    row.revision=rev(++tick);
    return structuredClone({revision:row.revision,options:row.options});
  }
  function delay(action){
    const gate=Promise.withResolvers();
    waiters.push(gate);
    block.set(action,gate.promise);
    return gate;
  }
  async function pause(action){
    const wait=block.get(action);
    block.delete(action);
    return wait;
  }
  const client={async send(body){
    sent.push(structuredClone(body));
    const {id,action,run,owner,wake}=body;
    const copy=structuredClone(state);
    await pause(action);
    if(action==='desktop-state')return copy;
    const row=state.companions.find(c=>id===c.id);
    if(action==='desktop-end'){
      const ended=row?.run===run&&row.call.owner===owner;
      if(ended)row.call={phase:'idle'};
      return {ended};
    }
    if(action==='desktop-save'){
      if(row.revision!==body.revision)throw error('conflict');
      return edit(row,body.patch);
    }
    assert.equal(action,'desktop-call');
    // A worker may have answered before being replaced. Its old reply
    // can arrive after the new generation was already observed.
    if(row?.run===run)row.call={phase:'ready',desktop:true,owner,run,wake};
    return {owner,run,url:'mock:call-'+id};
  }};
  const makeSurface=spec=>{
    const win={...spec,commands:[],updates:[],destroyed:false,state:{mode:spec.grant?'active':''},
      command(action){win.commands.push(action);},
      lock(on){win.locked=on;},
      update(options){win.updates.push(options);},
      load:()=>pause('load'),captionMenu:()=>[],end:()=>win.destroy(),
      destroy(){if(!win.destroyed){win.destroyed=true;spec.onClose();}}
    };
    windows.push(win);return win;
  };
  const pets=createPets({electron:{},client,node:'fake-node',localRoot:home,hidden,makeSurface,
    makeWake(spec){
      listener=spec;
      return {sync:s=>syncs.push(structuredClone(s)),close:async()=>{stopped=true;}};
    },
    async preview(root,avatar){
      assert.equal(root,home);
      const resource={avatar,url:'mock:preview-'+avatar,released:0,close(){resource.released++;}};
      resources.push(resource);
      await pause('preview');return resource;
    },notify:code=>issues.push(code),showPanel:()=>{}});
  const close=()=>closing??=pets.close();
  t.after(async()=>{for(const gate of waiters)gate.resolve();await close();});
  return {pets,state,p,q,sent,windows,resources,issues,syncs,listener,delay,edit,close,
    stopped:()=>stopped,events:action=>sent.filter(x=>x.action===action),
    live:(id=a)=>windows.find(w=>!w.destroyed&&w.entry.id===id),
    async start(){await pets.start();await flush();},
    async tick(n=180){t.mock.timers.tick(n);await flush();},
    read:(id=a)=>pets.handle({action:'read',id}),
    save:(row,patch,confirm)=>pets.handle({action:'save',id:row.id,revision:row.revision,patch},confirm),
    call:(row=p)=>pets.handle({action:'call',id:row.id,revision:row.revision})};
}

test('pet panel actions have a fixed shape, an explicit companion and a revision on every edit',()=>{
  const revision=rev(4),save={action:'save',id:a,revision};
  for(const body of [null,{}, {...save,id:'../other'}, {...save,action:'desktop-end'},
    {...save,revision:null,action:'call'}, {...save,revision:'*',action:'reset'},
    ...[{},[],{x:1},{listen:1},{size:1.5},{word:'x'.repeat(21)},{show:true,listen:true},
      {url:'file:///unsafe'},{owner:randomUUID()}].map(patch=>({...save,patch}))])
    assert.throws(()=>panelUpdate(body),{code:'invalid'});
  assert.deepEqual(panelUpdate({id:b,action:'read',owner:'ignored'}),{id:b,action:'read'});
  assert.deepEqual(panelUpdate({...save,patch:{opacity:80},run:'ignored'}),{...save,patch:{opacity:80}});
});

test('two visible pets have separate windows, greetings and microphone state',async t=>{
  const f=fixture(t);await f.start();
  assert.equal(f.windows.length,2);
  assert.deepEqual(f.pets.menu().map(m=>m.label),['Astra','鲸&&鲸']);
  f.listener.onState({phase:'listening'});
  f.listener.onDevices([{id:'usb',label:'A&B'}]);
  const item=f.pets.devices()[1];
  assert.equal(item.label,'A&&B');item.click();
  assert.equal(f.syncs.at(-1).deviceId,'usb');
  assert.equal((await f.read(a)).microphone.phase,'listening');
  assert.equal((await f.read(b)).microphone.phase,'off');
  await f.pets.handle({id:b,action:'greet'});
  assert.deepEqual(f.live(a).commands,[]);
  assert.deepEqual(f.live(b).commands,['greet']);
  assert.doesNotMatch(JSON.stringify(await f.read(b)),/mock:|owner|localRoot/);
  await assert.rejects(f.read('c'.repeat(32)),{code:'missing'});
});

test('a shared listener only reports listening for pets actually eligible to wake',async t=>{
  const f=fixture(t);f.q.options.listen=true;await f.start();
  f.listener.onState({phase:'listening'});
  assert.equal((await f.read(b)).microphone.phase,'listening');
  for(const key of ['enabled','ready','callAvailable','asr']){
    f.q[key]=false;await f.pets.refresh();await flush();
    assert.equal((await f.read(b)).microphone.phase,'paused',key);
    assert.equal((await f.read(a)).microphone.phase,'listening');
    f.q[key]=true;await f.pets.refresh();await flush();
  }
  f.live(b).destroy();
  assert.equal((await f.read(b)).microphone.phase,'paused');
  assert.equal((await f.read(a)).microphone.phase,'listening');
});

test('microphone confirmation cannot apply to another revision',async t=>{
  const f=fixture(t);await f.start();
  await assert.rejects(f.save(f.q,{listen:true},()=>false),{code:'cancelled'});
  const confirmation=Promise.withResolvers();
  const job=f.save(f.p,{word:'晚上好银龙'},(name,word)=>{
    assert.deepEqual([name,word],['Astra','晚上好银龙']);return confirmation.promise;
  });
  f.edit(f.p,{listen:false});await f.pets.refresh();confirmation.resolve(true);
  await assert.rejects(job,{code:'conflict'});
  assert.deepEqual(f.events('desktop-save'),[]);
  await assert.rejects(f.listener.onWake(a),{code:'forbidden'});
});

test('a hidden desktop neither confirms new microphone use nor accepts wake events',async t=>{
  const f=fixture(t,{hidden:true});await f.start();
  await assert.rejects(f.save(f.q,{listen:true},()=>assert.fail('hidden prompt')),{code:'cancelled'});
  await assert.rejects(f.listener.onWake(a),{code:'forbidden'});
  assert.deepEqual(f.events('desktop-call'),[]);
});

test('wheel and drag bursts coalesce per companion; edits during a save use its successful revision',async t=>{
  const f=fixture(t);await f.start();
  const win=f.live(),gate=f.delay('desktop-save');
  await win.save({size:350});await win.save({size:365,x:3,y:19});
  await assert.rejects(f.call(),{code:'conflict'});
  await f.tick();
  await win.save({opacity:80});await win.save({opacity:70});
  await assert.rejects(f.save(f.p,{top:false}),{code:'conflict'});
  assert.equal(f.events('desktop-save').length,1);
  gate.resolve();await flush();
  const ownRevision=f.p.revision;
  await f.tick();
  assert.deepEqual(f.events('desktop-save'),[
    {action:'desktop-save',id:a,revision:rev(1),patch:{size:365,x:3,y:19}},
    {action:'desktop-save',id:a,revision:ownRevision,patch:{opacity:70}}]);
  assert.equal((await f.read()).options.opacity,70);
  assert.equal((await f.read(b)).options.opacity,100);
});

test('an external edit during debounce defeats both a queued wheel edit and an old tray menu',async t=>{
  const f=fixture(t);await f.start();
  const item=f.pets.menu()[0].submenu.find(x=>x.label==='保持置顶');
  await f.live().save({size:390});
  f.edit(f.p,{size:450});await f.pets.refresh();await f.tick();
  item.click({checked:false});await flush();
  assert.equal(f.p.options.size,450);
  assert.equal(f.p.options.top,true);
  assert.ok(f.events('desktop-save').every(e=>e.revision===rev(1)));
  assert.ok(f.issues.includes('conflict'));
});

test('a stale poll cannot roll back a successful save, and replaced windows cannot edit the new pet',async t=>{
  const f=fixture(t);await f.start();
  const old=f.live(),poll=f.delay('desktop-state'),reading=f.pets.refresh();
  await f.save(f.p,{top:false});poll.resolve();await reading;
  assert.equal((await f.read()).options.top,false);
  f.p.avatar='next';await f.pets.refresh();await flush();
  assert.equal(old.destroyed,true);
  assert.notEqual(f.live(),old);
  await old.save({size:400});await f.tick();
  assert.equal(f.events('desktop-save').length,1);
  assert.equal(f.p.options.size,336);
});

test('a rejected save drops later edits from the same burst instead of retrying against a changed book',async t=>{
  const f=fixture(t);await f.start();
  const win=f.live(),gate=f.delay('desktop-save');
  await win.save({opacity:80});await f.tick();
  await win.save({size:480});
  f.edit(f.p,{opacity:30});await f.pets.refresh();
  gate.resolve();await flush();await f.tick();
  assert.equal(f.events('desktop-save').length,1);
  assert.ok(f.issues.includes('conflict'));
  assert.equal(win.updates.at(-1).opacity,30);
  assert.equal(win.updates.at(-1).size,336);
  assert.equal((await f.read()).busy,false);
});

test('late previews are released, fallback stays per avatar, and removed companions lose their window',async t=>{
  const f=fixture(t),gate=f.delay('preview');await f.start();
  assert.equal(f.live(a),undefined);
  const other=f.live(b);
  f.p.avatar='second';await f.pets.refresh();await flush();
  const active=f.live();gate.resolve();await flush();
  assert.equal(f.live(),active);
  assert.equal(f.resources[0].released,1);
  active.onMissing();await flush();
  assert.equal(f.live().url,undefined);
  assert.equal((await f.read()).missing,true);
  assert.equal(f.live(b),other);
  f.state.companions=[f.p];await f.pets.refresh();
  assert.equal(other.destroyed,true);
  await assert.rejects(f.read(b),{code:'missing'});
  await f.close();
  assert.ok(f.resources.every(r=>r.released===1));
});

test('a manual desktop call may coexist with mobile, but wake and further desktop openings are blocked',async t=>{
  const f=fixture(t);
  f.q.call={phase:'active',desktop:false};await f.start();
  await assert.rejects(f.listener.onWake(a),{code:'busy'});
  await f.call();await flush();
  const call=f.events('desktop-call')[0];
  assert.equal(call.wake,false);
  assert.equal(call.revision,f.p.revision);
  assert.equal(call.run,f.p.run);
  assert.equal(f.live(a).grant.owner,call.owner);
  assert.equal(f.live(b).grant,undefined);
  f.q.call={phase:'idle'};await f.pets.refresh();
  await assert.rejects(f.call(f.q),{code:'busy'});
  await assert.rejects(f.save(f.p,{show:false}),{code:'busy'});
  const win=f.live();win.destroy();win.onClose();await flush();
  assert.deepEqual(f.events('desktop-end'),[{action:'desktop-end',id:a,owner:call.owner,run:call.run}]);
  assert.equal(f.pets.active,false);
  assert.equal(f.live().grant,undefined);
});

test('disabling a companion defers closing her own conversation, not new calls or wake',async t=>{
  const f=fixture(t);
  f.q.call={phase:'active',desktop:false};
  await f.start();await f.call();await flush();
  const win=f.live(),other=f.live(b),{owner,run}=win.grant;
  Object.assign(f.p,{enabled:false,ready:false,callAvailable:false});
  for(const phase of ['connecting','active']){
    f.p.call.phase=phase;await f.tick(1300);
    assert.equal(f.live(),win);
    assert.deepEqual(f.events('desktop-end'),[]);
    assert.equal(f.syncs.at(-1).paused,true);
    await assert.rejects(f.call(),{code:'unavailable'});
    await assert.rejects(f.listener.onWake(a),{code:'unavailable'});
  }
  f.pets.menu()[0].submenu.find(x=>x.label==='挂断电话').click();
  await flush();await f.tick(1300);
  assert.equal(f.live(),undefined);
  assert.deepEqual(f.events('desktop-end'),[{action:'desktop-end',id:a,owner,run}]);
  assert.equal(f.live(b),other);
  assert.deepEqual(f.q.call,{phase:'active',desktop:false});
  f.q.call={phase:'idle'};await f.pets.refresh();
  await assert.rejects(f.call(),{code:'unavailable'});
  await assert.rejects(f.listener.onWake(a),{code:'unavailable'});
  assert.equal(f.events('desktop-call').length,1);
});

test('a disabled pet loses an unaccepted invitation and never revives its idle window',async t=>{
  const f=fixture(t);await f.start();await f.call();await flush();
  const win=f.live();
  f.p.enabled=false;await f.pets.refresh();await flush();
  assert.equal(win.destroyed,true);
  assert.equal(f.live(),undefined);
  assert.equal(f.events('desktop-end').length,1);
  f.p.enabled=true;await f.pets.refresh();await flush();
  assert.equal(f.live().grant,undefined);
});

for(const reason of ['owner','run','suspend','exit','ended']){
  test('disabling an active wake call preserves cleanup on '+reason,async t=>{
    const f=fixture(t);await f.start();await f.listener.onWake(a);await flush();
    const win=f.live(),{owner,run}=win.grant;
    f.p.enabled=false;f.p.call.phase='active';await f.pets.refresh();
    assert.equal(f.live(),win);
    if(reason==='owner')f.p.call.owner=randomUUID();
    if(reason==='run')f.p.call.run=f.p.run=randomUUID();
    if(reason==='ended')f.p.call={phase:'idle'};
    const replacement=structuredClone(f.p.call);
    if(reason==='suspend')f.pets.suspend(true);
    else if(reason==='exit')await f.close();
    else await f.pets.refresh();
    await flush();
    assert.equal(win.destroyed,true);
    assert.equal(f.live(),undefined);
    assert.deepEqual(f.events('desktop-end'),[{action:'desktop-end',id:a,owner,run}]);
    if(['owner','run','ended'].includes(reason))assert.deepEqual(f.p.call,replacement);
    else assert.equal(f.p.call.phase,'idle');
  });
}

test('moving a pet while its call is opening persists the position after the reservation',async t=>{
  const f=fixture(t);await f.start();
  const gate=f.delay('desktop-call'),job=f.call();
  await f.live().save({x:32,y:98});await f.tick(400);
  assert.deepEqual(f.events('desktop-save'),[]);
  gate.resolve();await job;await flush();
  assert.equal(f.live().entry.options.x,32);
  await f.tick();
  assert.deepEqual(f.events('desktop-save'),[{action:'desktop-save',id:a,revision:rev(1),patch:{x:32,y:98}}]);
  assert.deepEqual(f.issues,[]);
  assert.equal(f.q.options.x,null);
});

test('closing while an invitation is pending still flushes that pet’s last edit',async t=>{
  const f=fixture(t);await f.start();
  const gate=f.delay('desktop-call'),job=assert.rejects(f.call(),{code:'stale'});
  await f.live().save({opacity:80});
  const closed=f.close();await flush();gate.resolve();await Promise.all([job,closed]);
  assert.equal(f.p.options.opacity,80);
  assert.equal(f.events('desktop-save').length,1);
  assert.equal(f.events('desktop-end').length,1);
  assert.deepEqual(f.issues,[]);
});

test('exit closes a loading surface before waiting for its pending position save',async t=>{
  const f=fixture(t);await f.start();
  const gate=f.delay('desktop-call'),loading=f.delay('load');
  const job=assert.rejects(f.call(),{code:'stale'});
  await f.live().save({x:80,y:91});
  gate.resolve();await flush();
  const live=f.live(),closed=f.close();await flush();
  assert.equal(live.destroyed,true);
  loading.resolve();await Promise.all([job,closed]);
  assert.deepEqual([f.p.options.x,f.p.options.y],[80,91]);
  assert.equal(f.events('desktop-end').length,1);
});

test('a late wake reply cannot attach after the worker is replaced or close its newer call',async t=>{
  const f=fixture(t);await f.start();
  const gate=f.delay('desktop-call'),job=f.listener.onWake(a);
  const old=f.events('desktop-call')[0];
  assert.equal(old.wake,true);
  assert.deepEqual(f.live().commands,['wake']);
  assert.equal(f.syncs.at(-1).paused,true);
  await assert.rejects(f.call(f.q),{code:'busy'});
  f.p.run=randomUUID();
  const owner=randomUUID();
  f.p.call={phase:'active',desktop:true,owner,run:f.p.run};
  await f.pets.refresh();gate.resolve();
  await assert.rejects(job,{code:'stale'});await flush();
  assert.equal(f.p.call.owner,owner);
  assert.deepEqual(f.events('desktop-end'),[{action:'desktop-end',id:a,run:old.run,owner:old.owner}]);
  assert.ok(f.windows.every(w=>!w.grant));
});

test('suspend cancels a wake even if the desktop resumes before the reply arrives',async t=>{
  const f=fixture(t);await f.start();
  const gate=f.delay('desktop-call'),job=f.listener.onWake(a);
  f.pets.suspend(true);f.pets.suspend(false);await flush();
  gate.resolve();await assert.rejects(job,{code:'stale'});await flush();
  assert.equal(f.events('desktop-end').length,1);
  assert.equal(f.pets.active,false);
  assert.ok(f.windows.every(w=>!w.grant));
});

test('changing the accepted wake phrase invalidates an already recognized old phrase',async t=>{
  const f=fixture(t);await f.start();
  const gate=f.delay('desktop-call'),job=f.listener.onWake(a);
  f.edit(f.p,{word:'你好银龙二号'});await f.pets.refresh();
  gate.resolve();await assert.rejects(job,{code:'stale'});await flush();
  assert.equal(f.events('desktop-end').length,1);
  assert.ok(f.windows.every(w=>!w.grant));
  assert.equal((await f.read()).options.word,'你好银龙二号');
});

test('an old window cannot close a later call even when both use the same worker',async t=>{
  const f=fixture(t);await f.start();await f.call();await flush();
  const old=f.live(),replacement=randomUUID();
  f.p.call={phase:'active',desktop:true,owner:replacement,run:f.p.run};
  await f.pets.refresh();await flush();
  old.onClose();await flush();
  assert.equal(old.destroyed,true);
  assert.deepEqual(f.events('desktop-end'),[
    {action:'desktop-end',id:a,owner:old.grant.owner,run:f.p.run}
  ]);
  assert.equal(f.p.call.owner,replacement);
  assert.equal(f.live().grant,undefined);
  assert.equal(f.live(b).destroyed,false);
});

test('a stale failed poll cannot tear down a call opened since the poll started',async t=>{
  const f=fixture(t);await f.start();
  const gate=f.delay('desktop-state'),poll=f.pets.refresh();
  await f.call();const live=f.live();
  gate.reject(error('disconnected'));await poll.catch(()=>{});await flush();
  assert.equal(f.pets.healthy,true);
  assert.equal(f.live(),live);
  assert.deepEqual(f.events('desktop-end'),[]);
});

test('an idle window lost outside the manager no longer authorizes background listening',async t=>{
  const f=fixture(t);await f.start();
  f.live().destroy();await flush();
  const last=f.syncs.at(-1);
  const eligible=last.companions.find(row=>row.id===a);
  assert.ok(last.paused||!eligible?.options.listen||!eligible?.options.show||!eligible?.ready);
  await assert.rejects(f.listener.onWake(a));
  assert.deepEqual(f.events('desktop-call'),[]);
  assert.equal((await f.read()).options.listen,true);
});

test('only a loaded, visible idle surface can arm the listener',async t=>{
  const f=fixture(t),load=f.delay('load');await f.start();
  const eligible=()=>f.syncs.at(-1).companions.find(c=>c.id===a)?.ready;
  assert.equal(!!eligible(),false);
  await assert.rejects(f.listener.onWake(a));
  load.resolve();await flush();
  assert.equal(eligible(),true);
  assert.equal(f.syncs.at(-1).paused,false);
  await f.listener.onWake(a);await flush();
  assert.equal(f.syncs.at(-1).paused,true);
  assert.equal(f.live().grant.wake,true);
  assert.equal(f.events('desktop-call').length,1);
});

test('losing the waking surface while the grant is in flight cannot open a replacement microphone',async t=>{
  const f=fixture(t);await f.start();
  const gate=f.delay('desktop-call'),job=f.listener.onWake(a);
  f.live().destroy();gate.resolve();
  await assert.rejects(job,{code:'stale'});await flush();
  assert.equal(f.events('desktop-end').length,1);
  assert.ok(f.windows.every(w=>!w.grant));
  assert.equal(f.pets.active,false);
});

test('an unavailable renderer cannot leave an opening reservation behind',async t=>{
  const f=fixture(t);await f.start();
  f.live().command=()=>{throw error('renderer');};
  await assert.rejects(f.listener.onWake(a));await flush();
  assert.equal(f.pets.active,false);
  assert.deepEqual(f.events('desktop-call'),[]);
  await f.call(f.q);
  assert.equal(f.live(b).grant.id,b);
});

test('a failed preview closes its resource once and never arms a microphone for a missing pet',async t=>{
  const f=fixture(t);f.state.companions=[f.p];
  const load=f.delay('load');await f.start();
  load.reject(error('preview'));await flush();
  assert.equal(f.resources[0].released,1);
  assert.equal(f.live(),undefined);
  assert.ok(f.issues.includes('avatar'));
  await assert.rejects(f.listener.onWake(a));
  assert.deepEqual(f.events('desktop-call'),[]);
});

test('a rejected control read destroys owned windows, disables listening and recovers on a clean poll',async t=>{
  const f=fixture(t);await f.start();await f.call();await flush();
  const previous=f.live();
  f.state.localRoot=resolve('different-resources');
  await assert.rejects(f.pets.refresh(),{code:'stale'});await flush();
  assert.equal(f.pets.healthy,false);
  assert.equal(previous.destroyed,true);
  assert.equal(f.events('desktop-end').length,1);
  assert.equal(f.syncs.at(-1).paused,true);
  await assert.rejects(f.listener.onWake(a),{code:'offline'});
  f.state.localRoot=home;await f.pets.refresh();await flush();
  assert.equal(f.pets.healthy,true);
  assert.equal(f.live().grant,undefined);
});

test('shutdown drains an in-flight wake and pending edits before the control client may be closed',async t=>{
  const f=fixture(t);await f.start();
  const gate=f.delay('desktop-call'),job=f.listener.onWake(a);
  const stale=assert.rejects(job,{code:'stale'});
  await f.live(b).save({captionLines:5});
  let complete=false;
  const closing=f.close().then(()=>{complete=true;});await flush();
  const early=complete;
  gate.resolve();await Promise.all([closing,stale]);
  assert.equal(early,false);
  assert.equal(f.q.options.captionLines,5);
  assert.equal(f.events('desktop-end').length,1);
  assert.equal(f.stopped(),true);
  assert.ok(f.windows.every(w=>w.destroyed));
  assert.ok(f.resources.every(r=>r.released===1));
  const count=f.sent.length;
  await f.tick(3000);
  assert.equal(f.sent.length,count);
  await assert.rejects(f.read(),{code:'offline'});
});

test('before stopping the backend, flush saves both pets immediately and surfaces conflicts to the caller',async t=>{
  const f=fixture(t);await f.start();
  await f.live(a).save({x:12,y:75});
  await f.live(b).save({captionWidth:540});
  await f.pets.flush();
  assert.deepEqual([f.p.options.x,f.p.options.y,f.q.options.captionWidth],[12,75,540]);
  await f.tick();assert.equal(f.events('desktop-save').length,2);
  await f.live(b).save({opacity:20});
  f.edit(f.q,{opacity:70});
  await assert.rejects(f.pets.flush(),{code:'conflict'});
  assert.equal(f.q.options.opacity,70);
  assert.equal(f.stopped(),false);
});

test('shutdown ends a grant exactly once even when the native closed callback is late',async t=>{
  const f=fixture(t);await f.start();await f.call();await flush();
  const win=f.live(),gate=f.delay('desktop-end');
  win.destroy=()=>{win.destroyed=true;};
  let completed=false;
  const closing=f.close().then(()=>{completed=true;});await flush();
  assert.equal(f.events('desktop-end').length,1);
  assert.equal(completed,false);
  gate.resolve();await closing;
  win.onClose();await flush();
  assert.equal(f.events('desktop-end').length,1);
  assert.ok(f.windows.every(w=>w.destroyed));
});
