import test from 'node:test';
import assert from 'node:assert/strict';
import {request as httpRequest} from 'node:http';
import {createServer} from 'node:net';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename,dirname,join} from 'node:path';
import {createMemoryEditor} from '../../platform/storage/editor.mjs';
import {createPortal} from '../../apps/server/portal.mjs';
import {openProfiles} from '../../apps/server/profiles.mjs';
import {createSupervisor} from '../../apps/server/supervisor.mjs';

// End-to-end through the real listener, router, operation store, settings,
// profile adapter and supervisor. No real bridge process, account or media.
const site='https://paired.example.invalid';
const roster='/v1/companions',partner=id=>roster+'/'+id,astra=partner('astra');
const op=id=>'/v1/operations/'+id;
const invite='https://fictional-call.trycloudflare.com/#'+'a'.repeat(48);
const desktop='http://127.0.0.1:5200/#'+'b'.repeat(48);
const matrix=['10','01'];
const privateFields=/fixture-secret|private-transcript|private-host|private-pin|private-writer/;
const named=(action,params={},requestId=randomUUID())=>({action,params,requestId});
const clean=value=>assert.doesNotMatch(JSON.stringify(value),privateFields);
async function freePort(){
  const server=createServer();
  await new Promise((ok,fail)=>server.once('error',fail).listen(0,'127.0.0.1',ok));
  const {port}=server.address();
  await new Promise(ok=>server.close(ok));
  return port;
}
function browser(base,origin=base){
  let cookie,csrf;
  assert.equal(new URL(base).hostname,'127.0.0.1');
  function send(path,method='GET',body,etag){
    const payload=body===undefined?'':JSON.stringify(body);
    const headers={Host:new URL(origin).host,...(origin!==base?{'X-Forwarded-Proto':'https'}:{}),
      ...(cookie?{Cookie:cookie}:{}),...(etag?{'If-Match':etag}:{}),
      ...(method==='GET'?{}:{Origin:origin,'Content-Type':'application/json','Content-Length':Buffer.byteLength(payload),
        ...(csrf?{'X-CSRF-Token':csrf}:{})})};
    return new Promise((resolve,reject)=>{
      const req=httpRequest(base,{agent:false,path,method,headers},res=>{
        res.on('error',reject);
        if(path==='/v1/events'&&res.statusCode===200){
          const source=res.setEncoding('utf8')[Symbol.asyncIterator]();
          let chunk='';
          async function next(){
            while(!chunk.includes('\n\n')){
              const packet=await source.next();
              if(packet.done)return null;
              chunk+=packet.value;
            }
            const index=chunk.indexOf('\n\n'),frame=chunk.slice(0,index);
            chunk=chunk.slice(index+2);
            const line=frame.split('\n').find(row=>row.startsWith('data:'));
            return line?JSON.parse(line.slice(5)):next();
          }
          resolve({next,stop:()=>res.destroy()});
          return;
        }
        let text='';
        res.setEncoding('utf8').on('data',part=>text+=part).once('end',()=>{
          try{
            const data=JSON.parse(text);
            if(path==='/v1/session'&&res.headers['set-cookie']){
              cookie=res.headers['set-cookie'][0].split(';')[0];csrf=data.csrf;
            }
            resolve({data,status:res.statusCode,etag:res.headers.etag});
          }catch(error){reject(error);}
        });
      });
      req.once('error',reject);
      req.setTimeout(5000,()=>req.destroy(Error('test listener did not reply')));
      req.end(payload);
    });
  }
  send.claim=url=>send('/v1/session','POST',{token:new URL(url).hash.slice(1)});
  send.command=(body,path=astra)=>send(path+'/commands','POST',body);
  send.done=async({data})=>{
    assert.ok(data.id);
    for(let n=0;n<100;n++){
      const reply=await send(op(data.id));
      assert.equal(reply.status,200);
      if(reply.data.status!=='running')return reply.data;
    }
    assert.fail('command did not finish');
  };
  return send;
}
async function arrange(t,{empty=false,bound=false}={}){
  const parent=realpathSync.native(tmpdir()),base=mkdtempSync(join(parent,'dragonbot-portal-'));
  const root=join(base,'profiles'),localRoot=join(base,'local');
  let portal,service;
  t.after(async()=>{
    await portal?.close();await service?.close({force:true});
    assert.equal(dirname(base),parent);assert.ok(basename(base).startsWith('dragonbot-portal-'));
    assert.equal(realpathSync.native(base),base);
    rmSync(base,{recursive:true,maxRetries:4,retryDelay:50});
  });
  // A fake vault stores the bytes only in this test's memory.
  const vault=new Map();
  const protection={
    seal(bytes){const id=randomUUID();vault.set(id,Buffer.from(bytes));return Buffer.from(id);},
    open(id){return Buffer.from(vault.get(id.toString()));}
  };
  const listeners=new Set(),events={
    emit(packet){for(const handle of listeners)handle(packet);},
    subscribe(handle){listeners.add(handle);return ()=>listeners.delete(handle);}
  };
  const profiles=openProfiles({root,localRoot,env:{},protection,create:true,owner:'separate'});
  const [,whale]=profiles.list(),fish=partner(whale.id);
  if(bound)profiles.bind(whale.id,{appId:'fixture-bot',appSecret:'fixture-secret-qq',userOpenid:'fixture-owner'});
  if(!empty){
    profiles.setKey('astra','openai','fixture-secret-a');
    profiles.setKey(whale.id,'deepseek','fixture-secret-b');
  }
  const admitted=[],sent=[],workers=new Map(),hooks={};
  function bridge(_,config,emit){
    const {id}=config.profile,exit=Promise.withResolvers();
    admitted.push({id,offline:config.offlineOnly});
    const ready=Promise.resolve().then(()=>{
      emit({type:'workerReady'});
      emit({qqState:'unbound',calls:0,notes:2,callAvailable:!config.offlineOnly,qqVoice:false,
        autoRecord:'off',cameraMode:'on',biliEnabled:false,localAsr:config.profile.localAsr});
      emit({type:'phoneTunnel',hostname:'private-host.example.org',hasToken:true,token:'fixture-secret-a'});
      emit({type:'biliState',phase:'qr',matrix,name:'private-writer'});
      emit({type:'voiceMenu',voices:[{id:'whale',name:'大肥鱼',language:'zh',refText:'private-transcript'}]});
    });
    let owner;
    const state=fields=>emit({type:'liveStatus',...fields});
    workers.set(id,state);
    async function request(item){
      if(['activity','retire'].includes(item.type))return {result:hooks.activity?.(id,item.type)??'idle'};
      sent.push({id,...item});
      if(item.type==='call'){
        if(item.action==='end'){
          if(item.owner&&owner!==item.owner)return {result:'forbidden'};
          owner=undefined;state({phase:'ended'});
        }else{
          owner=item.owner;
          const local=item.action.startsWith('desktop-');
          state({phase:'opening',desktop:local,callRun:owner});
          state({phase:'ready',desktop:local,expiresAt:Date.now()+120000,
            ...(local?{localUrl:desktop}:{phoneUrl:invite,matrix})});
        }
      }
      if(item.type==='memory'){
        const reply=await hooks.memory?.(id,item);
        if(reply)return reply;
        return {result:'ok',revision:'memory-revision',items:[{id:1,text:'note-'+id,raw:'private-transcript'}]};
      }
      return {result:'ok',hidden:'fixture-secret-a'};
    }
    return {request,ready,exit:exit.promise,end:async()=>exit.resolve()};
  }
  service=createSupervisor({root,localRoot,profiles,env:{},onChange:events.emit,bridge,
    speech:()=>assert.fail('unexpected audio worker')});
  await service.startAll();
  const connections={status:()=>({phase:'pair',pin:'private-pin'}),busy:id=>hooks.busy?.(id)??false,
    run:(...args)=>hooks.connection?hooks.connection(...args):assert.fail('unexpected connection request'),
    close:async()=>hooks.close?.()};
  const desktopOpening=new Map();
  portal=createPortal({service,profiles,root,localRoot,protection,env:{},events,desktopOpening,offline:false,draining:()=>false},
    {assets:new Map(),connections});
  assert.equal(listeners.size,0);
  const {url}=await portal.dispatch({action:'web'}),local=browser(new URL(url).origin);
  assert.equal((await local.claim(url)).data.remote,false);
  let listener;
  async function pair(grants){
    if(!listener)({listener}=await portal.dispatch({action:'remote-on',origin:site,port:await freePort(),confirm:true}));
    const mobile=browser(listener,site),card=await portal.dispatch({action:'pair'});
    const claimed=await mobile.claim(card.url);
    assert.equal(claimed.data.pending,true);
    assert.equal((await mobile(roster)).status,403);
    const reply=await local('/v1/devices/'+card.id,'PATCH',{name:'测试手机',confirm:true,grants});
    assert.equal(reply.status,200);
    assert.equal((await mobile('/v1/session')).data.pending,false);
    mobile.id=card.id;
    return mobile;
  }
  return {portal,local,pair,admitted,sent,workers,hooks,events,desktopOpening,fish,whale:whale.id};
}

test('a clean roster accepts one key, restarts only its owner and can call without a QQ binding',async t=>{
  const {local,admitted,fish}=await arrange(t,{empty:true});
  const {companions}=(await local(roster)).data;
  assert.deepEqual(companions.map(c=>[c.name,c.chatSource,c.callSource,c.state.issue,c.qqBound]),[
    ['Astra','api','api','noKey',false],['大肥鱼','deepseek','deepseek','noKey',false]
  ]);
  const first=await local(astra),second=await local(fish);
  const credentials={provider:'openai',value:'fixture-secret-a',confirm:true};
  const route=astra+'/credential';
  assert.equal((await local(route,'PUT',credentials,second.etag)).status,412);
  const saved=await local(route,'PUT',credentials,first.etag);
  assert.equal(saved.status,200);clean(saved.data);
  assert.equal(saved.data.hasOpenAI,true);assert.equal(saved.data.state.offline,false);
  assert.equal((await local(route,'PUT',credentials,first.etag)).status,412);
  assert.equal((await local(fish)).etag,second.etag);
  assert.equal(admitted.length,3);assert.deepEqual(admitted.at(-1),{id:'astra',offline:false});
  const opened=await local.done(await local.command(named('call',{action:'desktop-voice'})));
  assert.equal(opened.result.localUrl,desktop);
  assert.equal(opened.result.phoneUrl,undefined);
  const add=await local(roster,'POST',{name:'测试伙伴'});
  assert.equal(add.status,201);assert.notEqual(add.data.id,'astra');
  assert.equal((await local(partner(add.data.id))).data.state.issue,'noKey');
});

const confirmed={confirm:true};
const trashTag=row=>'"'+row.revision+'"';
async function checkMutation(send,path,method,body,etag,status=200){
  const reply=await send(path,method,body,etag);
  clean(reply.data);
  assert.equal(reply.status,status,method+' '+path+' returned '+reply.status+' '+JSON.stringify(reply.data));
  if(status===200)assert.deepEqual(reply.data,{ok:true});
  return reply.data;
}

test('only the host can trash a companion, and its memory and completed jobs become inaccessible',async t=>{
  const {local,pair,fish,whale,admitted}=await arrange(t,{bound:true});
  const editor=await pair({[whale]:['edit','memory','call']});
  const original=await local(fish),primary=await local(astra);
  assert.deepEqual((await local(roster)).data.trash,[]);
  assert.equal((await editor(roster)).data.trash,undefined);
  const blocked=await checkMutation(local,astra,'DELETE',confirmed,primary.etag,409);
  assert.equal(blocked.error,'primary');
  await checkMutation(editor,fish,'DELETE',confirmed,original.etag,403);
  await checkMutation(local,fish,'DELETE',confirmed,undefined,428);
  await checkMutation(local,fish,'DELETE',confirmed,primary.etag,412);
  await checkMutation(local,fish,'DELETE',{},original.etag,403);
  assert.equal((await local(fish)).data.state.run,original.data.state.run);
  const jobs=[];
  for(const client of [local,editor]){
    const job=await client.done(await client.command(named('memory',{section:'notes',action:'list'}),fish));
    assert.equal(job.result.items[0].text,'note-'+whale);
    jobs.push([client,op(job.id)]);
  }
  await checkMutation(local,fish,'DELETE',confirmed,original.etag);
  const {companions,trash}=(await local(roster)).data;
  assert.deepEqual(companions.map(c=>c.id),['astra']);
  assert.equal(companions[0].state.run,primary.data.state.run);
  assert.equal(trash.length,1);
  const [row]=trash;
  clean(row);
  assert.ok(Number.isSafeInteger(row.deletedAt)&&row.deletedAt>0);
  assert.match(row.revision,/^[a-f0-9]{64}$/);
  assert.deepEqual({purging:false,...row},{id:whale,name:original.data.name,enabled:true,qqBound:true,
    deletedAt:row.deletedAt,revision:row.revision,purging:false});
  const remote=(await editor(roster)).data;
  assert.equal(remote.trash,undefined);
  assert.deepEqual(remote.companions,[]);
  for(const [client,result] of jobs){
    for(const path of [fish,fish+'/memory',fish+'/settings',result]){
      const reply=await client(path);
      assert.equal(reply.status,404);
      assert.doesNotMatch(JSON.stringify(reply.data),/note-|fixture-/);
    }
    assert.equal((await client.command(named('memory',{section:'notes',action:'list'}),fish)).status,404);
  }
  const revision=trashTag(row),erase={...confirmed,name:row.name};
  for(const [path,method,body] of [[fish+'/restore','POST',confirmed],[fish+'/trash','DELETE',erase]]){
    await checkMutation(editor,path,method,body,revision,403);
    await checkMutation(local,path,method,body,undefined,428);
    await checkMutation(local,path,method,body,original.etag,412);
    await checkMutation(local,path,method,{...body,confirm:false},revision,403);
  }
  await checkMutation(local,fish+'/trash','DELETE',confirmed,revision,403);
  await checkMutation(local,fish+'/trash','DELETE',{...confirmed,name:'Astra'},revision,403);
  assert.deepEqual((await local(roster)).data.trash,trash);
  assert.equal(admitted.length,2);
  await checkMutation(local,fish+'/restore','POST',confirmed,revision);
  const restored=await local(fish);
  assert.notEqual(restored.etag,original.etag);
  await checkMutation(local,fish,'DELETE',confirmed,original.etag,412);
  assert.equal(restored.data.qqBound,true);
  assert.equal(restored.data.hasDeepSeek,true);
  assert.equal(restored.data.state.running,true);
  assert.notEqual(restored.data.state.run,original.data.state.run);
  for(const [client,result] of jobs)assert.equal((await client(result)).status,404);
  assert.deepEqual(admitted.slice(2),[{id:whale,offline:false}]);
  assert.deepEqual((await local(roster)).data.trash,[]);
  assert.equal((await local(astra)).data.state.run,primary.data.state.run);
});

test('restoring a disabled companion keeps it stopped and a later deletion requires a new trash revision',async t=>{
  const {local,fish,admitted}=await arrange(t);
  const disabled=await local(fish,'PATCH',{enabled:false},(await local(fish)).etag);
  assert.equal(disabled.data.state.running,false);
  await checkMutation(local,fish,'DELETE',confirmed,disabled.etag);
  const [first]=(await local(roster)).data.trash;
  assert.equal(first.enabled,false);
  await checkMutation(local,fish+'/restore','POST',confirmed,trashTag(first));
  const restored=await local(fish);
  assert.equal(restored.data.enabled,false);
  assert.equal(restored.data.state.running,false);
  await checkMutation(local,fish,'DELETE',confirmed,restored.etag);
  const [second]=(await local(roster)).data.trash;
  assert.notEqual(second.revision,first.revision);
  const erase={...confirmed,name:first.name};
  await checkMutation(local,fish+'/restore','POST',confirmed,trashTag(first),412);
  await checkMutation(local,fish+'/trash','DELETE',erase,trashTag(first),412);
  await checkMutation(local,fish+'/trash','DELETE',erase,trashTag(second));
  assert.deepEqual((await local(roster)).data.trash,[]);
  assert.equal((await local(fish)).status,404);
  await checkMutation(local,fish+'/restore','POST',confirmed,trashTag(second),404);
  assert.equal(admitted.length,2);
});

test('a same-name replacement cannot inherit archived credentials or be affected by a purge',async t=>{
  const {local,fish}=await arrange(t,{bound:true});
  await checkMutation(local,fish,'DELETE',confirmed,(await local(fish)).etag);
  const [row]=(await local(roster)).data.trash;
  const replacement=await local(roster,'POST',{name:row.name,preset:'whale'});
  assert.equal(replacement.status,201);
  assert.notEqual(replacement.data.id,row.id);
  assert.equal(replacement.data.hasDeepSeek,false);
  assert.equal(replacement.data.qqBound,false);
  const path=partner(replacement.data.id),before=await local(path);
  const conflict=await checkMutation(local,fish+'/restore','POST',confirmed,trashTag(row),409);
  assert.equal(conflict.error,'nameConflict');
  assert.deepEqual((await local(roster)).data.trash,[row]);
  await checkMutation(local,fish+'/trash','DELETE',{...confirmed,name:row.name},trashTag(row));
  assert.deepEqual((await local(roster)).data.trash,[]);
  const after=await local(path);
  assert.equal(after.etag,before.etag);
  assert.equal(after.data.state.run,before.data.state.run);
});

test('deletion leaves busy workers, connection setup and calls intact, including a late retire veto',async t=>{
  const {local,fish,whale,workers,hooks,desktopOpening,admitted}=await arrange(t);
  const original=await local(fish);
  const refuse=()=>checkMutation(local,fish,'DELETE',confirmed,original.etag,409);
  hooks.busy=id=>id===whale;
  await refuse();
  delete hooks.busy;
  desktopOpening.set(whale,{pet:false});
  await refuse();
  desktopOpening.clear();
  for(const phase of ['opening','ready','connecting','active']){
    workers.get(whale)({phase,desktop:true});
    await refuse();
    assert.equal((await local(fish)).data.state.call.phase,phase);
  }
  workers.get(whale)({phase:'ended'});
  const gate=Promise.withResolvers();
  hooks.memory=()=>gate.promise;
  const job=await local.command(named('memory',{section:'notes',action:'list'}),fish);
  try{await refuse();}finally{gate.resolve();}
  assert.equal((await local.done(job)).status,'done');
  hooks.activity=(id,type)=>id===whale&&type==='retire'?'working':'idle';
  await refuse();
  const after=await local(fish);
  assert.equal(after.etag,original.etag);
  assert.equal(after.data.state.run,original.data.state.run);
  assert.equal(after.data.state.running,true);
  assert.equal(admitted.length,2);
  assert.deepEqual((await local(roster)).data.trash,[]);
  delete hooks.activity;
  await checkMutation(local,fish,'DELETE',confirmed,original.etag);
});

test('paired devices get only their granted partner events, settings, and operations even for the same request ID',async t=>{
  const {local,pair,fish,whale,events,sent}=await arrange(t);
  const a=await pair({astra:['edit','memory']}),b=await pair({[whale]:['memory']});
  const c=await pair({astra:['memory']});
  const watching=await a('/v1/events');
  events.emit({type:'state',id:whale,phase:'running'});
  const rosterA=(await a(roster)).data;
  assert.deepEqual(rosterA.companions.map(p=>p.id),['astra']);clean(rosterA);
  assert.equal((await a(fish)).status,403);assert.equal((await b(astra)).status,403);
  const info=await a(astra),settings=await a(astra+'/settings');
  clean(info.data);clean(settings.data);
  assert.equal(settings.data.choices.cameraMode,undefined);
  assert.equal(settings.data.choices.autoRecord,undefined);
  assert.equal((await a(astra,'PATCH',{endpoint:'https://example.invalid'},info.etag)).status,403);
  assert.equal((await a(astra,'PATCH',{name:'小银龙'},info.etag)).status,200);
  assert.deepEqual(await watching.next(),{type:'profile',id:'astra'});
  watching.stop();
  const body=named('memory',{section:'notes',action:'list'}),first=await a.command(body);
  const replay=await a.command({...body,params:{action:'list',section:'notes'}});
  assert.equal(replay.data.id,first.data.id);
  assert.equal((await a.command({...body,params:{...body.params,page:2}})).status,409);
  const second=await b.command(body,fish),third=await c.command(body);
  assert.equal(new Set([first,second,third].map(r=>r.data.id)).size,3);
  for(const [device,job,target] of [[a,first,'astra'],[b,second,whale],[c,third,'astra']]){
    const completed=await device.done(job);
    assert.equal(completed.result.items[0].text,'note-'+target);clean(completed);
    for(const otherDevice of [local,a,b,c])if(otherDevice!==device)assert.equal((await otherDevice(op(job.data.id))).status,404);
  }
  assert.equal(sent.filter(m=>m.type==='memory').length,3);
  assert.equal((await a.command(named('memory',{action:'import',step:'apply'}))).status,403);
  assert.equal((await a.command(named('memory',{action:'export',step:'preview'}))).status,403);
  assert.equal((await a.command(named('call',{action:'new'}))).status,403);
});

test('only the initiating phone receives its one invitation, never desktop links or a later invitation',async t=>{
  const {local,pair,workers,sent}=await arrange(t);
  const a=await pair({astra:['call']}),b=await pair({astra:['edit','call']});
  for(const action of ['desktop-pet','desktop-wake','desktop-voice','desktop-video'])
    assert.equal((await a.command(named('call',{action}))).status,403);
  const start=named('call',{action:'new'}),stop=()=>named('call',{action:'end'});
  const opened=await a.command(start),done=await a.done(opened);
  assert.equal(done.result.phoneUrl,invite);assert.deepEqual(done.result.matrix,matrix);
  assert.equal(done.result.owned,true);assert.equal(done.result.grant,undefined);
  assert.equal((await b.claim(done.result.phoneUrl)).status,401);
  assert.equal((await local.claim(done.result.phoneUrl)).status,401);
  assert.equal((await a.command(start)).data.result.phoneUrl,invite);
  assert.equal(sent.length,1);
  const publicState=(await b(astra+'/settings')).data.call;
  assert.equal(publicState.owned,false);assert.equal(publicState.phoneUrl,undefined);assert.equal(publicState.matrix,undefined);
  assert.equal((await b.done(await b.command(stop()))).error,'forbidden');
  assert.equal(sent.length,1);
  const end=await a.done(await a.command(stop()));
  assert.equal(end.result.phase,'ended');
  assert.ok(sent[0].owner);assert.equal(sent[1].owner,sent[0].owner);
  const localJob=await local.command(named('call',{action:'desktop-video'}));
  assert.equal((await local.done(localJob)).result.localUrl,desktop);
  assert.equal((await a.claim(desktop)).status,401);
  assert.deepEqual((await a.command(start)).data.result,{phase:'ended'});
  assert.equal((await b(astra+'/settings')).data.call.localUrl,undefined);
  const emit=workers.get('astra');
  emit({phase:'opening',desktop:false});
  emit({phase:'ready',desktop:false,phoneUrl:invite,matrix,expiresAt:Date.now()+90000});
  assert.deepEqual((await local.done(localJob)).result,{phase:'ended'});
  assert.equal((await a(astra+'/settings')).data.call.phoneUrl,undefined);
  assert.equal((await a.done(await a.command(stop()))).error,'forbidden');
  assert.equal(sent.length,3);
});

test('signing out while a command runs never transfers its late reply to a new device or another session',async t=>{
  const {local,pair,hooks,portal,sent}=await arrange(t);
  const mobile=await pair({astra:['memory']}),stream=await mobile('/v1/events');
  const block=Promise.withResolvers();
  hooks.memory=()=>block.promise;
  const body=named('memory',{action:'list',section:'notes'});
  const job=await mobile.command(body);
  try{
    assert.equal(job.data.status,'running');assert.equal(portal.busy(),true);
    assert.equal((await mobile('/v1/session','DELETE',{})).status,200);
    assert.equal((await stream.next()).type,'expired');
    assert.equal((await mobile(op(job.data.id))).status,401);
    assert.deepEqual((await local('/v1/devices')).data.devices,[]);
  }finally{block.resolve();delete hooks.memory;}
  const next=await pair({astra:['memory']});
  assert.equal((await next(op(job.data.id))).status,404);
  const settled=await next.done(await next.command(body));
  assert.notEqual(settled.id,job.data.id);assert.equal(sent.length,2);
  assert.equal((await local(op(job.data.id))).status,404);
  assert.equal(portal.busy(),false);
});

test('revocation cancels the outstanding HTTP read, without interrupting local access to the same partner',async t=>{
  const {local,pair,hooks}=await arrange(t);
  const mobile=await pair({astra:['memory']}),events=await mobile('/v1/events');
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  hooks.memory=()=>{started.resolve();return release.promise;};
  const reading=mobile(astra+'/memory');
  try{
    await Promise.race([started.promise,reading.then(()=>assert.fail('read unexpectedly completed'))]);
    const revoked=await local('/v1/devices/'+mobile.id,'DELETE',{confirm:true});
    assert.equal(revoked.data.revoked,true);
    assert.deepEqual((await reading).data,{error:'unauthorized'});
    assert.deepEqual(await events.next(),{type:'expired'});
    assert.equal((await mobile(roster)).status,401);
  }finally{release.resolve();delete hooks.memory;}
  const allowed=await local(astra+'/memory');
  assert.equal(allowed.status,200);clean(allowed.data);
});

test('edit grants leave recording, camera, platform and device controls on the host',async t=>{
  const {local,pair,sent}=await arrange(t);
  const editor=await pair({astra:['edit']}),reader=await pair({astra:[]});
  const {revision}=(await editor(astra+'/settings')).data;
  const info=await reader(astra);
  assert.equal(info.data.profile.personality,undefined);
  assert.equal((await reader(astra,'PATCH',{name:'更改'},info.etag)).status,403);
  for(const client of [editor,reader]){
    assert.equal((await client('/v1/devices')).status,403);
    assert.equal((await client(astra+'/qq')).status,403);
    assert.equal((await client(astra+'/memory')).status,403);
    assert.equal((await client(astra+'/credential','PUT',{provider:'openai',value:'',confirm:true},info.etag)).status,403);
    for(const action of ['stop','voiceImport','models','qq.scan','phoneTunnel','avatarStudio','bili'])
      assert.equal((await client.command(named(action))).status,403);
  }
  for(const [name,value] of [['autoRecord','audio'],['cameraMode','off'],['biliReplies',true],['rvcModel','whale']]){
    const blocked=await editor.command(named('preference',{name,value,revision}));
    if(blocked.status===202)assert.equal((await editor.done(blocked)).error,'forbidden');
    else assert.equal(blocked.status,403);
  }
  const write=stamp=>named('preference',{name:'qqVoice',value:true,revision:stamp});
  assert.equal((await reader.command(write(revision))).status,403);
  const localRevision=(await local(astra+'/settings')).data.revision;
  assert.equal((await editor.done(await editor.command(write(localRevision)))).error,'conflict');
  assert.equal(sent.length,0);
  const ok=await editor.done(await editor.command(write(revision)));
  assert.equal(ok.status,'done');clean(ok);
  assert.equal(sent.length,1);
  assert.equal(sent[0].id,'astra');assert.equal(sent[0].name,'qqVoice');
});

test('memory changes apply once, refuse another partner’s stamp and preserve newer edits',async t=>{
  const {local,pair,hooks,fish,whale}=await arrange(t);
  const mobile=await pair({astra:['memory'],[whale]:['memory']});
  const stores=new Map();
  let writes=0;
  hooks.memory=(id,item)=>{
    if(!stores.has(id))stores.set(id,{edit:createMemoryEditor(),data:{notes:[]}});
    const {edit,data}=stores.get(id);
    return edit(data,item,1,patch=>{writes++;Object.assign(data,patch);});
  };
  const first=await mobile(astra+'/memory'),other=await mobile(fish+'/memory');
  assert.notEqual(first.etag,other.etag);
  const add=named('memory',{section:'notes',action:'add',text:'最喜欢抹茶布丁',pinned:false,revision:first.data.revision});
  const stale=await mobile.done(await mobile.command(add,fish));
  assert.equal(stale.error,'conflict');assert.equal(writes,0);
  const created=await mobile.done(await mobile.command(add));
  assert.equal(created.result.items[0].text,'最喜欢抹茶布丁');
  const replay=await mobile.done(await mobile.command(add));
  assert.equal(replay.id,created.id);assert.equal(writes,1);
  const save=text=>named('memory',{section:'notes',action:'save',id:'1',text,pinned:true,revision:created.result.revision});
  const saved=await local.done(await local.command(save('周末想去看海')));
  assert.equal(saved.status,'done');
  const old=await mobile.done(await mobile.command(save('周末想去露营')));
  assert.equal(old.error,'conflict');assert.equal(writes,2);
  const list=await mobile(astra+'/memory');
  assert.deepEqual(list.data.items,[{id:'1',text:'周末想去看海',pinned:true}]);
  assert.deepEqual((await mobile(fish+'/memory')).data.items,[]);
});

test('shutdown signals cancellation to a pending model lookup before draining commands',async t=>{
  const {portal,local,hooks}=await arrange(t);
  const waiting=Promise.withResolvers();
  hooks.connection=async(id,action)=>{
    assert.equal(id,'astra');assert.equal(action,'models');
    return waiting.promise;
  };
  hooks.close=()=>waiting.resolve('cancelled');
  const lookup=await local.command(named('models'));
  let watchdog;
  try{
    assert.equal(lookup.data.status,'running');
    const shutting=portal.close();
    watchdog=setTimeout(()=>waiting.resolve('timed out'),2000);
    assert.equal(await waiting.promise,'cancelled');
    await shutting;
  }finally{clearTimeout(watchdog);waiting.resolve();}
});
