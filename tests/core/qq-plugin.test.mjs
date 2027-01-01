import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {setImmediate as tick} from 'node:timers/promises';
import {createQQ} from '../../plugins/qq/plugin.mjs';
import {createQQBinding,createPinVerifier} from '../../plugins/qq/binding.mjs';

const account={appId:'fixture',appSecret:'fake-secret',userOpenid:'owner'};
const inbound=(id='owner',overrides={})=>({
  author:{id},kind:'c2c',messageId:'in',replyTarget:{scope:'c2c',targetId:id,msgId:'in'},
  content:'去海边走走吧',...overrides
});
function bot(){
  return Object.assign(new EventEmitter(),{
    starts:0,stops:0,sent:[],
    start(){this.starts++;this.emit('ready');},
    stop(){this.stops++;},
    async send(packet){this.sent.push(packet);return {id:'reply',debug:'private'};},
    async sendText(target,content){this.sent.push({target,content});return {id:'push'};}
  });
}
function fixture(t,options={}){
  const bots=[],states=[],messages=[],events=[];
  const hooks={ready:()=>states.push('online'),localReady:phase=>states.push(phase),handle:msg=>messages.push(msg)};
  const qq=createQQ({login:account,makeBot:()=>{const b=bot();bots.push(b);return b;},
    emit:(type,data)=>events.push({type,...data}),request:()=>assert.fail('unexpected download'),...options});
  t.after(()=>qq.close());
  qq.start(hooks);
  return {qq,bots,states,messages,events,hooks};
}

test('a local-only or paused companion never loads the gateway, repeated toggles release only their own run',async t=>{
  const local=fixture(t,{login:null});
  assert.deepEqual(local.states,['unbound']);
  assert.equal(local.qq.setEnabled(true),false);
  assert.equal(local.bots.length,0);
  const {qq,bots,states,hooks,messages}=fixture(t,{login:{...account,paused:true}});
  qq.start(hooks);qq.setEnabled(false);
  assert.deepEqual(states,['paused']);
  assert.equal(bots.length,0);
  qq.setEnabled(true);qq.setEnabled(true);
  await tick();
  const old=bots[0],late=old.listeners('message')[0];
  old.emit('resumed');old.emit('ready');
  assert.equal(bots.length,1);
  assert.deepEqual(states,['paused','connecting','online']);
  qq.setEnabled(false);qq.setEnabled(false);
  assert.equal(old.stops,1);
  assert.deepEqual(old.eventNames(),[]);
  qq.setEnabled(true);await tick();
  late({},inbound());
  assert.equal(messages.length,0);
  bots[1].emit('message',{},inbound());
  assert.equal(messages.length,1);
  qq.close();qq.close();
  assert.equal(bots[1].stops,1);
  assert.equal(qq.setEnabled(true),false);
  assert.deepEqual(states,['paused','connecting','online','paused','connecting','online']);
});

test('late SDK, failed login and transport errors cannot retire a newer session or block local readiness',async t=>{
  const opening=Promise.withResolvers(),ended=Promise.withResolvers(),old=bot(),active=bot();
  const next=bot();
  next.start=()=>ended.promise;
  const queue=[opening.promise,next,active];
  const {qq,states}=fixture(t,{makeBot:()=>queue.shift()});
  qq.setEnabled(false);qq.setEnabled(true);
  await tick();
  next.emit('error',Error('private'));
  qq.setEnabled(false);qq.setEnabled(true);
  await tick();
  opening.resolve(old);ended.reject(Error('stale'));
  await tick();
  assert.equal(old.starts,0);assert.equal(old.stops,1);
  assert.equal(next.stops,1);assert.equal(active.stops,0);
  assert.deepEqual(states,['connecting','paused','connecting','retry','paused','connecting','online']);
  for(const [code,phase] of [['GATEWAY_FATAL_CLOSE','blocked'],['other','badLogin']]){
    const f=fixture(t,{makeBot:async()=>{throw Object.assign(Error('private'),{code});}});
    await tick();
    assert.deepEqual(f.states,['connecting',phase]);
  }
});

test('gateway events expose only a current C2C turn and its anchored capabilities',async t=>{
  const {qq,bots,messages}=fixture(t);
  await tick();
  const b=bots[0],receive=msg=>b.emit('message',{send(){assert.fail('SDK context escaped');}},msg);
  receive(inbound('other'));
  for(const patch of [{kind:'group'},{senderIsBot:true},{senderId:'other'},{author:{id:'owner',isBot:true}},
    {replyTarget:{scope:'c2c',targetId:'owner',msgId:'other'}},{messageId:''},{attachments:{}}])
    receive(inbound('owner',patch));
  assert.equal(messages.length,0);
  const raw=inbound('owner',{raw:{secret:'private'},msgType:103,msgElements:[{content:'quote'}],
    attachments:[{content_type:'image/png',url:'https://gchat.qpic.cn/fixture',secret:'private'}]});
  receive(raw);
  const msg=messages[0],target=msg.replyTarget;
  raw.replyTarget.targetId='other';raw.attachments[0].url='changed';
  assert.equal(msg.messageReference,true);
  assert.doesNotMatch(JSON.stringify(msg),/private|quote|changed|other/);
  assert(Object.isFrozen(msg.attachments[0])&&Object.isFrozen(target));
  assert.deepEqual(await qq.send(target,'好。',1),{id:'reply'});
  assert.equal(b.sent[0].target.targetId,'owner');
  assert.equal(b.sent[0].extra.msg_seq,1);
  await assert.rejects(qq.send({...target},'复制的锚点',1));
  await assert.rejects(qq.send({scope:'c2c',targetId:'other'},'错误收件人'));
  await assert.rejects(qq.readImages([{...msg.attachments[0]}]));
  await assert.rejects(qq.readVoice({...msg.attachments[0]}));
  assert.equal(b.sent.length,1);
  assert.deepEqual(await qq.send({scope:'c2c',targetId:'owner'},'晚安。'),{id:'push'});
});

test('disconnect cancels attachment authorization and revokes the previous upload, even after gateway resume',async t=>{
  let transfers=0,commits=0;
  const token=Promise.withResolvers(),started=Promise.withResolvers();
  const {qq,bots,states,messages}=fixture(t,{
    request:async()=>{transfers++;return new Response(null,{status:403});},
    loadVoice:async()=>({uploadQQVoice:async()=>async()=>{commits++;return true;}})
  });
  await tick();
  const b=bots[0];
  b.api={getToken(){started.resolve();return token.promise;}};
  b.emit('message',null,inbound('owner',{attachments:[{url:'https://multimedia.nt.qq.com.cn/download?fixture'}]}));
  const {attachments,replyTarget}=messages[0];
  const commit=await qq.upload(replyTarget,{});
  const downloading=qq.readImages(attachments);
  await started.promise;
  b.emit('disconnected',{willReconnect:true});
  b.emit('message',null,inbound());
  b.emit('resumed');
  await assert.rejects(downloading,{name:'AbortError'});
  token.resolve('late-token');
  await tick();
  assert.equal(transfers,1);
  assert.equal(messages.length,1);
  assert.deepEqual(states,['connecting','online','retry','online']);
  await assert.rejects(qq.send(replyTarget,'旧的回复',1));
  await assert.rejects(qq.readImages(attachments));
  await assert.rejects(commit(),{name:'AbortError'});
  assert.equal(commits,0);
  assert.equal(b.sent.length,0);
});

test('ambiguous sends time out without pushing a duplicate, unsupported receipts fail closed',async t=>{
  const {qq,bots,messages}=fixture(t,{timeoutMs:15});
  await tick();
  const b=bots[0],never=Promise.withResolvers();
  b.emit('message',null,inbound());
  const target=messages[0].replyTarget;
  b.send=async packet=>{b.sent.push(packet);return never.promise;};
  const guard=setTimeout(()=>never.resolve({id:'too-late'}),2000);
  try{await assert.rejects(qq.send(target,'一次',1),{name:'TimeoutError'});}
  finally{clearTimeout(guard);}
  never.resolve({id:'late'});
  await tick();
  assert.equal(b.sent.length,1);
  b.send=async()=>({id:' '});
  await assert.rejects(qq.send(target,'另一次',2),/unconfirmed reply/);
  assert.equal(b.sent.length,1);
});

test('both first-pair paths ignore quotes and attachments, verifier subscriptions end after a single valid PIN',async t=>{
  const verifierBot=bot(),verified=[];
  let pin;
  const verifier=createPinVerifier(verifierBot,{challenge:value=>pin=value,
    failed:()=>assert.fail('unexpected verifier failure'),verified:id=>verified.push(id)});
  verifier.start();verifier.start();
  const {qq,bots,messages,events}=fixture(t,{login:{...account,userOpenid:''}});
  await tick();
  assert.throws(()=>qq.setOwner('owner'));
  const message=patch=>inbound('owner',{content:'绑定 '+pin,...patch});
  const publish=patch=>{for(const b of [verifierBot,bots[0]])b.emit('message',null,message(patch));};
  for(const patch of [{msgType:103},{messageReference:{}},{attachments:[{}]},{kind:'group'},{content:'你好'}])publish(patch);
  assert.equal(messages.length,0);assert.deepEqual(verified,[]);
  publish({});
  assert.equal(messages.length,1);
  assert.throws(()=>qq.setOwner('stranger'));
  qq.setOwner('owner');
  await qq.send(messages[0].replyTarget,'已绑定',1);
  assert.equal(events[0].type,'connecting');
  assert.deepEqual(events[1],{type:'vault',login:account});
  assert.throws(()=>qq.setOwner('stranger'));
  publish({});
  verifier.stop();
  assert.deepEqual(verified,['owner']);
  assert.equal(verifierBot.stops,1);assert.equal(verifierBot.starts,1);
  assert.equal(verifierBot.sent.length,0);
  assert.deepEqual(verifierBot.eventNames(),[]);
});

test('scanning discloses only a matrix and AppIDs before local selection, scanOnly can never activate a profile',async()=>{
  for(const scanOnly of [false,true]){
    let callbacks,stops=0;
    const events=[],profiles=[];
    const binding=createQQBinding({emit:(type,data)=>events.push({type,...data}),
      onLogin:login=>profiles.push(login),matrixOf:()=>['1'],load:async()=>(cb,opts)=>{
        assert.equal(opts.displayQrCodeToConsole,false);callbacks=cb;return ()=>{stops++;};
      }});
    await binding.start({scanOnly,confirmBinding:true});
    callbacks.onQrDisplayed('https://q.qq.com/fixture#secret');
    callbacks.onQrExpired();
    callbacks.onSuccess([{appId:'invalid!'},{...account,appId:'other'},account]);
    callbacks.onFailure(Error('late'));
    assert.deepEqual(events,[{type:'qr',matrix:['1']},{type:'refresh'},{type:'chooseBot',apps:['other','fixture']}]);
    binding.command({type:'selectBot',appId:'fixture'});
    assert.deepEqual(events.at(-1),{type:'binding',login:account});
    binding.command({type:'selectBot',appId:'other'});
    binding.command({type:'confirmBinding',accepted:true});
    binding.command({type:'confirmBinding',accepted:true});
    binding.close();binding.close();
    assert.equal(stops,1);
    assert.deepEqual(profiles,scanOnly?[]:[account]);
  }
});

test('a cancelled or failed QR helper drops late callbacks and never opens an unexpected host',async()=>{
  const events=[];
  const options={emit:type=>events.push(type),onLogin:()=>assert.fail('unexpected account'),
    matrixOf:()=>assert.fail('unexpected QR')};
  const load=Promise.withResolvers();
  const first=createQQBinding({...options,load:()=>load.promise});
  const opening=first.start();
  first.close();
  load.resolve(()=>events.push('connector'));
  await opening;
  assert.deepEqual(events,[]);
  for(const url of ['https://q.qq.com.invalid/fixture','blob:https://q.qq.com/x','https://fake@q.qq.com/']){
    events.length=0;
    const second=createQQBinding({...options,load:async()=>cb=>{
      cb.onQrDisplayed(url);
      cb.onSuccess([account]);
      return ()=>events.push('disposed');
    }});
    await second.start();
    assert.deepEqual(events,['badScan','disposed']);
  }
});
