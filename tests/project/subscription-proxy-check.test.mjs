import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {mkdtempSync,readdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {projectRoot} from '../../platform/paths.mjs';
import {CodexSession,classify} from '../../providers/subscription/codex.mjs';
import {subscriptionText} from '../../providers/subscription/text.mjs';
import {proxyAction} from '../../providers/subscription/proxy-check.mjs';
import {readProxy,saveProxy} from '../../providers/subscription/proxy-settings.mjs';
import {defaultServices} from '../../providers/subscription/proxy.mjs';

const address='http://127.0.0.1:7890';
const manual={mode:'manual',address},auto={mode:'auto',address:''},off={mode:'off',address:''};
function isolate(t){
  const home=mkdtempSync(join(tmpdir(),'dragonbot-proxy-'));
  const keys=Object.keys(process.env).filter(k=>/^(?:(?:https?|all|no)_proxy|localappdata)$/i.test(k));
  const saved=Object.fromEntries(keys.map(k=>[k,process.env[k]]));
  const clear=()=>{for(const name of Object.keys(process.env))if(/^(?:(?:https?|all|no)_proxy|localappdata)$/i.test(name))delete process.env[name];};
  clear();
  process.env.LOCALAPPDATA=home;
  t.after(()=>{clear();Object.assign(process.env,saved);rmSync(home,{recursive:true,force:true,maxRetries:3});});
  return join(home,'AstraQQ');
}

test('the desktop helper saves only a validated manual address and never persists inherited credentials',t=>{
  const root=isolate(t);
  const run=(action,proxy)=>{
    const p=spawnSync(process.execPath,[join(projectRoot,'apps','server','companion-tools.mjs')],{
      windowsHide:true,encoding:'utf8',timeout:10000,input:JSON.stringify({action,proxy})+'\n',
      env:{SystemRoot:process.env.SystemRoot??'',LOCALAPPDATA:process.env.LOCALAPPDATA,
        DRAGONBOT_MANAGED_ROOT:root,HTTPS_PROXY:'http://private:do-not-print@localhost:8811'}});
    assert.equal(p.status,0,p.stderr);
    assert.doesNotMatch(p.stdout+p.stderr,/private|do-not-print/);
    return JSON.parse(p.stdout);
  };
  assert.deepEqual(run('proxyRead'),{ok:true,source:'env',proxy:auto});
  assert.deepEqual(run('proxySave',{mode:'manual',address:'127.0.0.1:7890'}),{ok:true,source:'manual',proxy:manual});
  assert.deepEqual(run('proxyRead').proxy,manual);
  assert.deepEqual(run('proxySave',{mode:'manual',address:'private:do-not-print@host:1234'}),{ok:false,reason:'invalid'});
  assert.deepEqual(readProxy(root),manual);
  assert.deepEqual(run('proxySave',{mode:'off',address}),{ok:true,source:'off',proxy:off});
  assert.deepEqual(run('proxySave',auto),{ok:true,source:'env',proxy:auto});
  assert.deepEqual(readdirSync(root),['subscription-proxy.json']);
  const file=join(root,'subscription-proxy.json');
  assert.deepEqual(JSON.parse(readFileSync(file)),auto);
  writeFileSync(file,'{broken');
  assert.deepEqual(run('proxyRead'),{ok:false,reason:'storage'});
  assert.deepEqual(run('proxySave',off).proxy,off);
});

// A real stdio child mirroring the Codex protocol. No Codex installation,
// service, proxy listener, login or outbound socket is used. A cached login
// succeeds even when the text turn cannot reach the simulated service.
function cli(t){
  const calls=[];
  const child=[
    "const lines=require('node:readline').createInterface({input:process.stdin});",
    "const send=o=>console.log(JSON.stringify(o));",
    "const connected=process.env.HTTPS_PROXY==="+JSON.stringify(address)+";",
    "lines.on('line',line=>{",
    " const {method,params,id}=JSON.parse(line); if(!id)return;",
    " if(method==='account/read')return send({id,result:{account:{type:'chatgpt'}}});",
    " if(method==='thread/start')return send({id,result:{thread:{ephemeral:true,id:'one'},sandbox:{type:'readOnly'}}});",
    " if(method!=='turn/start')return send({id,result:{}});",
    " const input=JSON.parse(params.input[0].text);",
    " if(input.length!==1||input[0].text!=='请只回复 OK')return send({id,error:{message:'invalid request'}});",
    " if(!connected)return send({id,error:{message:'request timed out at private.invalid'}});",
    " send({id,result:{}});",
    " send({method:'turn/completed',params:{threadId:'one',turn:{status:'completed',items:[{type:'agentMessage',text:'private reply'}]}}});",
    "});"
  ].join('\n');
  const options={find:async()=>process.execPath,launch:(exe,args,opts)=>{
    calls.push({args,env:opts.env,cwd:opts.cwd});
    return spawn(exe,['-e',child],opts);
  }};
  t.after(()=>{for(const {cwd} of calls)assert.throws(()=>readdirSync(cwd),{code:'ENOENT'});});
  return {calls,options};
}

test('issue #3: a logged-in turn times out on direct transport and succeeds through the detected or manual route',async t=>{
  const root=isolate(t);
  const {calls,options}=cli(t);
  const system={platform:'win32',readSystem:async()=>({ProxyEnable:1,ProxyServer:'127.0.0.1:7890'})};
  const action=(action,proxy)=>proxyAction({action,proxy},{root,system,...options});
  assert.equal((await action('proxyRead')).source,'system');
  assert.equal((await action('proxySave',off)).source,'off');
  assert.equal(calls.length,0);
  assert.deepEqual(await action('proxyTest',off),{ok:false,source:'off',reason:'timeout'});
  for(const [proxy,source] of [[auto,'system'],[manual,'manual']]){
    const answer=await action('proxyTest',proxy);
    assert.deepEqual(answer,{ok:true,source,proxy,ms:answer.ms});
    assert.ok(Number.isFinite(answer.ms)&&answer.ms>=0);
    assert.deepEqual(readProxy(root),off);
    const {env,args}=calls.at(-1);
    assert.equal(env.HTTPS_PROXY,address);
    assert.match(env.NO_PROXY,/127\.0\.0\.1/);
    assert.ok(!args.join(' ').includes('7890'));
  }
  assert.deepEqual(await action('proxyTest',{mode:'manual',address:'abc'}),{ok:false,reason:'invalid'});
  assert.equal(calls.length,3);
  assert.equal(process.env.HTTPS_PROXY,undefined);
});

test('already-running companion bridges pick up changes on each new Codex child without changing their parent',async t=>{
  const root=isolate(t);
  const {calls,options}=cli(t);
  process.env.HTTPS_PROXY='http://127.0.0.1:9999';
  process.env.ALL_PROXY='http://127.0.0.1:9998';
  const turn=()=>subscriptionText({input:'请只回复 OK'},{timeout:5000,client:new CodexSession(options)});
  saveProxy(manual,root);
  await turn();
  assert.equal(calls[0].env.HTTPS_PROXY,address);
  assert.equal(process.env.HTTPS_PROXY,'http://127.0.0.1:9999');
  saveProxy(off,root);
  await assert.rejects(turn(),{subscription:'timeout'});
  const {env,args}=calls.at(-1);
  assert.ok(!Object.keys(env).some(k=>/^(?:https?|all)_proxy$/i.test(k)));
  assert.ok(args.includes('features.respect_system_proxy=false'));
  assert.ok(args.includes('features.system_proxy_fallback=false'));
  saveProxy(auto,root);
  await assert.rejects(turn(),{subscription:'timeout'});
  assert.equal(calls.at(-1).env.HTTPS_PROXY,process.env.HTTPS_PROXY);
  assert.equal(classify(new Error('ETIMEDOUT')).subscription,'timeout');
  assert.equal(classify(new Error('connection refused')).subscription,'connection');
});

test('service checkboxes survive a restart and disabling only Codex removes all inherited proxy choices',async t=>{
  const root=isolate(t);
  process.env.HTTPS_PROXY=address;
  const {calls,options}=cli(t);
  const proxy={...manual,services:{...defaultServices,subscription:false,deepseek:true}};
  assert.equal((await proxyAction({action:'proxySave',proxy},{root})).ok,true);
  assert.deepEqual(readProxy(root),proxy);
  await assert.rejects(subscriptionText({input:'请只回复 OK'},{timeout:5000,client:new CodexSession(options)}),
    {subscription:'timeout'});
  assert.equal(calls[0].env.HTTPS_PROXY,undefined);
  assert.equal(calls[0].env.NO_PROXY,'*');
  assert.ok(calls[0].args.includes('features.system_proxy_fallback=false'));
  assert.deepEqual(await proxyAction({action:'proxyTest',proxy,target:'subscription'},{root,...options}),
    {ok:false,source:'off',reason:'timeout'});
  for(const services of [null,[],{},'api',{...defaultServices,api:1},{...defaultServices,extra:true}]){
    assert.deepEqual(await proxyAction({action:'proxySave',proxy:{...auto,services}},{root}),{ok:false,reason:'invalid'});
  }
  assert.deepEqual(readProxy(root),proxy);
});

test('the API test is anonymous, uses only the draft and never sends a subscription turn',async t=>{
  const root=isolate(t);
  saveProxy(off,root);
  const {calls,options}=cli(t);
  let status=401,checks=0;
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    checks++;
    assert.equal(url,'https://api.openai.com/v1/models');
    assert.equal(opts.method,'GET');
    assert.equal(opts.headers,undefined);
    assert.equal(opts.body,undefined);
    assert.equal(opts.redirect,'error');
    assert.ok(opts.signal&&opts.dispatcher);
    if(!status)throw Object.assign(Error('private endpoint'),{cause:{code:'UND_ERR_CONNECT_TIMEOUT'}});
    return new Response('private response',{status});
  });
  const check=(proxy=manual,target='api')=>proxyAction({action:'proxyTest',target,proxy},{root,...options});
  const value=await check();
  assert.ok(value.ok&&value.source==='manual'&&value.ms>=0);
  assert.equal((await check({...manual,services:{...defaultServices,api:false}})).source,'off');
  for(const [code,reason] of [[403,'access'],[429,'limit'],[503,'service'],[504,'timeout'],[0,'timeout']]){
    status=code;
    assert.deepEqual(await check(),{ok:false,source:'manual',reason});
  }
  assert.deepEqual(await check(manual,'invalid'),{ok:false,reason:'invalid'});
  assert.equal(checks,7);
  assert.equal(calls.length,0);
  assert.deepEqual(readProxy(root),off);
});
