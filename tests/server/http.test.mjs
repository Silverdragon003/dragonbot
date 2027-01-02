import test from 'node:test';
import assert from 'node:assert/strict';
import {request as httpRequest} from 'node:http';
import {randomUUID} from 'node:crypto';
import {createManagementHttp} from '../../apps/server/http.mjs';

// Only the TCP endpoint below is used. The reserved DNS name is a synthetic
// Host header for an already-terminated HTTPS proxy, never a network target.
const external='https://console.example.test:8443',other='5'.repeat(32);
const assets=new Map([
  ['/',{type:'text/html; charset=utf-8',bytes:Buffer.from('<h1>管理页</h1>')}],
  ['/app.js',{type:'text/javascript',bytes:Buffer.from('void 0;')}]
]);
const fault=code=>({code});
async function fixture(t,{phone=false,request,portrait}={}){
  const calls=[],listeners=new Set();
  let time=1700000000000;
  const service=createManagementHttp({assets,portrait,now:()=>time,remote:phone?{origin:external}:undefined,
    events:{subscribe(fn){listeners.add(fn);return ()=>listeners.delete(fn);}},
    request:async input=>{
      calls.push(input);
      return request?request(input):{data:{ok:true}};
    }});
  t.after(()=>service.close());
  const base=await service.listen(),origin=phone?external:base;
  assert.match(base,/^http:\/\/127\.0\.0\.1:\d+$/);
  function send(path,{method='GET',session,body,headers={},raw,stream=false,signal}={}){
    const payload=raw??(body===undefined?undefined:JSON.stringify(body));
    const h={Host:new URL(origin).host,...(phone?{'X-Forwarded-Proto':'https'}:{}),
      ...(method!=='GET'?{Origin:origin,'Content-Type':'application/json'}:{}),
      ...(payload===undefined?{}:{'Content-Length':Buffer.byteLength(payload)}),
      ...(session?{Cookie:session.cookie,'X-CSRF-Token':session.data.csrf}:{}),...headers};
    for(const name of Object.keys(h))if(h[name]===undefined)delete h[name];
    return new Promise((resolve,reject)=>{
      const req=httpRequest(base,{method,path,headers:h,agent:false,signal},res=>{
        if(stream&&res.statusCode===200){resolve(res);return;}
        res.on('error',reject);
        let text='';
        res.setEncoding('utf8').on('data',chunk=>text+=chunk);
        res.once('end',()=>{
          const protectedBody=res.headers['content-type']?.includes('application/json');
          const fields=res.headers['set-cookie']?.[0]?.split(';');
          resolve({status:res.statusCode,headers:res.headers,cookie:fields?.[0],data:protectedBody?JSON.parse(text):text});
        });
      });
      req.once('error',reject);
      req.setTimeout(4000,()=>req.destroy(Error('test request timed out')));
      req.end(payload);
    });
  }
  const claim=url=>send('/v1/session',{method:'POST',body:{token:new URL(url).hash.slice(1)}});
  const emit=data=>{for(const listener of listeners)listener(data);};
  return {base,service,send,calls,listeners,emit,claim,advance:ms=>{time+=ms;}};
}
async function watch(f,session,last){
  const res=await f.send('/v1/events',{stream:true,session,headers:{'Last-Event-ID':last}});
  assert.match(res.headers['content-type'],/^text\/event-stream/);
  const stream=res.setEncoding('utf8')[Symbol.asyncIterator]();
  let text='';
  async function next(){
    for(;;){
      const split=text.indexOf('\n\n');
      if(split>=0){
        const chunk=text.slice(0,split);text=text.slice(split+2);
        if(chunk.startsWith(':'))continue;
        const parsed=/^id: (\d+)\ndata: (.*)$/.exec(chunk);
        return {seq:Number(parsed[1]),event:JSON.parse(parsed[2])};
      }
      const {value,done}=await stream.next();
      if(done)return null;
      text+=value;
    }
  }
  return {next,close:()=>res.destroy()};
}

test('management serves only its asset map. Tickets stay in fragments, authenticate once, and expire',async t=>{
  const f=await fixture(t),{service,send,claim}=f;
  const page=await send('/');
  assert.equal(page.status,200);assert.equal(page.data,'<h1>管理页</h1>');
  assert.equal(page.headers['cache-control'],'no-store');
  assert.match(page.headers['content-security-policy'],/frame-ancestors 'none'/);
  assert.match(page.headers['content-security-policy'],/script-src 'self'/);
  assert.equal(page.headers['referrer-policy'],'no-referrer');
  assert.equal(page.headers['set-cookie'],undefined);
  assert.equal((await send('/app.js')).data,'void 0;');
  assert.equal((await send('/no-file')).status,404);
  assert.equal((await send('/../app.js')).status,400);
  assert.equal((await send('/%2e%2e/app.js')).status,400);
  assert.equal((await send('/v1/session')).status,401);
  assert.equal((await send('/v1/companions')).status,401);
  assert.throws(()=>service.pair(),fault('unavailable'));
  const url=service.ticket(),token=new URL(url).hash.slice(1);
  assert.ok(url.startsWith(f.base+'/#'));assert.ok(token.length>=32);
  assert.equal((await send('/?token='+token)).status,400);
  const session=await claim(url);
  assert.equal(session.status,200);
  assert.equal(session.data.protocol,1);
  assert.equal(session.data.remote,false);assert.equal(session.data.pending,false);
  assert.ok(session.data.csrf);assert.notEqual(session.data.id,session.data.csrf);
  assert.match(session.headers['set-cookie'][0],/HttpOnly; SameSite=Strict/);
  assert.ok(!session.headers['set-cookie'][0].includes(token));
  assert.ok(!JSON.stringify(session.data).includes(session.cookie.split('=')[1]));
  assert.equal((await claim(url)).status,401);
  const restored=await send('/v1/session',{session});
  assert.deepEqual(restored.data,session.data);
  assert.equal((await send('/v1/session',{session,method:'DELETE',headers:{'X-CSRF-Token':undefined}})).status,403);
  const signedOut=await send('/v1/session',{session,method:'DELETE'});
  assert.match(signedOut.headers['set-cookie'][0],/Max-Age=0/);
  assert.equal((await send('/v1/session',{session})).status,401);
  const expired=service.ticket();
  f.advance(2*60000);
  assert.equal((await claim(expired)).status,401);
  const old=await claim(service.ticket());
  f.advance(12*60*60000);
  assert.equal((await send('/v1/companions',{session:old})).status,401);
  assert.equal(f.calls.length,0);
});

test('Host, Origin, JSON, forwarded headers and CSRF are checked before dispatch',async t=>{
  const f=await fixture(t),url=f.service.ticket(),{send}=f;
  const body={token:new URL(url).hash.slice(1)};
  for(const [headers,status] of [
    [{Host:'other.example.test'},403],[{Origin:undefined},403],[{Origin:'null'},403],[{Origin:external},403],
    [{'X-Forwarded-Proto':'https'},403],[{'X-Forwarded-For':'127.0.0.1'},403],[{'Sec-Fetch-Site':'cross-site'},403],
    [{'Content-Type':'text/plain'},415],[{'Content-Type':'application/x-www-form-urlencoded'},415]
  ])assert.equal((await send('/v1/session',{method:'POST',headers,body})).status,status);
  assert.equal((await send('/v1/session',{method:'POST',raw:'{'})).status,400);
  assert.equal((await send('/v1/session',{method:'POST',raw:'x'.repeat(1300)})).status,413);
  assert.equal((await send('/v1/session',{method:'POST',body:[]})).status,400);
  const session=await f.claim(url);
  assert.equal(session.status,200);
  for(const headers of [{Origin:'https://other.example.test'},{Host:'127.0.0.1'},{
    'Sec-Fetch-Site':'same-site'}])
    assert.equal((await send('/v1/session',{session,headers})).status,403);
  for(const method of ['POST','PATCH','PUT','DELETE']){
    for(const headers of [{Origin:undefined},{'X-CSRF-Token':undefined},{'X-CSRF-Token':'wrong'}])
      assert.equal((await send('/v1/companions/astra',{session,method,headers,body:{}})).status,403);
  }
  const cors=await send('/v1/session',{method:'OPTIONS',headers:{Origin:external}});
  assert.equal(cors.status,405);assert.equal(cors.headers['access-control-allow-origin'],undefined);
  assert.equal((await send('/v1/events',{session,method:'PATCH'})).status,405);
  assert.equal((await send('/v1/session',{headers:{Cookie:session.cookie+'; '+session.cookie}})).status,401);
  assert.equal(f.calls.length,0);
});

test('dispatch passes JSON, query, opaque version, identity and cancellation, and never echoes internal errors',async t=>{
  const f=await fixture(t,{request:input=>{
    if(input.path==='/v1/busy')throw Object.assign(Error('sensitive reply here'),{code:'busy',status:409});
    if(input.path==='/v1/server')throw Object.assign(Error('private'),{code:'not a public error',status:302});
    return {status:412,data:{revision:'new'},etag:'new'};
  }});
  const session=await f.claim(f.service.ticket());
  const target='/v1/companions/astra?section=turns&tag=a&tag=b';
  const res=await f.send(target,{method:'PATCH',session,headers:{'If-Match':'"old"'},body:{name:'日月'}});
  assert.equal(res.status,412);assert.equal(res.headers.etag,'"new"');assert.deepEqual(res.data,{revision:'new'});
  const [input]=f.calls;
  assert.equal(input.method,'PATCH');assert.equal(input.path,'/v1/companions/astra');
  assert.deepEqual(input.query.getAll('tag'),['a','b']);assert.equal(input.match,'old');
  assert.deepEqual(input.body,{name:'日月'});
  assert.deepEqual(input.session,{id:session.data.id,remote:false,grants:{}});
  assert.equal(input.signal.aborted,false);
  for(const malformed of ['*','raw','"a","b"','W/"old"'])
    assert.equal((await f.send(target,{method:'PATCH',session,headers:{'If-Match':malformed}})).status,400);
  assert.equal(f.calls.length,1);
  const e=await f.send('/v1/busy',{session});
  assert.equal(e.status,409);assert.deepEqual(e.data,{error:'busy'});
  const bad=await f.send('/v1/server',{session});
  assert.equal(bad.status,500);assert.deepEqual(bad.data,{error:'internal'});
});

test('remote proxy is opt-in, loopback-only, bound to one HTTPS origin and isolated from local authority',async t=>{
  for(const origin of ['http://example.test','https://user@demo.test','https://demo.test/path',
    'https://demo.test/?secret=x','https://demo.test/#fragment','*'])
    assert.throws(()=>createManagementHttp({remote:{origin}}),fault('origin'));
  const local=await fixture(t),f=await fixture(t,{phone:true});
  assert.throws(()=>f.service.ticket(),fault('unavailable'));
  const pair=f.service.pair();
  assert.ok(pair.url.startsWith(external+'/#'));
  const localUrl=local.service.ticket();
  assert.equal((await f.claim(localUrl)).status,401);
  assert.equal((await local.claim(pair.url)).status,401);
  const host=await local.claim(localUrl);
  assert.equal((await f.send('/v1/session',{session:host})).status,401);
  for(const headers of [{Host:new URL(f.base).host},{'X-Forwarded-Proto':undefined},{'X-Forwarded-Proto':'http'},
    {'X-Forwarded-Proto':'https,http'},{'X-Forwarded-Host':'other.example.test'},{Forwarded:'proto=https'}])
    assert.equal((await f.send('/',{headers})).status,403);
  assert.equal((await f.send('/',{headers:{'X-Forwarded-Host':new URL(external).host}})).status,200);
  const phone=await f.claim(pair.url);
  assert.equal(phone.status,200);assert.equal(phone.data.id,pair.id);
  assert.match(phone.headers['set-cookie'][0],/^__Host-.* Path=\/; Secure; HttpOnly; SameSite=Strict/);
  assert.equal(phone.data.pending,true);assert.equal(phone.data.remote,true);
  assert.equal((await f.claim(pair.url)).status,401);
  assert.equal((await local.send('/v1/session',{session:phone})).status,401);
  for(const path of ['/v1/companions','/v1/events'])assert.equal((await f.send(path,{session:phone})).status,403);
  assert.equal(f.calls.length,0);
  const [pending]=f.service.devices();
  assert.equal(pending.id,pair.id);assert.equal(pending.pending,true);
  assert.equal(pending.csrf,undefined);assert.equal(pending.key,undefined);
  for(const grants of [{unknown:['read']},{astra:['write']},{astra:'read'},{astra:['admin']}])
    assert.throws(()=>f.service.approve(pair.id,{grants}),fault('invalid'));
  const rights={astra:[],[other]:['call','memory']};
  const approved=f.service.approve(pair.id,{name:'测试手机',grants:rights});
  assert.equal(approved.name,'测试手机');
  assert.deepEqual(approved.grants,{astra:['read'],[other]:['read','memory','call']});
  assert.throws(()=>f.service.approve(pair.id,{}),fault('missing'));
  rights.astra.push('edit');
  const fresh=await f.send('/v1/session',{session:phone});
  assert.equal(fresh.data.pending,false);assert.notEqual(fresh.data.csrf,phone.data.csrf);
  assert.deepEqual(fresh.data.grants.astra,['read']);
  assert.equal((await f.send('/v1/companions',{session:phone,method:'POST'})).status,403);
  assert.equal((await f.send('/v1/companions',{session:fresh})).status,200);
  assert.deepEqual(f.calls[0].session,{remote:true,id:pair.id,grants:approved.grants});
  assert.equal(f.service.revoke(pair.id),true);assert.equal(f.service.revoke(pair.id),false);
  assert.equal((await f.send('/v1/session',{session:fresh})).status,401);
  assert.equal((await local.send('/v1/session',{session:host})).status,200);
  assert.equal(f.service.devices().length,0);
});

test('unclaimed and pending codes expire or can be revoked, unselected companions have no grants',async t=>{
  const f=await fixture(t,{phone:true});
  const notClaimed=f.service.pair();
  assert.equal(f.service.revoke(notClaimed.id),true);
  assert.equal((await f.claim(notClaimed.url)).status,401);
  const stale=f.service.pair();
  f.advance(120000);
  assert.equal((await f.claim(stale.url)).status,401);
  const pending=f.service.pair(),session=await f.claim(pending.url);
  f.advance(300000);
  assert.equal((await f.send('/v1/session',{session})).status,401);
  assert.throws(()=>f.service.approve(pending.id,{}),fault('missing'));
  const valid=f.service.pair();
  await f.claim(valid.url);
  assert.deepEqual(f.service.approve(valid.id).grants,{});
});

test('SSE redacts event payloads, filters before sequencing, resumes a gap and requires refresh after retention',async t=>{
  const f=await fixture(t,{phone:true}),pair=f.service.pair();
  const session=await f.claim(pair.url);
  f.service.approve(pair.id,{grants:{astra:['read']}});
  const stream=await watch(f,session),run=randomUUID();
  f.emit({type:'state',id:other,phase:'running'});
  f.emit({type:'message',id:'astra',body:'private'});
  f.emit({type:'state',id:'astra',phase:'running',run,body:'private',apikey:'secret',localUrl:'not a ticket'});
  assert.deepEqual(await stream.next(),{seq:1,event:{type:'state',id:'astra',phase:'running',run}});
  stream.close();
  f.emit({type:'profile',id:'astra',phase:'secret value',run:'private text'});
  f.emit({type:'profile',id:other});
  const replay=await watch(f,session,'1');
  assert.deepEqual(await replay.next(),{seq:2,event:{type:'profile',id:'astra'}});
  replay.close();
  for(let i=0;i<150;i++)f.emit({type:'state',id:'astra',phase:'paused'});
  const reset=await watch(f,session,'1');
  assert.deepEqual(await reset.next(),{seq:152,event:{type:'reset'}});
  const wrong=await watch(f,session,'999');
  assert.deepEqual(await wrong.next(),{seq:152,event:{type:'reset'}});
  f.service.revoke(pair.id);
  assert.equal((await reset.next()).event.type,'expired');assert.equal((await wrong.next()).event.type,'expired');
  assert.equal(await reset.next(),null);assert.equal(await wrong.next(),null);
  assert.equal((await f.send('/v1/events',{session})).status,401);
});

test('revocation aborts a pending response, logout closes updates and listener shutdown detaches subscriptions',async t=>{
  const started=Promise.withResolvers(),work=Promise.withResolvers();
  const f=await fixture(t,{phone:true,request:({signal})=>{started.resolve(signal);return work.promise;}});
  const pair=f.service.pair(),session=await f.claim(pair.url);
  f.service.approve(pair.id,{grants:{astra:['read']}});
  const response=f.send('/v1/companions',{session});
  const signal=await started.promise;
  f.service.revoke(pair.id);
  assert.equal(signal.aborted,true);
  work.resolve({data:{secret:'late result'}});
  assert.deepEqual((await response).data,{error:'unauthorized'});
  const local=await fixture(t),active=await local.claim(local.service.ticket());
  const stream=await watch(local,active);
  assert.equal((await local.send('/v1/session',{session:active,method:'DELETE'})).status,200);
  assert.equal((await stream.next()).event.type,'expired');
  assert.equal(await stream.next(),null);
  await local.service.close();await local.service.close();
  assert.equal(local.listeners.size,0);assert.throws(()=>local.service.ticket(),fault('unavailable'));
  const online=f.service.pair();
  await f.claim(online.url);
  await f.service.close();
  assert.equal(f.listeners.size,0);assert.deepEqual(f.service.devices(),[]);
  assert.throws(()=>f.service.pair(),fault('unavailable'));
});

test('only the local session can open a portrait, and replacement and logout release it',async t=>{
  const path='/v1/companions/astra/portrait',url='http://127.0.0.1:40001/portrait#'+'a'.repeat(48);
  let opened=0,closed=0;
  const portrait=(id,origin)=>{
    assert.equal(id,'astra');assert.equal(origin,f.base);
    opened++;return {url,close:()=>{closed++;}};
  };
  const f=await fixture(t,{portrait}),session=await f.claim(f.service.ticket());
  assert.match((await f.send('/')).headers['content-security-policy'],/frame-src http:\/\/127\.0\.0\.1:\*\/portrait/);
  assert.equal((await f.send(path,{method:'POST'})).status,401);
  const opts={method:'POST',session};
  assert.equal((await f.send(path,{...opts,headers:{'X-CSRF-Token':undefined}})).status,403);
  assert.equal((await f.send(path,{...opts,body:{file:'model.bin'}})).status,400);
  assert.equal((await f.send(path+'?name=other',opts)).status,400);
  assert.equal(opened,0);
  assert.deepEqual((await f.send(path,opts)).data,{url});
  assert.deepEqual((await f.send(path,opts)).data,{url});
  assert.equal(closed,1);
  await f.send('/v1/session',{session,method:'DELETE'});
  assert.equal(closed,2);
  const phone=await fixture(t,{phone:true,portrait}),pair=phone.service.pair(),mobile=await phone.claim(pair.url);
  phone.service.approve(pair.id,{name:'测试手机',grants:{astra:['read','call']}});
  const active=await phone.send('/v1/session',{session:mobile});
  assert.equal((await phone.send(path,{method:'POST',session:active})).status,404);
  assert.doesNotMatch((await phone.send('/')).headers['content-security-policy'],/frame-src/);
  assert.equal(opened,2);
});

test('closing during bind never leaves a listener or a waiting startup promise',async()=>{
  const service=createManagementHttp({});
  const opening=service.listen(),closing=service.close();
  await assert.rejects(opening,fault('unavailable'));
  await closing;
  assert.throws(()=>service.ticket(),fault('unavailable'));
});

test('expiry flushes the final SSE notification; disconnects cancel the dispatched request',async t=>{
  const started=Promise.withResolvers(),disconnected=Promise.withResolvers();
  const f=await fixture(t,{request:async({signal})=>{
    signal.addEventListener('abort',()=>disconnected.resolve(true),{once:true});
    started.resolve();
    await disconnected.promise;
    return {data:{ok:false}};
  }});
  const session=await f.claim(f.service.ticket());
  const controller=new AbortController();
  const pending=f.send('/v1/companions',{session,signal:controller.signal});
  await started.promise;
  controller.abort();
  await assert.rejects(pending,fault('ABORT_ERR'));
  assert.equal(await disconnected.promise,true);
  const stream=await watch(f,session);
  f.advance(12*60*60000);
  f.emit({type:'state',id:'astra',phase:'running'});
  assert.equal((await stream.next()).event.type,'expired');assert.equal(await stream.next(),null);
});

test('the larger local WAV allowance is scoped to authenticated companion command posts',async t=>{
  const f=await fixture(t),session=await f.claim(f.service.ticket());
  const path='/v1/companions/astra/commands';
  const object={clip:'x'.repeat(8*1024*1024)};
  const accepted=await f.send(path,{method:'POST',session,body:object});
  assert.equal(accepted.status,200);
  assert.equal(f.calls[0].body.clip.length,object.clip.length);
  for(const [url,method,count] of [[path,'POST',44],[path,'PATCH',8],['/v1/companions/astra','POST',8],
    ['/v1/companions/bad/commands','POST',8]]){
    const headers={'Content-Length':count*1024*1024+1};
    assert.equal((await f.send(url,{method,session,headers})).status,413);
  }
  const phone=await fixture(t,{phone:true}),pair=phone.service.pair();
  const device=await phone.claim(pair.url);
  phone.service.approve(pair.id,{grants:{astra:['edit']}});
  const fresh=await phone.send('/v1/session',{session:device});
  assert.equal((await phone.send(path,{method:'POST',session:fresh,headers:{'Content-Length':256*1024+1}})).status,413);
  assert.equal(f.calls.length,1);assert.equal(phone.calls.length,0);
});
