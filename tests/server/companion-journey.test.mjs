import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {mkdirSync,mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {Worker} from 'node:worker_threads';
import {profileDir} from '../../providers/profile.mjs';
import {openVault} from '../../platform/storage/vault.mjs';
import {createSupervisor} from '../../apps/server/supervisor.mjs';

const primary='astra',other='b'.repeat(32);
const clock=new Date(2027,0,1,10).getTime(),hour=3600000;
const friday='周五去吃火锅',saturday='周六去吃火锅',sunday='周日去吃火锅',moon='月亮拍清楚了吗';
const plan='改成周六去吃火锅，到时问问我。',interrupted='要不要加一份豆腐？',cut='等一下，记得问我月亮拍清楚了吗。';
const separate='我准备去海边看灯塔',privateLine='我带了一把蓝色的小伞。';
const answers={
  [friday]:{out:'我记下啦。',notes:[{text:friday,quote:friday,replace:0}]},
  [plan]:{out:'那就周六见啦。'},[interrupted]:{out:'我想吃冻豆腐。'},[cut]:{out:'拍完给我看看呀。'},
  [sunday]:{out:'好呀，周日见。',notes:[{text:sunday,quote:sunday,replace:1}],
    followUps:[{topic:sunday,quote:sunday,hours:6}]},
  [moon]:{out:'下次拍完发我看看。',followUps:[{topic:moon,quote:moon,hours:3}]},
  '拍清楚啦。':{out:'给我看看月亮！'},
  [separate]:{out:'海边风大哦。',notes:[{text:separate,quote:separate,replace:0}]},
  [privateLine]:{out:'小心别被风吹跑啦。'}
};
async function until(ready){
  const end=Date.now()+6000;
  while(!await ready()){
    assert(Date.now()<end,'timed out waiting for call review');
    await delay(10);
  }
}

async function fixture(t){
  const root=mkdtempSync(join(realpathSync.native(tmpdir()),'dragonbot-journey-'));
  const localRoot=join(root,'local'),peers=new Map(),key=randomBytes(32);
  mkdirSync(localRoot);
  const rows=[primary,other].map(id=>({id,name:id===primary?'银龙':'鲸鱼',enabled:true,qqBound:true,
    chatSource:'deepseek',callSource:'deepseek',auxSource:'deepseek'}));
  const profiles={get:id=>rows.find(p=>p.id===id)??assert.fail('unknown companion'),list:()=>rows,
    worker:id=>({profile:profiles.get(id),deepseekKey:'synthetic-no-provider'})};
  const events=[],faults=[],time=new Map();
  function bridge(_options,{profile,offlineOnly},observe){
    assert(!offlineOnly);
    const {id}=profile,owner='synthetic-'+id;
    const worker=new Worker(new URL('./fixture-journey.mjs',import.meta.url),{
      env:{DRAGONBOT_MANAGED_ROOT:root,ASTRA_QQ_LOCAL:localRoot},
      workerData:{root,owner,profile,clock:time.get(id)??clock,key,answers}});
    const ready=Promise.withResolvers(),exit=Promise.withResolvers(),pending=new Map();
    let seq=0;
    worker.on('message',({event,value,seq,result,error})=>{
      if(event==='observe'){
        observe(value);
        if(value.type==='workerReady')ready.resolve();
      }else if(event)events.push({id,event,value});
      else{
        const task=pending.get(seq);
        pending.delete(seq);
        if(error)task.reject(error);else task.resolve(result);
      }
    });
    worker.once('error',e=>{faults.push(e);ready.reject(e);});
    worker.once('exit',code=>{
      for(const task of [ready,...pending.values()])task.reject(Error('fixture stopped'));
      if(code)faults.push(code);
      exit.resolve();
    });
    function request(item){
      if(item.type==='tick')time.set(id,item.at);
      const task=Promise.withResolvers();
      pending.set(++seq,task);
      worker.postMessage({seq,item});
      return task.promise;
    }
    peers.set(id,{request,owner});
    return {request,ready:ready.promise,exit:exit.promise,async end(){await request({type:'stop'});await exit.promise;}};
  }
  const service=createSupervisor({root,localRoot,profiles,bridge,backoff:[],speech:()=>assert.fail('real voice service')});
  t.after(async()=>{
    try{await service.close({force:true});}
    finally{
      assert.equal(realpathSync.native(root),root);
      rmSync(root,{recursive:true,maxRetries:4,retryDelay:40});
    }
    assert.deepEqual(faults,[]);
    assert(!events.some(e=>e.event==='forbidden'));
  });
  const launched=await service.startAll();
  assert.deepEqual(launched.map(s=>s.phase),['running','running'],JSON.stringify(launched));
  const view=id=>({
    log:event=>events.filter(e=>e.id===id&&e.event===event).map(e=>e.value),
    read:()=>openVault(profileDir(root,id),key,'fake-app-'+id,peers.get(id).owner).load(),
    qq:(content,messageId,sender)=>peers.get(id).request({type:'qq',content,messageId,sender}),
    request:item=>peers.get(id).request(item),
    call:async(action,owner)=>(await service.command(id,{type:'call',action,owner})).result,
    connection:()=>service.menus(id).connection
  });
  return {service,a:view(primary),b:view(other)};
}

// Use the same one-shot invitation, microphone encryption and playback receipts
// as the pet. Nothing binds the production desktop port or touches a device.
async function pickup(peer,{remember=true}={}){
  const owner=randomUUID(),control=randomBytes(24).toString('hex');
  assert.equal(await peer.call('desktop-pet',owner),'ok');
  const connection=peer.connection();
  assert.equal(connection.callRun,owner);
  assert(connection.pet&&connection.desktop&&!connection.video);
  const {origin,hash,port}=new URL(connection.localUrl);
  assert.match(origin,/^http:\/\/127\.0\.0\.1:\d+$/);
  assert.notEqual(port,'5200');
  const auth={token:hash.slice(1)};
  async function api(path,data={}){
    const response=await fetch(origin+'/api/'+path,{method:'POST',redirect:'error',signal:AbortSignal.timeout(5000),
      headers:{origin,'Content-Type':'application/json'},body:JSON.stringify({control,...data})});
    assert(response.ok,path+' '+response.status);
    return response.json();
  }
  const curve={name:'ECDH',namedCurve:'P-256'},aes={name:'AES-GCM',length:256};
  const pair=await crypto.subtle.generateKey(curve,false,['deriveKey']);
  const pub=Buffer.from(await crypto.subtle.exportKey('raw',pair.publicKey)).toString('base64');
  const info=await api('check',auth);
  assert.equal(info.localService,'deepseek');
  assert(info.localAsr&&info.asrReady&&!info.autoCamera&&info.autoRecord==='off');
  assert((await api('warm',{...auth,language:'zh',revision:1})).ready);
  const session=await api('session',{...auth,pub,localAsr:true,mode:'zh',remember});
  assert(session.localAsr&&!session.realtime);
  const remote=await crypto.subtle.importKey('raw',Buffer.from(session.pub,'base64'),curve,false,[]);
  const key=await crypto.subtle.deriveKey({name:'ECDH',public:remote},pair.privateKey,aes,false,['encrypt','decrypt']);
  await api('ping');
  let after=0,seq=0;
  const receipt=async(id,action)=>(await api('action',{id,action})).accepted;
  async function say(text){
    await peer.request({type:'input',text});
    const iv=randomBytes(12),phrase=++seq;
    const box=await crypto.subtle.encrypt({name:aes.name,iv,additionalData:Buffer.from('mic:'+seq+':'+phrase+':0')},
      key,Buffer.alloc(12000,5));
    const input={seq,phrase,more:false,packet:{iv:iv.toString('base64'),box:Buffer.from(box).toString('base64')}};
    assert((await api('listen',input)).accepted);
    assert(!(await api('listen',input)).accepted,'replayed microphone packet');
    for(let i=0;i<12;i++){
      const r=await api('next',{after});
      if(!r.packet)continue;
      after=r.seq;
      const raw=await crypto.subtle.decrypt({name:aes.name,iv:Buffer.from(r.packet.iv,'base64'),
        additionalData:Buffer.from('reply:'+after)},key,Buffer.from(r.packet.box,'base64'));
      const message=JSON.parse(Buffer.from(raw).toString());
      assert.notEqual(message.type,'error',message.kind);
      if(message.type!=='speak')continue;
      assert.equal(message.zh,answers[text].out);
      assert.equal(Buffer.from(message.sound,'base64').length,44+14400);
      assert(await receipt(message.id,'began'));
      return message.id;
    }
    assert.fail('missing speech');
  }
  return {say,played:id=>receipt(id,'played'),owner,end:()=>peer.call('end',owner)};
}

test('QQ → pet → interrupted playback → late review vs QQ reschedule → restart → confirmed follow-up',async t=>{
  const {service,a,b}=await fixture(t);
  const otherRun=service.status(other).run;
  await a.qq(separate,'foreign','synthetic-'+other);
  await Promise.all([a.qq(friday,'same-id'),a.qq(friday,'same-id'),b.qq(separate,'same-id')]);
  assert.deepEqual(a.log('reply').map(m=>[m.content,m.extra.msg_seq]),[[answers[friday].out,1]]);
  assert.equal(b.log('reply').length,1);
  const baseline=b.read();
  assert.equal(baseline.notes[0].text,separate);
  const phone=await pickup(a);
  assert.equal(await service.activity(primary),'calling');
  assert.equal(await a.call('end',randomUUID()),'unavailable');
  await assert.rejects(service.stop(primary),{code:'calling'});
  assert(await phone.played(await phone.say(plan)));
  const pending=await phone.say(interrupted);
  const resumed=await phone.say(cut);
  assert.equal(await phone.played(pending),false,'late acknowledgement cannot revive interrupted speech');
  assert(await phone.played(resumed));
  const asks=a.log('ask').filter(q=>q.hybrid);
  assert.deepEqual(asks.map(q=>q.text),[plan,interrupted,cut]);
  assert.deepEqual(a.log('spoken'),[plan,interrupted,cut].map(t=>answers[t].out));
  assert.deepEqual(asks[0].notes.map(n=>n.text),[friday]);
  assert.deepEqual(asks[2].history.map(m=>m.content),[friday,answers[friday].out,plan,answers[plan].out]);
  assert.equal(await phone.end(),'ok');
  await until(()=>a.log('review').length);
  assert.deepEqual(a.log('listener'),['opened','closed']);
  assert.equal(await service.activity(primary),'review');
  assert.deepEqual(a.read().turns.filter(r=>r.source==='call').map(r=>r.user),[plan,cut]);
  await a.qq(sunday,'reschedule');
  assert.equal(a.read().pendingCalls[0].retried,true);
  // Deliberately give the retry the same stale answer. Both the stale
  // appointment and its reminder must lose to the newer confirmed QQ turn.
  await a.request({type:'proposal',value:{summary:saturday,
    notes:[{kind:'fact',text:saturday,turn:1,quote:saturday,replace:1}],
    followUps:[{topic:'周六的火锅',turn:1,quote:saturday,hours:4},{topic:moon,turn:2,quote:moon,hours:3}]}});
  await until(async()=>await service.activity(primary)==='idle');
  assert.deepEqual(a.log('review').map(q=>q.turns.map(t=>t.user)),[[plan,cut],['',cut]]);
  const updated=a.read();
  assert.deepEqual(updated.pendingCalls,[]);
  assert.equal(updated.callSummary,null);
  assert.deepEqual(updated.notes.map(n=>n.text),[sunday]);
  assert.deepEqual(updated.followUps.map(f=>f.topic),[moon,sunday]);
  assert.deepEqual(b.read(),baseline);
  const prior=service.status(primary).run;
  await service.stop(primary);
  await service.start(primary);
  assert.notEqual(service.status(primary).run,prior);
  assert.equal(service.status(other).run,otherRun);
  assert.deepEqual(a.read().followUps,updated.followUps);
  const listing=await service.command(primary,{type:'memory',action:'list',section:'followUps'});
  assert.deepEqual(listing.items.map(f=>f.text),[moon,sunday]);
  assert.equal(await a.call('end',phone.owner),'unavailable');
  await a.qq('/取消跟进 '+updated.followUps[1].id,'cancel');
  await a.request({type:'tick',at:clock+3*hour});
  assert.deepEqual(a.log('push'),[{target:{scope:'c2c',targetId:'synthetic-'+primary},content:moon+'？'}]);
  assert.deepEqual(a.read().followUps,[]);
  await a.qq('拍清楚啦。','confirmed');
  assert.equal(a.read().waiting,false);
  await a.request({type:'tick',at:clock+7*hour});
  assert.equal(a.log('push').length,1);
  assert.deepEqual(a.log('ask').filter(q=>q.mode==='active').map(q=>q.topic),[moon,'']);
  assert.equal(a.log('review').length,2);
  assert.deepEqual(b.log('push'),[]);
  assert.deepEqual(b.read(),baseline);
});

test('lost QQ receipt and forced shutdown do not replay the push or commit unfinished speech',async t=>{
  const {service,a,b}=await fixture(t);
  await a.qq(moon,'reminder');
  await a.request({type:'tick',at:clock+3*hour,confirm:false});
  assert.equal(a.log('push').length,1);
  assert.equal(a.read().lastResult,'failed');
  assert.equal(a.read().enabled,false);
  assert.deepEqual(a.read().followUps.map(f=>f.topic),[moon]);
  const before=a.read().turns;
  const phone=await pickup(a);
  await phone.say(plan);
  await service.stop(primary,{force:true});
  assert.deepEqual(a.log('listener'),['opened','closed']);
  assert.deepEqual(a.log('review'),[]);
  assert.equal(a.connection(),undefined);
  await service.start(primary);
  await a.request({type:'tick',at:clock+6*hour});
  assert.deepEqual(a.read().turns,before);
  assert.equal(a.log('push').length,1);
  assert.equal(await a.call('end',phone.owner),'unavailable');
  assert.deepEqual(b.log('push'),[]);
});

test('a QQ reminder revoked during a pending pet review stays revoked across worker replacement',async t=>{
  const {service,a}=await fixture(t);
  await a.qq(moon,'pending-reminder');
  const reminder=a.read().followUps[0];
  const phone=await pickup(a);
  assert(await phone.played(await phone.say(cut)));
  assert.equal(await phone.end(),'ok');
  await until(()=>a.log('review').length);
  await a.qq('/取消跟进 '+reminder.id,'revoked');
  const snapshot=a.read();
  assert.equal(snapshot.pendingCalls.length,1);
  assert.deepEqual(snapshot.followUps,[]);
  // The old reviewer has not returned yet. Restoring the pending task with
  // the old evidence would put the cancelled reminder back in the queue.
  await service.stop(primary,{force:true});
  await service.start(primary);
  assert.deepEqual(a.read().pendingCalls,[]);
  assert.deepEqual(a.read().turns,snapshot.turns);
  await a.request({type:'tick',at:clock+4*hour});
  assert.equal(a.log('review').length,1);
  assert.equal(a.log('ask').at(-1).mode,'active');
  assert.deepEqual(a.log('push'),[]);
  assert.deepEqual(a.read().followUps,[]);
});

test('memory-off pet can use its own QQ context without creating any review or new history',async t=>{
  const {service,a,b}=await fixture(t);
  await a.qq(friday,'first');
  await b.qq(separate,'other');
  const before=b.read();
  const phone=await pickup(b,{remember:false});
  assert(await phone.played(await phone.say(privateLine)));
  assert.deepEqual(b.log('ask').at(-1).notes.map(n=>n.text),[separate]);
  assert.equal(await phone.end(),'ok');
  await service.stop(other);
  assert.deepEqual(b.log('listener'),['opened','closed']);
  assert.deepEqual(b.log('review'),[]);
  assert.deepEqual(b.read(),before);
  assert.deepEqual(a.read().notes.map(n=>n.text),[friday]);
});
