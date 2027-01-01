import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {request as sendHttp} from 'node:http';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setImmediate as tick,setTimeout as delay} from 'node:timers/promises';
import {createManagement} from '../../apps/server/management.mjs';
import {createOperations} from '../../apps/server/operations.mjs';
import {createPortal} from '../../apps/server/portal.mjs';

const main='astra',peer='2'.repeat(32),third='3'.repeat(32);
const desktop={id:'local-session',remote:false};
const phone=(...rights)=>({id:'phone-session',remote:true,grants:{[main]:['read',...rights]}});
const all=phone('memory','edit','call');
const list='/v1/companions',url=list+'/'+main;
const fault=code=>Object.assign(Error('private diagnostic'),{code});
const denied={code:'forbidden',status:403};
const privateText=/private-|127\.0\.0\.1|customModel|hasOpenAI|useEnv|useDeepLocal|appSecret|userOpenid|54321876/;

// The management layer gets no real worker, QQ connection, disk or model.
function fakeHost(){
  const rows=new Map(),slots=new Map(),logs=[],events=[],listeners=new Set(),blocked=new Set();
  let n=0;
  function add(id,name){
    rows.set(id,{id,name,enabled:true,revision:'r'+ ++n,qqBound:true,qqPaused:false,model:'default',
      endpoint:'http://127.0.0.1:7171/v1',customProtocol:'chat',customModel:'private-model',
      useEnv:true,useDeepLocal:false,hasOpenAI:true,hasCustom:true,hasDeepSeek:false,
      personality:'人设',voiceStyle:'语气',avatar:'silver',greeting:'欢迎',chatSource:'api',callSource:'api'});
    slots.set(id,{phase:'running',running:true,run:randomUUID(),call:{phase:'idle',desktop:false,expiresAt:300},
      stats:{calls:6,tokens:1234,qqState:'online',qqVoiceId:'private-voice',allInput:900}});
    return structuredClone(rows.get(id));
  }
  add(main,'Astra');add(peer,'private-peer');
  const profiles={
    get(id){if(!rows.has(id))throw fault('missing');return structuredClone(rows.get(id));},
    list:()=>[...rows.values()].map(value=>structuredClone(value)),
    save(id,patch,revision){
      if(revision!==rows.get(id).revision)throw fault('conflict');
      Object.assign(rows.get(id),patch,{revision:'r'+ ++n});
      return profiles.get(id);
    },
    setKey(id,provider,value){
      logs.push(['key',id,provider]);
      return profiles.save(id,{hasOpenAI:!!value},rows.get(id).revision);
    },
    add({name}){
      const row=add(third,name);
      Object.assign(slots.get(third),{running:false,phase:'stopped'});
      return row;
    }
  };
  const service={
    status:id=>structuredClone(slots.get(id)),
    activity:async id=>slots.get(id).call.phase==='idle'?'idle':'calling',
    async stop(id){
      const slot=slots.get(id);
      if(slot.call.phase!=='idle')throw fault('calling');
      if(slot.running)logs.push(['stop',id]);
      slot.running=false;slot.phase='stopped';
    },
    async start(id){
      const slot=slots.get(id);
      if(slot.running)return;
      if(!rows.get(id).enabled)throw fault('disabled');
      slot.running=true;slot.phase='running';slot.run=randomUUID();
      logs.push(['start',id,rows.get(id).name]);
    }
  };
  const host={profiles,service,localRoot:join(tmpdir(),'db3-empty-assets-'+randomUUID()),offline:false,draining:()=>false,events:{
    emit(item){events.push(item);for(const cb of listeners)cb(item);},
    subscribe(cb){listeners.add(cb);return ()=>listeners.delete(cb);}
  }};
  const settings={
    view:(_id,ctx)=>({mode:ctx.remote?'phone':'desktop'}),
    async run(id,action,params,ctx){
      logs.push([action,id,params,ctx]);
      if(action==='memory')return {result:'ok',revision:'m1',notes:['模拟私聊']};
      return {result:'ok'};
    }
  };
  const connections={
    busy:id=>id?blocked.has(id):blocked.size>0,
    close:async()=>{},
    status:()=>({phase:'pair',pin:'54321876'}),
    run:async(id,action)=>{logs.push([action,id]);return {phase:'done'};}
  };
  return {host,settings,connections,logs,events,rows,slots,blocked,listeners};
}
function fixture(t){
  const base=fakeHost();
  const api=createManagement(base.host,{...base,devices:()=>({devices:[]}),retryMs:10});
  t.after(()=>api.close());
  const send=(method,path=url,session=desktop,body,match,query)=>api.request({method,path,session,body,match,query});
  const command=(action,params={},session=desktop,id=main,requestId=randomUUID())=>
    send('POST',list+'/'+id+'/commands',session,{action,params,requestId});
  const operation=(id,session=desktop)=>send('GET','/v1/operations/'+id,session).then(r=>r.data);
  async function complete(result,session=desktop){
    for(let i=0;i<100;i++){
      const row=await operation(result.data.id,session);
      if(row.status!=='running')return row;
      await tick();
    }
    assert.fail('operation did not settle');
  }
  return {...base,api,send,command,operation,complete};
}

test('isolated phone grants filter the roster, detailed fields, settings and actions',async t=>{
  const {send,command,logs}=fixture(t);
  const read=phone();
  const roster=(await send('GET',list,read)).data;
  assert.deepEqual(roster.companions.map(p=>p.id),[main]);
  assert.doesNotMatch(JSON.stringify(roster),privateText);
  const row=(await send('GET',url,read)).data;
  assert.equal(row.profile.personality,undefined);
  assert.equal(row.state.stats.tokens,1234);
  assert.equal(row.state.run,undefined);
  assert.doesNotMatch(JSON.stringify(row),privateText);
  assert.equal((await send('GET',url+'/settings',read)).data.mode,undefined);
  for(const path of [list+'/'+peer,list+'/'+peer+'/memory',url+'/qq',url+'/memory','/v1/devices'])
    await assert.rejects(send('GET',path,read),denied);
  await assert.rejects(send('POST',list,all,{name:'新伙伴'}),denied);
  await assert.rejects(send('PATCH',url,read,{name:'改名'},row.revision),denied);
  await assert.rejects(send('PUT',url+'/credential',all,{provider:'openai',value:'fake',confirm:true},row.revision),denied);
  for(const action of ['preference','memory','call'])await assert.rejects(command(action,{},read),denied);
  for(const action of ['models','start','reload','stop','qq.scan','qq.confirm','qq.pause','voiceImport',
    'voiceEdit','audition','nativeVoice','phoneTunnel','avatarStudio','bili'])
    await assert.rejects(command(action,{},all),denied);
  for(const action of ['desktop-wake','desktop-pet']){
    await assert.rejects(command('call',{action},desktop),denied);
    await assert.rejects(command('call',{action},all),denied);
  }
  await assert.rejects(command('memory',{action:'export'},all),denied);
  assert.deepEqual(logs,[]);
});

test('remote edits and memory use independent grants, without credentials or provider changes',async t=>{
  const {send,command,complete,logs}=fixture(t);
  const edit=phone('edit'),row=(await send('GET',url,edit)).data;
  assert.equal(row.profile.personality,'人设');
  assert.doesNotMatch(JSON.stringify(row),privateText);
  assert.equal((await send('GET',url+'/settings',edit)).data.mode,'phone');
  for(const key of ['endpoint','customProtocol','customModel','enabled','useEnv','chatSource','callSource','auxSource','openaiKey'])
    await assert.rejects(send('PATCH',url,edit,{[key]:'invalid'},row.revision),denied);
  const saved=await send('PATCH',url,edit,{greeting:'欢迎回来'},row.revision);
  assert.equal(saved.data.profile.greeting,'欢迎回来');
  assert.doesNotMatch(JSON.stringify(saved.data),privateText);
  await assert.rejects(send('GET',url+'/memory',edit),denied);
  const memory=phone('memory');
  const reply=await send('GET',url+'/memory',memory,undefined,undefined,new URLSearchParams('section=turns&page=2&q=鱼'));
  assert.equal(reply.etag,'m1');
  assert.deepEqual(logs.at(-1),['memory',main,{action:'list',section:'turns',page:2,query:'鱼'},{remote:true,deviceId:memory.id}]);
  await assert.rejects(command('call',{action:'new'},memory),denied);
  const call=phone('call'),op=await command('call',{action:'new'},call);
  assert.equal((await complete(op,call)).status,'done');
  assert.deepEqual(logs.at(-1),['call',main,{action:'new'},{remote:true,deviceId:call.id}]);
});

test('a phone with only call access can pick up its own invitation after asynchronous setup',async t=>{
  const {send,settings}=fixture(t);
  const caller=phone('call');
  settings.view=(_id,ctx)=>({preferences:{private:'not-shared'},call:{
    phase:'ready',...(ctx.deviceId===caller.id&&ctx.remote?{owned:true,phoneUrl:'https://invite.invalid/#synthetic'}:{owned:false})}});
  const own=await send('GET',url+'/settings',caller);
  assert.equal(own.data.call.phoneUrl,'https://invite.invalid/#synthetic');
  assert.equal(own.data.preferences,undefined);
  const peerDevice=await send('GET',url+'/settings',{...caller,id:'other-device'});
  assert.equal(peerDevice.data.call.phoneUrl,undefined);
  assert.equal((await send('GET',url+'/settings',phone())).data.call.phoneUrl,undefined);
});

test('stale forms and unconfirmed credential replacement never mutate or reload a companion',async t=>{
  const {send,logs,events,rows}=fixture(t);
  const initial=await send('GET');
  assert.equal(initial.etag,initial.data.profile.revision);
  await assert.rejects(send('PATCH',url,desktop,{name:'test'}),{status:428,code:'revision'});
  const payload={provider:'openai',value:'private-test'};
  for(const extra of [{},{confirm:'yes'},{confirm:true,extra:true}])
    await assert.rejects(send('PUT',url+'/credential',desktop,{...payload,...extra},initial.etag),{status:403,code:'confirm'});
  assert.deepEqual(logs,[]);
  const saved=await send('PATCH',url,desktop,{name:'新名字'},initial.etag);
  assert.notEqual(saved.etag,initial.etag);
  assert.equal(rows.get(main).name,'新名字');
  const before=logs.length;
  for(const [method,path,body] of [['PATCH',url,{name:'旧表单'}],['PUT',url+'/credential',{...payload,confirm:true}]]){
    const stale=await send(method,path,desktop,body,initial.etag);
    assert.equal(stale.status,412);
    assert.deepEqual(stale.data,{error:'conflict',revision:saved.etag});
  }
  assert.equal(logs.length,before);
  const updated=await send('PUT',url+'/credential',desktop,{...payload,confirm:true},saved.etag);
  assert.equal(updated.status,200);
  assert.doesNotMatch(JSON.stringify([updated,events]),/private-test/);
  assert.equal(logs.filter(([action])=>action==='key').length,1);
  await assert.rejects(send('POST',list,desktop,{name:'test',model:'other'}),{status:400});
  assert.equal((await send('POST',list,desktop,{name:'测试伙伴'})).status,201);
  assert.deepEqual(logs.at(-1),['start',third,'测试伙伴']);
});

test('several in-call saves survive a duplicate start and the retire race, then apply the newest snapshot once',async t=>{
  const {host,send,command,complete,slots,logs,rows}=fixture(t);
  const slot=slots.get(main),other=slots.get(peer).run;
  slot.call.phase='active';
  for(const name of ['第一次','最后一次']){
    const saved=await send('PATCH',url,desktop,{name},rows.get(main).revision);
    assert.equal(saved.data.state.apply,'pending');
  }
  assert.equal((await complete(await command('start'))).error,'busy');
  assert.equal((await send('GET')).data.state.apply,'pending');
  assert.deepEqual(logs,[]);
  const stop=host.service.stop;
  let blocked=true;
  host.service.stop=async id=>{
    if(blocked){blocked=false;throw fault('busy');}
    return stop(id);
  };
  slot.call.phase='idle';
  for(let i=0;i<120&&logs.length<2;i++)await delay(10);
  assert.equal(blocked,false);
  assert.equal((await send('GET')).data.state.apply,'');
  assert.deepEqual(logs,[['stop',main],['start',main,'最后一次']]);
  assert.equal(slots.get(peer).run,other);
});

test('manual start retries a failed apply when the worker is stopped and clears the error only on success',async t=>{
  const {host,send,command,complete,logs,rows}=fixture(t);
  const start=host.service.start;
  let attempts=0;
  host.service.start=async id=>{
    if(++attempts<=2)throw fault('workerExit');
    return start(id);
  };
  const saved=await send('PATCH',url,desktop,{name:'新配置'},rows.get(main).revision);
  assert.equal(saved.data.state.apply,'error');
  assert.equal(saved.data.state.running,false);
  assert.equal((await complete(await command('start'))).error,'workerExit');
  assert.equal((await send('GET')).data.state.apply,'error');
  assert.equal((await complete(await command('start'))).status,'done');
  const current=(await send('GET')).data.state;
  assert.equal(current.apply,'');
  assert.equal(current.running,true);
  assert.deepEqual(logs,[['stop',main],['start',main,'新配置']]);
});

test('manual start cannot clear an apply error while the old worker still runs',async t=>{
  const {host,send,command,complete,logs,rows}=fixture(t);
  host.service.stop=async()=>{throw fault('timeout');};
  const saved=await send('PATCH',url,desktop,{name:'尚未应用'},rows.get(main).revision);
  assert.equal(saved.data.state.apply,'error');
  assert.equal(saved.data.state.running,true);
  assert.equal((await complete(await command('start'))).error,'busy');
  assert.equal((await send('GET')).data.state.apply,'error');
  assert.deepEqual(logs,[]);
});

test('manual stop is sticky, explicit enabling starts the worker, and restarts defer while pairing',async t=>{
  const {slots,send,command,complete,logs,rows,blocked}=fixture(t);
  Object.assign(slots.get(main),{phase:'stopped',running:false});
  const patch=fields=>send('PATCH',url,desktop,fields,rows.get(main).revision);
  await patch({name:'未启动'});
  assert.deepEqual(logs,[]);
  await patch({enabled:false});
  assert.deepEqual(logs,[]);
  await patch({enabled:true});
  assert.deepEqual(logs,[['start',main,'未启动']]);
  blocked.add(main);
  await assert.rejects(patch({name:'不能改'}),{status:409,code:'busy'});
  const result=await complete(await command('reload'));
  assert.equal(result.status,'attention');
  assert.equal(result.error,'busy');
  assert.equal(logs.length,1);
});

test('commands deduplicate by device, companion, action and normalized parameters, and recheck grants on lookup',async t=>{
  const {command,complete,operation,logs}=fixture(t);
  const session=phone('memory'),key=randomUUID(),params={action:'save',entry:{text:'内容',key:'item'}};
  const first=await command('memory',params,session,main,key);
  assert.equal(first.status,202);
  const replay=await command('memory',{entry:{key:'item',text:'内容'},action:'save'},session,main,key);
  assert.equal(replay.data.id,first.data.id);
  assert.equal((await complete(first,session)).status,'done');
  const final=await command('memory',params,session,main,key);
  assert.equal(final.status,200);
  assert.equal(logs.length,1);
  await assert.rejects(command('memory',{action:'delete'},session,main,key),{code:'conflict',status:409});
  await assert.rejects(operation(first.data.id,phone()),denied);
  await assert.rejects(operation(first.data.id,desktop),{code:'missing',status:404});
  await assert.rejects(command('memory',params,session,main,'short'),{status:400});
  const other=await command('memory',params,desktop,main,key);
  assert.notEqual(other.data.id,first.data.id);
  await complete(other);
  assert.equal(logs.length,2);
});

test('a long command blocks concurrent writes for its own companion but not hang-up, cancellation or a peer',async t=>{
  const {send,settings,command,complete,api,rows}=fixture(t);
  const gate=Promise.withResolvers();
  const base=settings.run;
  settings.run=async(...args)=>{
    if(args[1]==='voiceEdit')await gate.promise;
    return base(...args);
  };
  const pending=await command('voiceEdit',{op:'preview'});
  try{
    assert.ok(api.busy());
    await assert.rejects(send('PATCH',url,desktop,{name:'不覆盖'},rows.get(main).revision),{status:409,code:'busy'});
    assert.equal((await complete(await command('preference'))).error,'busy');
    assert.equal((await complete(await command('call',{action:'end'}))).status,'done');
    assert.equal((await complete(await command('qq.cancel'))).status,'done');
    assert.equal((await complete(await command('preference',{},desktop,peer))).status,'done');
  }finally{gate.resolve();}
  assert.equal((await complete(pending)).status,'done');
});

test('operation history expires only after completion, drops error text and drains outstanding work on close',async()=>{
  let time=0;
  const ops=createOperations({now:()=>time}),gate=Promise.withResolvers();
  const data={action:'call',requestId:randomUUID()};
  const job=ops.start(desktop,main,data,async()=>{await gate.promise;throw Error('private-diagnostic');});
  time=15*60000;
  assert.equal(ops.get(desktop,job.id).status,'running');
  gate.resolve();await tick();
  const result=ops.get(desktop,job.id);
  assert.equal(result.error,'failed');
  assert.doesNotMatch(JSON.stringify(result),privateText);
  for(const error of [null,fault('private-note')]){
    const row=ops.start(desktop,main,{...data,requestId:randomUUID()},()=>Promise.reject(error));
    await tick();
    assert.equal(ops.get(desktop,row.id).error,'failed');
  }
  time+=11*60000;
  assert.throws(()=>ops.get(desktop,job.id),{status:404});
  const other=Promise.withResolvers();
  ops.start(desktop,main,data,()=>other.promise);
  const done=ops.close();
  assert.ok(ops.busy());
  other.resolve('ok');
  await done;
  assert.equal(ops.busy(),false);
});

test('evicting a bulky operation result preserves its request identity without replaying the command',async t=>{
  const ops=createOperations();
  t.after(()=>ops.close());
  const sound='0'.repeat(5*1024*1024);
  const input={action:'audition',requestId:randomUUID(),params:{voiceId:'speaker'}};
  let applied=0;
  const go=()=>{applied++;return {sound};};
  const original=ops.start(desktop,main,input,go);
  for(let i=0;i<4;i++)ops.start(desktop,main,{...input,requestId:randomUUID()},go);
  await tick();
  const retried=ops.start(desktop,main,input,go);
  assert.equal(retried.id,original.id);
  assert.equal(retried.error,'expired');
  assert.equal(retried.result,undefined);
  assert.equal(applied,5);
});

// The synthetic HTTPS origin is only an HTTP Host header. Both TCP listeners
// and the test clients below are pinned to the local IPv4 loopback address.
async function portNumber(){
  const probe=createServer();
  await new Promise((ok,fail)=>probe.once('error',fail).listen(0,'127.0.0.1',ok));
  const {port}=probe.address();
  await new Promise(done=>probe.close(done));
  return port;
}
function client(listener,remote){
  const site=new URL(remote||listener),address=new URL(listener);
  assert.equal(address.hostname,'127.0.0.1');
  let cookie,csrf;
  async function http(path,method='GET',body){
    const text=body&&JSON.stringify(body);
    return new Promise((ok,fail)=>{
      const request=sendHttp({hostname:'127.0.0.1',port:Number(address.port),method,path,agent:false,headers:{
        Host:site.host,...(remote&&{'X-Forwarded-Proto':'https'}),
        ...(method!=='GET'&&{Origin:site.origin,'Content-Type':'application/json'}),
        ...(text&&{'Content-Length':Buffer.byteLength(text)}),
        ...(cookie&&{Cookie:cookie,'X-CSRF-Token':csrf})
      }},response=>{
        let raw='';
        response.setEncoding('utf8');
        response.on('data',part=>raw+=part);
        response.once('error',fail);
        response.once('end',()=>{
          try{
            const data=JSON.parse(raw);
            if(response.headers['set-cookie'])cookie=response.headers['set-cookie'][0].split(';')[0];
            if(data.csrf)csrf=data.csrf;
            ok({status:response.statusCode,data});
          }catch(e){fail(e);}
        });
      });
      request.setTimeout(5000,()=>request.destroy(Error('local loopback timeout')));
      request.once('error',fail);
      request.end(text);
    });
  }
  return {http,claim:link=>http('/v1/session','POST',{token:new URL(link).hash.slice(1)})};
}

test('portal stays private until enabled and revoked devices lose access to in-flight and saved results',async t=>{
  const {host,settings,connections,listeners}=fakeHost();
  const portal=createPortal(host,{settings,connections,assets:new Map()});
  t.after(()=>portal.close());
  const {dispatch}=portal;
  assert.deepEqual(await dispatch({action:'devices'}),{enabled:false,devices:[]});
  assert.equal(listeners.size,0);
  await assert.rejects(dispatch({action:'pair'}),{code:'unavailable'});
  const first=await dispatch({action:'web'}),local=client(first.url);
  assert.equal((await local.claim(first.url)).status,200);
  assert.equal((await local.http('/v1/devices')).data.enabled,false);
  assert.equal((await local.http('/v1/devices/pair','POST',{})).status,409);
  const origin='https://phone.example.invalid',enable={action:'remote-on',origin,port:await portNumber()};
  await assert.rejects(dispatch({...enable,confirm:'false'}),{code:'confirm'});
  const info=await dispatch({...enable,confirm:true});
  assert.equal(info.origin,origin);
  assert.equal(listeners.size,2);
  const mobile=client(info.listener,origin);
  const ticket=await dispatch({action:'pair'});
  assert.equal((await mobile.claim(ticket.url)).data.pending,true);
  assert.equal((await mobile.http(list)).status,403);
  const address='/v1/devices/'+ticket.id;
  const grant={name:'试用手机',grants:{[main]:['memory']}};
  await assert.rejects(dispatch({action:'approve',id:ticket.id,...grant,confirm:'false'}));
  assert.equal((await local.http(address,'PATCH',grant)).status,403);
  assert.equal((await local.http(address,'PATCH',{...grant,confirm:true})).status,200);
  assert.equal((await mobile.http('/v1/session')).data.pending,false);
  assert.deepEqual((await mobile.http(list)).data.companions.map(p=>p.id),[main]);
  assert.equal((await mobile.http('/v1/devices')).status,403);
  assert.equal((await mobile.http(url+'/qq')).status,403);
  const job=await mobile.http(url+'/commands','POST',{action:'memory',requestId:randomUUID(),params:{action:'list'}});
  assert.equal(job.status,202);
  const operation='/v1/operations/'+job.data.id;
  assert.equal((await mobile.http(operation)).data.status,'done');
  assert.equal((await local.http(operation)).status,404);
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  settings.run=async()=>{entered.resolve();await release.promise;return {notes:['private-late-result']};};
  const request=mobile.http(url+'/memory');
  try{
    await Promise.race([entered.promise,request.then(()=>assert.fail('revocation request should still be in flight'))]);
    assert.equal((await local.http(address,'DELETE',{confirm:true})).data.revoked,true);
    const denied=await request;
    assert.equal(denied.status,401);
    assert.doesNotMatch(JSON.stringify(denied),privateText);
  }finally{release.resolve();}
  assert.equal((await mobile.http(operation)).status,401);
  assert.equal((await mobile.http(list)).status,401);
  const unused=await local.http('/v1/devices/pair','POST',{});
  assert.ok(unused.data.matrix.every(row=>/^[01]+$/.test(row)));
  assert.equal(unused.data.url,undefined);
  assert.equal((await local.http('/v1/devices/'+unused.data.id,'DELETE',{confirm:true})).data.revoked,true);
  assert.equal((await dispatch({action:'remote-off'})).enabled,false);
  assert.equal(listeners.size,1);
  assert.equal((await local.http(list)).status,200);
  await dispatch({action:'web-off'});
  assert.equal(listeners.size,0);
  await portal.close();
  await assert.rejects(dispatch({action:'web'}),{code:'closed'});
});
