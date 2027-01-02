import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setImmediate as tick} from 'node:timers/promises';
import {openProfiles} from '../../apps/server/profiles.mjs';
import {createConnections} from '../../apps/server/connections.mjs';

const credentials={appId:'301',appSecret:'test-private-secret',userOpenid:'synthetic-owner'};
const old={...credentials,appId:'777',userOpenid:'other-owner'};
const message=pin=>({author:{id:'person'},kind:'c2c',messageId:'msg',
  replyTarget:{scope:'c2c',targetId:'person',msgId:'msg'},content:'绑定 '+pin});
const hidden=/private-secret|synthetic-owner|other-owner|userOpenid|appSecret|authorization/i;
function fixture(t,options={}){
  const root=mkdtempSync(join(tmpdir(),'db3-connections-')),sealed=new Map();
  const profiles=openProfiles({root,env:{},create:true,protection:{
    seal(bytes){
      const id=randomBytes(16).toString('hex');
      sealed.set(id,Buffer.from(bytes));return Buffer.from(id);
    },
    open(bytes){return Buffer.from(sealed.get(bytes.toString()));}
  }});
  const [a,b]=profiles.list().map(row=>row.id);
  const helpers=[],bots=[],changes=[],slots=new Map([a,b].map(id=>[id,{running:true,phase:'running',stats:{qqState:'online'}}]));
  const service={
    status:id=>structuredClone(slots.get(id)),
    async stop(id){
      const state=slots.get(id);
      if(state.calling)throw Object.assign(Error('deliberately busy'),{code:'calling'});
      changes.push(['stop',id]);state.running=false;
    },
    async start(id){changes.push(['start',id]);slots.get(id).running=true;},
    async command(id,item){
      changes.push(['command',id,item]);
      slots.get(id).stats.qqState=item.enabled?'online':'paused';
      return {result:'ok'};
    }
  };
  function bridge(opts,config,observe){
    assert.equal(opts.root,root);
    assert.deepEqual(config,{scanOnly:true});
    const done=Promise.withResolvers();
    const helper={ready:Promise.resolve(),exit:done.promise,sent:[],notify(item){this.sent.push(item);},
      end(){this.stopped=true;done.resolve();},emit:async packet=>{observe(packet);await tick();}};
    helpers.push(helper);
    return helper;
  }
  function makeVerifier(opts){
    assert.deepEqual(Object.keys(opts).sort(),['appId','appSecret']);
    const bot=new EventEmitter();
    bot.start=()=>bot.emit('ready');
    bot.stop=()=>{bot.stopped=true;};
    bots.push(bot);
    return bot;
  }
  const host={profiles,service,root,env:{},offline:false};
  const api=createConnections(host,{bridge,makeVerifier,lookup:()=>assert.fail('unexpected model request'),...options});
  t.after(async()=>{await api.close();rmSync(root,{recursive:true,force:true,maxRetries:3});});
  async function scan(id,login){
    const {session}=await api.run(id,'qq.scan');
    const helper=helpers.at(-1);
    await helper.emit({type:'qr',matrix:['10','01']});
    if(login)await helper.emit({type:'binding',login});
    return {helper,session};
  }
  return {...api,a,b,scan,profiles,helpers,bots,changes,slots,service,host};
}

test('QR selection and explicit confirmation are scoped to one session and never expose the stored login',async t=>{
  const {profiles,a,b,scan,status,busy,run,changes}=fixture(t);
  profiles.bind(a,old);
  const {helper,session}=await scan(a);
  assert.ok(busy()&&busy(a)&&!busy(b));
  assert.deepEqual(status(a).matrix,['10','01']);
  await helper.emit({type:'refresh'});
  assert.equal(status(a).matrix,undefined);
  await helper.emit({type:'chooseBot',apps:['301','302','301']});
  assert.deepEqual(status(a).apps,['301','302']);
  await assert.rejects(run(a,'qq.select',{appId:'301'}),{code:'stale'});
  await assert.rejects(run(b,'qq.select',{session,appId:'301'}),{code:'stale'});
  await assert.rejects(run(a,'qq.select',{session,appId:'other'}),{code:'invalid'});
  await run(a,'qq.select',{session,appId:'301'});
  assert.deepEqual(helper.sent,[{type:'selectBot',appId:'301'}]);
  await helper.emit({type:'binding',login:credentials});
  assert.ok(helper.stopped);
  assert.equal(status(a).phase,'confirm');
  assert.equal(status(a).appId,'301');
  assert.doesNotMatch(JSON.stringify(status(a)),hidden);
  assert.ok(profiles.isBoundTo(a,old.appId));
  assert.deepEqual(changes,[]);
  const result=await run(a,'qq.confirm',{session});
  assert.deepEqual(result,{phase:'done'});
  assert.deepEqual(changes,[['stop',a],['start',a]]);
  assert.ok(profiles.isBoundTo(a,'301'));
  assert.doesNotMatch(JSON.stringify(status(a)),hidden);
  await assert.rejects(run(a,'qq.confirm',{session}),{code:'stale'});
  assert.equal(busy(),false);
});

test('an AppID is reserved during selection and remains unavailable while its confirmed owner is paused',async t=>{
  const {a,b,run,scan,status,profiles}=fixture(t);
  const left=await scan(a),right=await scan(b);
  for(const r of [left,right])await r.helper.emit({type:'chooseBot',apps:['301','302']});
  await run(a,'qq.select',{session:left.session,appId:'301'});
  await assert.rejects(run(b,'qq.select',{session:right.session,appId:'301'}),{code:'duplicateBot'});
  await run(a,'qq.cancel',{session:left.session});
  await left.helper.emit({type:'binding',login:credentials});
  assert.ok(!profiles.get(a).qqBound);
  await run(b,'qq.select',{session:right.session,appId:'301'});
  await right.helper.emit({type:'binding',login:credentials});
  await run(b,'qq.confirm',{session:right.session});
  await run(b,'qq.pause');
  await scan(a,credentials);
  assert.deepEqual(status(a),{phase:'error',issue:'duplicateBot'});
  assert.ok(profiles.isBoundTo(b,'301'));
});

test('missing owner requires a matching private message from a human, the verifier cannot send or open memory',async t=>{
  const {a,run,scan,status,profiles,bots,changes}=fixture(t);
  const {session}=await scan(a,{...credentials,userOpenid:''});
  const result=await run(a,'qq.confirm',{session});
  const bot=bots[0],{pin,phase}=status(a);
  assert.match(pin,/^\d{8}$/);
  assert.equal(phase,'pair');
  assert.equal(result.pin,undefined);
  for(const patch of [{kind:'group'},{content:'绑定 00000000'},{author:{id:'person',isBot:true}},
     {author:{id:'different'}},{replyTarget:{scope:'c2c',targetId:'person',msgId:'other'}},
     {msgType:103},{messageReference:{id:'q'}},{attachments:[{}]},{content:pin}]){
    bot.emit('message',null,{...message(pin),...patch});
  }
  await tick();
  assert.ok(!profiles.get(a).qqBound);
  assert.deepEqual(changes,[]);
  bot.emit('message',null,message(pin));
  bot.emit('message',null,message(pin));
  await tick();
  assert.ok(bot.stopped);
  assert.deepEqual(status(a),{phase:'done'});
  assert.equal(profiles.worker(a,{offline:true}).login.userOpenid,'person');
  assert.deepEqual(changes,[['stop',a],['start',a]]);
});

test('pause and resume use the hot command and a same-AppID verifier waits for the prior gateway to stop',async t=>{
  const {a,run,scan,status,profiles,bots,changes,slots}=fixture(t);
  profiles.bind(a,credentials);
  slots.get(a).calling=true;
  const {session}=await scan(a,{...credentials,userOpenid:''});
  await assert.rejects(run(a,'qq.confirm',{session}),{code:'pauseRequired'});
  assert.equal(status(a).issue,'pauseRequired');
  assert.equal(bots.length,0);
  await run(a,'qq.pause');
  slots.get(a).stats.qqState='connecting';
  await assert.rejects(run(a,'qq.confirm',{session}),{code:'pauseRequired'});
  slots.get(a).stats.qqState='paused';
  await run(a,'qq.confirm',{session});
  const {pin}=status(a);
  await assert.rejects(run(a,'qq.resume'),{code:'busy'});
  await run(a,'qq.cancel',{session});
  assert.ok(bots[0].stopped);
  bots[0].emit('message',null,message(pin));
  await run(a,'qq.resume');
  assert.deepEqual(changes,[['command',a,{type:'qqConnection',enabled:false}],['command',a,{type:'qqConnection',enabled:true}]]);
  assert.equal(profiles.worker(a).login.userOpenid,credentials.userOpenid);
});

test('calling, cancelling mid-retirement, a stale form and expiry all preserve the old binding',async t=>{
  let time=100;
  const {a,run,scan,status,profiles,slots,service}=fixture(t,{now:()=>time,ttlMs:5000});
  profiles.bind(a,old);
  const first=await scan(a,credentials);
  slots.get(a).calling=true;
  await assert.rejects(run(a,'qq.confirm',{session:first.session}),{code:'calling'});
  assert.equal(status(a).phase,'confirm');
  assert.ok(profiles.isBoundTo(a,old.appId));
  slots.get(a).calling=false;
  const gate=Promise.withResolvers(),stop=service.stop;
  service.stop=async id=>{await gate.promise;return stop(id);};
  const waiting=run(a,'qq.confirm',{session:first.session});
  await run(a,'qq.cancel',{session:first.session});
  gate.resolve();
  await assert.rejects(waiting,{code:'expired'});
  assert.ok(slots.get(a).running&&profiles.isBoundTo(a,old.appId));
  const second=await scan(a,credentials);
  await assert.rejects(run(a,'qq.cancel',{session:first.session}),{code:'stale'});
  profiles.save(a,{greeting:'已更改'},profiles.get(a).revision);
  await assert.rejects(run(a,'qq.confirm',{session:second.session}),{code:'conflict'});
  const third=await scan(a,credentials);
  time+=5001;
  assert.deepEqual(status(a),{phase:'error',issue:'expired'});
  await assert.rejects(run(a,'qq.confirm',{session:third.session}),{code:'stale'});
  assert.ok(profiles.isBoundTo(a,old.appId));
});

test('offline host, failed QR, stale verifier and shutdown leave no active authorization',async t=>{
  const {a,b,scan,host,run,helpers,bots,status,close,profiles,busy}=fixture(t);
  host.offline=true;
  await assert.rejects(run(a,'qq.scan'),{code:'unavailable'});
  await assert.rejects(run(a,'models',{source:'subscription'}),{code:'unavailable'});
  assert.equal(helpers.length,0);
  host.offline=false;
  const bad=await scan(a);
  await bad.helper.emit({type:'qr',matrix:['malformed']});
  assert.deepEqual(status(a),{phase:'error',issue:'badScan'});
  const next=await scan(a,{...credentials,userOpenid:''});
  await run(a,'qq.confirm',{session:next.session});
  const {pin}=status(a);
  const other=await scan(b);
  await close();
  assert.ok(other.helper.stopped&&bots[0].stopped);
  bots[0].emit('message',null,message(pin));
  assert.ok(!profiles.get(a).qqBound);
  assert.equal(busy(),false);
  assert.deepEqual(status(a),{phase:'idle'});
  await assert.rejects(run(a,'qq.scan'),{code:'closed'});
});

test('catalogue only uses the persisted endpoint and matching credential, never returns provider metadata or secrets',async t=>{
  const calls=[];
  const {a,profiles,run}=fixture(t,{lookup:async(_host,req)=>{
    calls.push(req);
    if(req.action==='subscription')return {ok:true,realtime:true,defaultModel:'one',secrets:'not-public',
      models:[{id:'one',label:'One',images:true,efforts:['low','invalid'],window:32000,ignored:'not-public'}]};
    if(req.protocol==='deepseek')return {models:[{id:'deepseek-flash',images:true,label:'DeepSeek Flash'}]};
    return {ids:['model-a',req.credential],detail:'not-public'};
  }});
  await assert.rejects(run(a,'models',{source:'api'}),{code:'credential'});
  await assert.rejects(run(a,'models',{source:'custom'}),{code:'endpoint'});
  profiles.save(a,{endpoint:'https://saved.invalid/v1',customProtocol:'chat'},profiles.get(a).revision);
  for(const kind of ['openai','deepseek','custom'])profiles.setKey(a,kind,'private-'+kind);
  await assert.rejects(run(a,'models',{source:'custom',endpoint:'https://different.invalid'}),{code:'invalid'});
  await assert.rejects(run(a,'models',{source:'custom',revision:'stale'}),{code:'conflict'});
  assert.equal(calls.length,0);
  const rows=[];
  for(const source of ['api','deepseek','custom','subscription'])rows.push(await run(a,'models',{source}));
  assert.deepEqual(calls,[
    {action:'models',protocol:'openai',credential:'private-openai',endpoint:'https://api.openai.com/v1'},
    {action:'models',protocol:'deepseek',credential:'private-deepseek',endpoint:'https://api.deepseek.com'},
    {action:'models',protocol:'chat',credential:'private-custom',endpoint:'https://saved.invalid/v1'},
    {action:'subscription'}
  ]);
  assert.doesNotMatch(JSON.stringify(rows),/private-|not-public|invalid/);
  assert.deepEqual(rows[0].models,[{id:'model-a',label:'model-a'}]);
  assert.deepEqual(rows[3],{source:'subscription',defaultModel:'one',realtime:true,
    models:[{id:'one',label:'One',images:true,efforts:['low'],window:32000}]});
});

test('catalogues run independently, share in-flight reads and retain general model grouping after filtering',async t=>{
  const wait=Promise.withResolvers(),lookups=[];
  const {a,profiles,run,busy}=fixture(t,{lookup:async(_,request)=>{
    lookups.push(request.action);
    if(request.action==='subscription')return {models:[{id:'sub-1'}]};
    await wait.promise;
    return {ids:['gpt-good',request.credential,'audio-test'],chatCount:2};
  }});
  profiles.setKey(a,'openai','fake-secret');
  const revision=profiles.get(a).revision;
  const get=source=>run(a,'models',{source,revision});
  const first=get('api'),same=get('api');
  assert.ok(busy(a)&&busy());
  assert.equal(busy(a,{includeLookups:false}),false);
  assert.equal((await get('subscription')).models[0].id,'sub-1');
  wait.resolve();
  const data=await first;
  assert.deepEqual(await same,data);
  assert.deepEqual(lookups,['models','subscription']);
  assert.equal(data.chatCount,1);
  assert.deepEqual(data.models.map(row=>row.id),['gpt-good','audio-test']);
  assert.equal(busy(),false);
});

test('stale catalogue work is rejected and raw error text cannot reach the browser',async t=>{
  let response=Promise.withResolvers();
  const {a,b,profiles,run,busy}=fixture(t,{lookup:()=>response.promise});
  const pending=run(a,'models',{source:'subscription'});
  assert.ok(busy(a)&&!busy(b));
  profiles.save(a,{name:'改名'},profiles.get(a).revision);
  response.resolve({ok:true,models:[{id:'old'}]});
  await assert.rejects(pending,{code:'conflict'});
  response=Promise.withResolvers();
  const failed=run(a,'models',{source:'subscription'});
  response.resolve({ok:false,reason:'secret error text'});
  await assert.rejects(failed,{code:'failed',message:'failed'});
});
