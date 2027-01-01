import test from 'node:test';
import assert from 'node:assert/strict';
import {once,EventEmitter} from 'node:events';
import {createServer} from 'node:http';
import {Socket} from 'node:net';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {apiRoute,networkFailure} from '../../providers/subscription/network.mjs';
import {saveProxy} from '../../providers/subscription/proxy-settings.mjs';
import {defaultServices} from '../../providers/subscription/proxy.mjs';
import {createProvider,listModels} from '../../providers/llm/provider.mjs';
import {connectLive} from '../../providers/realtime/live-model.mjs';
import {makeVoice} from '../../providers/realtime/native-voice.mjs';
import {liveClip} from '../../providers/realtime/native-preview.mjs';

const url='https://api.openai.com/v1/models';
const manual={mode:'manual',address:'127.0.0.1:7890'};
const signal=()=>AbortSignal.timeout(3500);

test('Windows, environment overrides, NO_PROXY and per-service scope agree for HTTPS and WSS',async()=>{
  const system={platform:'win32',readSystem:()=>({ProxyEnable:1,ProxyServer:'127.0.0.1:7890',
    ProxyOverride:'*.lan;10.*;192.168.*.*'})};
  const pick=async(target=url,service='api',proxy={mode:'auto'},env={})=>
    (await apiRoute(service,target,{proxy,env,system})).source;
  assert.equal(await pick(),'system');
  assert.equal(await pick('wss://api.openai.com/v1/live/sessions'),'system');
  for(const target of ['https://model.lan','https://192.168.0.8','https://10.1.2.3'])assert.equal(await pick(target),'direct');
  for(const target of ['http://localhost:8080','https://localhost.','https://127.2.3.4','https://[::1]','https://[::ffff:127.0.0.1]'])
    assert.equal(await pick(target,'custom',{...manual,services:{...defaultServices,custom:true}}),'direct');
  for(const service of ['deepseek','custom']){
    assert.equal(await pick(url,service,manual),'off');
    assert.equal(await pick(url,service,{...manual,services:{...defaultServices,[service]:true}}),'manual');
  }
  for(const key of ['https_proxy','ALL_PROXY','HTTP_PROXY']){
    const env={[key]:'127.0.0.1:6000',NO_PROXY:'test,openai.com:5555'};
    assert.equal(await pick(url,'api',undefined,env),'env');
    assert.equal(await pick(url,'api',undefined,{...env,NO_PROXY:'.openai.com:443'}),'direct');
    assert.equal(await pick(url,'api',undefined,{...env,NO_PROXY:'*'}),'direct');
    assert.equal(await pick(url,'api',manual,{...env,NO_PROXY:'*'}),'manual');
  }
  await assert.rejects(pick(url,'api',undefined,{HTTPS_PROXY:'socks5://secret@proxy:1111'}),{network:'connection'});
  assert.equal(networkFailure(new DOMException('cancelled','AbortError')),undefined);
});

async function fixture(t){
  const home=mkdtempSync(join(tmpdir(),'model-proxy-'));
  const before=process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA=home;
  t.after(()=>{
    if(before===undefined)delete process.env.LOCALAPPDATA;else process.env.LOCALAPPDATA=before;
    rmSync(home,{recursive:true,force:true,maxRetries:3});
  });
  const connections=[],sockets=new Set(),server=createServer((req,res)=>res.end('local'));
  server.on('connection',s=>{sockets.add(s);s.on('close',()=>sockets.delete(s));});
  server.on('connect',(req,s)=>{
    connections.push({url:req.url,headers:req.headers});
    if(req.url==='slow.invalid:443')s.end('HTTP/1.1 504 Gateway Timeout\r\nContent-Length: 0\r\n\r\n');
    else if(req.url!=='stall.invalid:443')s.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{for(const s of sockets)s.destroy();server.close();});
  const {port}=server.address();
  // Even if routing regresses, no DNS, public connection or real credentials.
  const original=Socket.prototype.connect;
  let blocked=0;
  t.mock.method(Socket.prototype,'connect',function(...args){
    const options=Array.isArray(args[0])?args[0][0]:args[0];
    if(options.host!=='127.0.0.1'||Number(options.port)!==port){
      blocked++;
      throw Error('external connection blocked');
    }
    return original.apply(this,args);
  });
  t.after(()=>assert.equal(blocked,0));
  const proxy={mode:'manual',address:'127.0.0.1:'+port};
  saveProxy(proxy);
  return {proxy,connections};
}

test('model, catalog, voice design, Live POST, attach and audition use real CONNECT without exposing API headers',async t=>{
  const {connections,proxy}=await fixture(t);
  const key='fixture-only',body={input:'private prompt'};
  const check=async(fn,host='api.openai.com')=>{
    const n=connections.length;
    await assert.rejects(fn(),e=>networkFailure(e)==='connection'||e.reason==='network');
    assert.equal(connections.length,n+1);
    assert.equal(connections.at(-1).url,host+':443');
  };
  const api=createProvider({chatSource:'api',model:'example',callSource:'api'});
  await check(()=>api(key,body,{signal:signal()}));
  await check(()=>api(key,body,{count:true,signal:signal()}));
  await check(()=>listModels({protocol:'openai'},key));
  await check(()=>makeVoice({name:'voice',prompt:'private'},key,signal()));
  const config={key,sdp:'dummy',context:{},signal:signal(),onClosed:()=>assert.fail('closed before pickup')};
  await check(()=>connectLive(config));
  await check(()=>liveClip(key,{},signal()));
  const n=connections.length;
  await assert.rejects(connectLive({...config,signal:signal(),fetcher:async()=>Response.json({
    session:{id:'dummy'},transport:{sdp:'answer'}})}),{network:'connection'});
  assert.equal(connections.length,n+3);
  saveProxy({...proxy,services:{...defaultServices,deepseek:true,custom:true}});
  await check(()=>listModels({protocol:'deepseek'},key),'api.deepseek.com');
  const model=createProvider({chatSource:'custom',customEndpoint:'https://custom.invalid',customProtocol:'chat',
    localAsr:true,voiceModel:'deepseek-flash',callSource:'deepseek',model:'fixture'},key,undefined,undefined,key);
  await check(()=>model('',body,{signal:signal()}),'custom.invalid');
  await check(()=>model('',{...body,text:{format:{name:'astra_phone_reply'}}},{signal:signal()}),'api.deepseek.com');
  assert.doesNotMatch(JSON.stringify(connections),/fixture|private|authorization/i);
  const local='http://'+proxy.address;
  const direct=await apiRoute('custom',local);
  assert.equal(await (await direct.fetch(local,{signal:signal()})).text(),'local');
  assert.equal(connections.length,n+6);
});

test('a proxy that accepts TCP and stalls before the WebSocket handshake times out',async t=>{
  const {proxy,connections}=await fixture(t);
  const target='wss://stall.invalid/attach';
  const route=await apiRoute('api',target,{proxy});
  const ws=route.socket(target,{handshakeTimeout:180});
  const [error]=await once(ws,'error',{signal:signal()});
  assert.equal(networkFailure(error),'timeout');
  assert.equal(connections[0].url,'stall.invalid:443');
  const slow='https://slow.invalid/';
  const api=await apiRoute('api',slow,{proxy});
  await assert.rejects(api.fetch(slow,{signal:signal()}),{network:'timeout'});
});

test('a sideband timeout reaches the pickup error handler without ending its HTTP server first',async()=>{
  let posts=0,closed=0;
  class TimeoutSocket extends EventEmitter{
    constructor(){
      super();
      queueMicrotask(()=>{this.emit('error',Error('Opening handshake has timed out'));this.emit('close');});
    }
    terminate(){}
  }
  await assert.rejects(connectLive({key:'fake',sdp:'mock',context:{},signal:signal(),Socket:TimeoutSocket,
    fetcher:async()=>{posts++;return Response.json({session:{id:'dummy'},transport:{sdp:'answer'}});},
    onClosed:()=>closed++}),{network:'timeout',code:'ETIMEDOUT'});
  assert.equal(posts,1);
  assert.equal(closed,0);
});
