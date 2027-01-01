import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {readFileSync,mkdirSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {runInNewContext} from 'node:vm';
import {setImmediate as tick} from 'node:timers/promises';
import {createCalls} from '../../apps/call/live.mjs';
import {loadAvatar,localVersion} from '../../apps/call/avatar.mjs';
import {connectLive,liveSession,listenSession,expressionTriggers} from '../../providers/realtime/live-model.mjs';
import {liveConversation} from '../../apps/call/live-japanese.mjs';
import {packModel} from '../../scripts/install-avatar.mjs';

const script=name=>readFileSync(new URL('../../apps/call/client/'+name,import.meta.url),'utf8');
const sdp='v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=fingerprint:sha-256 F1:02\r\na=ice-ufrag:ef65\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n';
const side=n=>'session.'+n+'_transcript.delta';
const input=side('input'),output=side('output');
const fragment=(type,id,delta,end=100)=>({type,event_id:id,delta,start_ms:end-100,end_ms:end});
const response=(type,id,expression='happy',gesture='nod',intensity='high')=>({
  type:'decision.event',source_event_id:id,source_event_type:type,trigger_id:'test',
  event:{type:'decision.completed',decision:{answers:Object.entries({expression,gesture,intensity})
    .map(([name,choice])=>({type:'choice',name,choice}))}}
});
function rig(t){
  const path=mkdtempSync(join(tmpdir(),'astra-face-'));
  t.after(()=>rmSync(path,{force:true,recursive:true}));
  return path;
}
test('a missing, truncated, or unrecognized avatar cannot supply page code',t=>{
  const root=rig(t),dir=join(root,'avatar',localVersion);
  assert.equal(loadAvatar(root),null);
  mkdirSync(dir,{recursive:true});
  writeFileSync(join(dir,'decisions.enabled'),'on');
  writeFileSync(join(dir,'runtime.js'),'unknown script');
  assert.equal(loadAvatar(root),null);
  writeFileSync(join(dir,'runtime.js'),Buffer.alloc(166424));
  assert.equal(loadAvatar(root),null);
});
test('packer uses only referenced PNGs, retains their order and refuses external paths',t=>{
  const root=rig(t);
  mkdirSync(join(root,'parts'));
  const png=Buffer.from([137,80,78,71,13,10,26,10]);
  const file=(name,value)=>writeFileSync(join(root,name),JSON.stringify(value));
  file('pack.json',{id:'astra',render:{lashBend:true}});
  const parts=(...refs)=>file('rig.json',{schema:2,parts:refs.map(src=>({src}))});
  for(const name of ['../x.png','parts/../x.png','https://example.org/model.png','parts/x.js']){
    parts(name);assert.throws(()=>packModel(root),/PNG/);
  }
  for(const item of ['a','b','private'])writeFileSync(join(root,'parts',item+'.png'),png);
  parts('parts/b.png','parts/a.png','parts/b.png');
  const bytes=packModel(root),end=bytes.readUInt32LE(0)+4;
  assert.deepEqual(Object.keys(JSON.parse(bytes.subarray(4,end)).sizes),['parts/b.png','parts/a.png']);
  assert.deepEqual(bytes.subarray(end),Buffer.concat([png,png]));
});
test('only the bound invitation can use a rig. Visibility and consent to paid reactions are independent',async t=>{
  for(const [installed,requested,avatarMode,expectedMode] of [
    [null,true,'full',null],[false,true,'full','full'],[true,false,'reduced','reduced'],
    [true,'true','full','full'],[true,true,'full','full'],[true,false,undefined,null],
    [true,false,'add arbitrary instructions',null],[true,false,{mode:'full'},null]
  ]){
    const allowed=installed===true&&requested===true;
    const art=Buffer.from([1,2,3,4]);
    let issued=0;
    const calls=createCalls({desktopPort:0,artwork:()=>null,available:()=>false,converterAvailable:()=>false,
      avatar:()=>installed===null?null:{decisions:installed,code:Buffer.from('/* fixture */'),model:art},
      readContext:()=>({}),provider:async opts=>{
        issued++;assert.equal(opts.reactions,allowed);
        assert.equal(opts.avatarMode,expectedMode);
        assert.equal(opts.remember,false);
        return {sdp:'answer',reactions:opts.reactions,close(){}};
      }});
    t.after(()=>calls.stop());
    const {origin,hash}=new URL(await calls.invite({desktop:true})),token=hash.slice(1);
    const post=(path,body,from=origin)=>fetch(origin+'/api/'+path,{method:'POST',headers:{Origin:from,'Content-Type':'application/json'},body:JSON.stringify(body)});
    const check=await (await post('check',{token})).json();
    assert.deepEqual(check.avatar,installed===null?undefined:{decisions:installed});
    assert.equal((await fetch(origin+'/api/avatar')).status,404);
    assert.equal((await fetch(origin+'/avatar/silver-v1/model.bin')).status,404);
    assert.equal((await post('avatar',{token},'https://example.org')).status,403);
    assert.equal((await post('avatar',{token:'bad'})).status,410);
    const model=await post('avatar',{token});
    assert.equal(model.status,installed===null?404:200);
    if(model.ok){
      assert.match(model.headers.get('cache-control'),/no-store/);
      assert.deepEqual(Buffer.from(await model.arrayBuffer()),art);
    }
    assert.equal(issued,0);
    const session=await post('session',{token,mode:'native',avatarMode,reactions:requested,sdp,control:randomBytes(24).toString('hex')});
    assert.equal(session.status,201);assert.equal((await session.json()).reactions,allowed||undefined);
    assert.equal((await post('avatar',{token})).status,410);
    assert.equal(issued,1);calls.stop();
  }
});

async function connect(reactions,hybrid,statuses,avatarMode){
  const sent=[],context={nativeVoice:'harema'};
  let closed;
  class Socket extends EventEmitter{
    constructor(){super();this.readyState=1;queueMicrotask(()=>this.emit('open'));}
    send(bytes){
      if(JSON.parse(bytes).type==='session.close')this.emit('message',Buffer.from('{"type":"session.closed"}'));
    }
    close(){this.emit('close');}
  }
  const config={reactions,hybrid,avatarMode,context,key:'offline',sdp,signal:new AbortController().signal,Socket,
    onClosed:r=>{closed=r;},fetcher:async(_,opts)=>{
      sent.push(JSON.parse(opts.body));
      const status=statuses.shift();
      if(!status)throw Error('connection lost');
      return {status,ok:status===201,json:async()=>({session:{id:'fixture'},transport:{sdp:'answer'}})};
    }};
  try{
    const result=await connectLive(config);
    result.close();
    assert.deepEqual(closed,{graceful:true,turns:[]});
    return {sent,enabled:result.reactions};
  }catch(error){return {sent,error};}
}
test('only a visible avatar adds a single call-local developer cue, preserving voices, history and language',()=>{
  const ctx={time:'20:15',nativeVoice:'harema',notes:[{text:'喜欢观星'}],turns:[{user:'晚上好',assistant:'来啦。'}]};
  for(const kind of [null,'vc','live-zh','live-ja']){
    const base=liveSession(ctx,kind);
    const full=liveSession(ctx,kind,{avatarMode:'full'});
    const reduced=liveSession(ctx,kind,{avatarMode:'reduced'});
    for(const session of [full,reduced]){
      assert.deepEqual({...session,input:base.input},base);
      assert.deepEqual(session.input.slice(0,-1),base.input.slice(0,-1));
      const last=session.input.at(-1),text=last.content[0].text;
      assert.equal(last.role,'developer');
      assert.equal(text.split('Live2D').length,2);
      assert.match(text,/微笑.*脸红.*鼓脸/);
      assert.match(text,/不能指定或确认/);
      assert.doesNotMatch(text,/Decisions|decision\.event|gesture|session\./);
      const original=base.input.at(-1).content[0].text;
      assert.ok(kind?.startsWith('live-')?text.endsWith(original):text.startsWith(original));
    }
    assert.match(full.input.at(-1).content[0].text,/点头.*摇头.*歪头.*移开视线.*凑近/);
    assert.doesNotMatch(reduced.input.at(-1).content[0].text,/点头|摇头|歪头|移开视线|凑近/);
    assert.deepEqual(liveSession({...ctx,avatarMode:'full'},kind),base);
    assert.deepEqual(liveSession(ctx,kind,{avatarMode:'invalid'}),base);
  }
  assert.deepEqual(liveSession(ctx,'vc',{avatarMode:'full'}),liveSession(ctx,null,{avatarMode:'full'}));
});
test('avatar context reaches speaking Live sessions even with local reactions or a rejected trigger',async()=>{
  for(const kind of [null,'live-zh','live-ja','deep']){
    const hybrid=kind?{kind}:null;
    for(const statuses of [[201],[403,201]]){
      const paid=statuses.length>1;
      const {sent,enabled}=await connect(paid,hybrid,statuses,'full');
      assert.equal(enabled,false);
      const expected=kind==='deep'?listenSession():liveSession({nativeVoice:'harema'},kind,{avatarMode:'full'});
      assert.deepEqual(sent.at(-1).session,expected);
      if(kind!=='deep')assert.match(expected.input.at(-1).content[0].text,/Live2D/);
      if(paid)assert.deepEqual(sent[0].session,{...expected,triggers:expressionTriggers(kind==='deep')});
    }
  }
});
test('expressions add only bounded transcript triggers. Persona, delegation and voice stay the same',async()=>{
  const triggers=expressionTriggers();
  assert.deepEqual(triggers.map(t=>t.event_type),[input,output]);
  for(const trigger of triggers){
    assert.deepEqual(Object.keys(trigger),['type','event_type','decisions']);
    assert.equal(trigger.type,'decisions');
    assert.deepEqual(trigger.decisions.questions.map(q=>q.name),['expression','intensity','gesture']);
    assert.ok(trigger.decisions.questions.every(q=>q.type==='choice'&&q.choices.every(c=>typeof c.value==='string')));
  }
  for(const kind of [null,'live-ja','live-zh','deep']){
    const config=kind==='deep'?listenSession():liveSession({nativeVoice:'harema'},kind);
    const {sent,enabled}=await connect(true,kind?{kind}:null,[201]);
    assert.equal(enabled,true);
    assert.deepEqual(sent,[{session:{...config,triggers:kind==='deep'?[triggers[0]]:triggers},transport:{type:'webrtc',sdp}}]);
  }
  const off=await connect(false,null,[201]);
  assert.equal(off.enabled,false);assert.ok(!('triggers' in off.sent[0].session));
});
test('optional trigger rejection falls back once. Never retry a timeout, throttled or ambiguous session',async()=>{
  for(const status of [400,403,422]){
    const {enabled,sent}=await connect(true,null,[status,201]);
    assert.equal(enabled,false);assert.equal(sent.length,2);
    assert.equal(sent[0].session.triggers.length,2);
    delete sent[0].session.triggers;assert.deepEqual(sent[1],sent[0]);
  }
  for(const status of [0,401,429,500,504]){
    const {sent,error}=await connect(true,null,[status,201]);
    assert.equal(sent.length,1);assert.ok(error);
  }
  assert.equal((await connect(false,null,[400,201])).sent.length,1);
  assert.equal((await connect(true,null,[400,400,201])).sent.length,2);
});

function face(live=true){
  const window={};
  let t=0;
  runInNewContext(script('live-reactions.js'),{window});
  const r=window.AstraReactions({now:()=>t});
  r.enable(live);
  return {...r,advance:n=>{t+=n;},state:()=>r.sample().expression};
}
function auxiliaryFace(){
  const r=face(false);
  r.enable(false,undefined,{expression:['neutral','happy','surprised','shy','tender','smug'],
    gesture:['none','look_away','lean','nod','tilt']});
  const send=(side,id='',expression='surprised',gesture='lean',ageMs=120)=>
    r.auxiliary({side,id,ageMs,reaction:expression?{expression,gesture,intensity:'high'}:null});
  return {...r,send};
}
test('auxiliary listening and native speech prefer the model, ignore stale or wrong sides and recover locally',()=>{
  for(const route of ['deep','native','tts']){
    const r=auxiliaryFace();
    r.event(fragment(input,null,'你好可爱'),route);
    if(route==='tts')r.phase('listening');
    assert.equal(r.sample().origin,'idle');assert.equal(r.sample().listen,true);
    r.advance(450);r.send('output');r.send('input','','shy','nod',8000);
    assert.equal(r.sample().origin,'idle');
    r.send('input');assert.equal(r.state(),'surprised');assert.equal(r.sample().gesture,'lean');
    r.advance(4000);r.phase('listening');r.event(fragment(input,'two','你好可爱',1200),route);
    r.send('input','',null);assert.equal(r.state(),'shy');assert.equal(r.sample().origin,'local');
    r.advance(4000);r.phase('listening');r.event(fragment(input,'three','你好可爱',2700),route);
    if(route!=='deep'){r.advance(500);assert.equal(r.sample().origin,'idle');}
    r.advance(800);assert.equal(r.state(),'shy');
    r.advance(2200);r.send('input');assert.equal(r.state(),'shy');
  }
  const n=auxiliaryFace();
  n.event(fragment(input,'i','你好可爱'));
  n.event(fragment(output,'o','晚安',500));
  n.send('input');assert.equal(n.sample().origin,'idle');
  n.send('output','','happy','nod');assert.equal(n.state(),'happy');
  n.clear();n.send('output');assert.equal(n.sample().origin,'idle');
  const hostOnly=auxiliaryFace();
  hostOnly.send('input');assert.equal(hostOnly.state(),'surprised');
  hostOnly.send('output','','happy','nod');assert.equal(hostOnly.state(),'happy');
});
test('auxiliary TTS cues wait for playback, never hold speech, and cannot animate another clip',()=>{
  const r=auxiliaryFace();
  r.send('output','early');assert.equal(r.sample().origin,'idle');
  r.start({id:'early',zh:'晚安'});assert.equal(r.sample().origin,'reply');assert.equal(r.state(),'surprised');
  r.phase('listening');r.start({id:'late',zh:'晚安'});
  assert.equal(r.sample().talking,true);assert.equal(r.sample().origin,'idle');
  r.advance(140);r.send('output','early');r.send('input');assert.equal(r.sample().origin,'idle');
  r.send('output','late','happy','nod');assert.equal(r.state(),'happy');
  r.phase('listening');r.send('output','late');assert.equal(r.sample().origin,'idle');
  r.start({id:'no-result',zh:'晚安'});r.advance(800);assert.equal(r.state(),'tender');
  r.advance(1600);r.send('output','no-result');assert.equal(r.state(),'tender');
  r.phase('listening');r.start({id:'failed',zh:'晚安'});r.send('output','failed',null);
  assert.equal(r.state(),'tender');assert.equal(r.sample().origin,'local');
  r.phase('listening');r.send('output','next');r.start({id:'next',aux:false,zh:'晚安'});
  assert.equal(r.sample().origin,'local');assert.equal(r.state(),'tender');
  r.phase('listening');r.start({id:'cancelled',zh:'晚安'});r.phase('stop');r.send('output','cancelled');
  assert.equal(r.sample().origin,'idle');
});
test('only an active auxiliary session consumes its own encrypted reaction feed, independently of audio',async()=>{
  const client=script('live-client.js'),code=client.slice(client.indexOf('async function pollReactions('),client.indexOf('for(let i=0;i<95;i++)'));
  const control='fixture',relayKey=await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']);
  const info={side:'input',id:'',reaction:{expression:'smug',gesture:'tilt',intensity:'medium'},ageMs:240};
  const iv=randomBytes(12);
  const box=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:Buffer.from('reaction:3')},relayKey,Buffer.from(JSON.stringify(info)));
  for(const mode of ['active','ended','disabled','reconnected']){
    const ac=new AbortController(),requests=[],got=[];
    const env={control,crypto,relayKey,TextDecoder,serial:5,mode:()=>mode==='ended'?'ended':'active',
      aad:x=>Buffer.from(x),bytes64:x=>Buffer.from(x,'base64'),
      actor:{replyCues:mode!=='disabled',auxiliary:m=>got.push(m)},
      async post(path,{after,control:auth},limit,signal){
        requests.push([path,after,auth,signal===ac.signal]);
        if(mode==='reconnected')env.serial++;
        if(requests.length>1){ac.abort();return {};}
        return {seq:3,packet:{iv:iv.toString('base64'),box:Buffer.from(box).toString('base64')}};
      }};
    await runInNewContext(code+'\npollReactions',env)(5,ac.signal);
    assert.deepEqual(JSON.parse(JSON.stringify(got)),mode==='active'?[info]:[]);
    assert.deepEqual(requests,(mode==='active'?[0,3]:mode==='reconnected'?[0]:[]).map(after=>['reactions',after,control,true]));
  }
});
test('decisions match the transcript by direction and ID even when reordered or coalesced',()=>{
  const r=face();
  r.event(fragment(input,'a','刚才'));
  r.event(fragment(input,'b','我说',200));
  r.event(response(output,'b','angry'));r.event(response(input,'missing','happy'));
  assert.equal(r.state(),'neutral');
  r.event(response(input,'b','shy','look_away'));
  assert.equal(r.state(),'shy');assert.equal(r.sample().gesture,'look_away');
  r.advance(770);
  r.event(response(input,'a','happy'));r.event(response(input,'b','smug'));
  assert.equal(r.state(),'shy');
  r.event(response(output,'c','amused','tilt'));
  assert.equal(r.state(),'shy');
  r.event(fragment(output,'c','原来如此'));
  assert.equal(r.state(),'amused');
  r.advance(4100);assert.equal(r.state(),'neutral');
  r.clear();
});
test('a stream of matching partials does not replay the same tilt every second',()=>{
  const r=face();
  for(let i=0;i<12;i++){
    r.event(fragment(input,'bit'+i,'呀',100*i));
    r.event(response(input,'bit'+i,'tender','tilt'));
    if(i===0||i===10)assert.equal(r.sample().gesture,'tilt');
    else if(i>2&&i<10)assert.equal(r.sample().gesture,'none');
    r.advance(500);
  }
});
test('an Irodori clip can start with its chosen expression while keeping the latest gesture',()=>{
  const r=face();
  r.event(fragment(output,'one','そばに'),'tts');
  r.event(response(output,'one','concerned','none','high'));
  r.event(fragment(output,'two','いるよ。',300),'tts');
  r.event(response(output,'two','neutral','nod','low'));
  r.start({cues:['one','two'],toneCue:'one',tone:'soft'});
  assert.equal(r.sample().expression,'concerned');assert.equal(r.sample().gesture,'nod');
  r.phase('idle');r.advance(500);
  r.event(fragment(output,'three','こっちだよ。',500),'tts');
  r.event(response(output,'three','happy'));
  r.start({cues:['three'],toneCue:'one'});assert.equal(r.state(),'happy');
});
test('invalid decisions, late results, instructions and replay cannot drive the face',()=>{
  const r=face();
  r.event(fragment(input,'a','这样啊'));
  for(const [expression,gesture,strength] of [['constructor','nod','low'],['shy','run','low'],['happy','nod','__proto__']]){
    r.event(response(input,'a',expression,gesture,strength));
  }
  r.event(response(output,'a','concerned'));
  r.event({type:'session.instructions.append',content:'smug'});
  r.event({type:'decision.event',source_event_id:'a',source_event_type:input,event:{type:'decision.failed'}});
  assert.equal(r.state(),'neutral');
  r.advance(2600);r.event(response(input,'a','happy'));
  assert.equal(r.state(),'neutral');
  r.event(fragment(output,'x','好。'));r.phase('listening');
  r.event(response(output,'x','smug'));assert.equal(r.state(),'neutral');
  r.advance(1300);assert.equal(r.sample().think,true);
});
const failure=(side,id)=>({type:'decision.event',source_event_type:side,source_event_id:id,event:{type:'decision.failed'}});
test('normal and neutral decisions own both face and gesture, while listening and speech remain immediate',()=>{
  for(const [side,text] of [[input,'这部电影好看吗？'],[input,'你好可爱'],[output,'哈哈，太好笑了！']]){
    const r=face();
    r.event(fragment(side,'a',text));
    const s=r.sample(side===output);
    assert.equal(s.origin,'idle');assert.equal(s.gesture,'none');
    assert.equal(s.listen,side===input);assert.equal(s.talking,side===output);
    r.advance(120);r.event(response(side,'a','neutral','none'));
    assert.equal(r.sample().origin,'live');assert.equal(r.state(),'neutral');
    r.advance(405);assert.equal(r.state(),'neutral');assert.equal(r.sample().gesture,'none');
  }
  const r=face();
  r.event(fragment(input,'b','好累'));r.advance(349);
  assert.equal(r.sample().origin,'idle');assert.equal(r.sample().gesture,'none');
  r.event(response(input,'b','happy','tilt'));
  r.advance(80);assert.equal(r.state(),'happy');assert.equal(r.sample().gesture,'tilt');
});
test('the local fallback acts at 350 ms without a second gesture delay, and accepts a fresh correction',()=>{
  const r=face();
  r.event(fragment(input,'a','你真好看'));r.advance(349);
  assert.equal(r.sample().origin,'idle');assert.equal(r.sample().gesture,'none');
  r.advance(1);
  assert.equal(r.state(),'shy');assert.equal(r.sample().origin,'local');
  assert.equal(r.sample().gesture,'look_away');
  r.advance(5);r.event(response(input,'a','neutral','none'));
  assert.equal(r.sample().origin,'live');assert.equal(r.state(),'neutral');assert.equal(r.sample().gesture,'none');
  r.event(fragment(input,'b','明白了',200));r.event(response(input,'b','happy','nod'));
  assert.equal(r.sample().gesture,'nod');
  const movie=face(false);
  movie.event(fragment(input,'b','这部电影好看吗？'));
  assert.equal(movie.state(),'neutral');assert.equal(movie.sample().gesture,'tilt');
});
test('explicit failure must match the fragment and direction, including when received before the transcript',()=>{
  for(const early of [true,false]){
    const r=face();
    if(early)r.event(failure(input,'a'));
    r.event(fragment(input,'a','好累'));
    if(!early){
      r.event(failure(output,'a'));r.event(failure(input,'other'));
      assert.equal(r.sample().origin,'idle');
      r.event(failure(input,'a'));
    }
    assert.equal(r.sample().origin,'local');assert.equal(r.state(),'concerned');assert.equal(r.sample().gesture,'lean');
    r.advance(60);r.event(response(input,'a','happy','nod'));
    assert.equal(r.state(),'happy');assert.equal(r.sample().gesture,'nod');
  }
});
test('timed-out fragments cannot undo a newer decision or reclassify it through trailing whitespace',()=>{
  const r=face();
  r.event(fragment(input,'a','好累'));r.advance(40);
  r.event(fragment(input,'b','可爱',200));r.event(response(input,'b','neutral','none'));
  r.event(fragment(input,'space',' ',300));r.event(fragment(input,'p','。',400));
  r.advance(420);assert.equal(r.sample().origin,'live');assert.equal(r.state(),'neutral');
  r.event(response(input,'a','concerned','lean'));
  assert.equal(r.sample().gesture,'none');assert.equal(r.state(),'neutral');
  const stopped=face();
  stopped.event(fragment(output,'c','我赢啦'));stopped.phase('listening');stopped.advance(380);
  assert.equal(stopped.sample().origin,'idle');
  stopped.event(fragment(input,'d','可爱'));stopped.clear();stopped.advance(380);
  assert.equal(stopped.sample().origin,'idle');
});
test('a missing reaction cannot cover the other speaker or replace an already paired decision',()=>{
  const r=face();
  r.event(fragment(input,'a','你好可爱'));
  r.advance(120);
  r.event(response(output,'b','concerned','lean'));
  r.event(failure(output,'b'));
  r.event(fragment(output,'b','怎么啦',200));
  r.advance(250);
  assert.equal(r.state(),'concerned');assert.equal(r.sample().gesture,'lean');assert.equal(r.sample().origin,'live');
  const late=face();
  late.event(fragment(output,'a','晚安'));late.advance(1500);
  assert.equal(late.sample().origin,'idle');
});
test('missing and disabled triggers retain split-word matching, with a grace period only when enabled',()=>{
  for(const live of [true,false]){
    const r=face(live);
    r.event(fragment(input,'z1','你好可'));
    if(live){assert.equal(r.sample().origin,'idle');r.advance(350);}
    assert.equal(r.state(),'happy');
    r.advance(live?180:530);
    r.event(fragment(input,'z2','爱啊',200));
    if(live){r.advance(349);assert.equal(r.state(),'happy');r.advance(1);}
    assert.equal(r.state(),'shy');assert.equal(r.sample().origin,'local');
    r.advance(600);assert.ok(r.sample().listen);
    if(!live)r.event(response(input,'z2','concerned'));
    assert.equal(r.state(),'shy');
    r.advance(4000);assert.equal(r.state(),'neutral');
    r.phase('thinking');assert.equal(r.sample().think,true);
    r.start({tone:'tease',zh:'轮到我了。'});
    assert.equal(r.state(),'smug');assert.ok(r.sample().talking);
    r.phase('stop');r.advance(300);
    assert.equal(r.sample().talking,false);
    r.event(fragment(output,'unused','我赢了。',400),'deep');
    r.start({zh:'晚安啦。'});assert.equal(r.state(),'tender');
  }
});
test('local speech waits only for the remaining decision window, never for audio or a second timeout',()=>{
  const r=face();
  r.event(fragment(output,'a','晚安'),'tts');r.advance(220);
  r.start({cues:['a'],zh:'晚安'});
  assert.equal(r.sample().talking,true);assert.equal(r.sample().origin,'idle');
  r.advance(129);assert.equal(r.sample().origin,'idle');
  r.advance(1);assert.equal(r.state(),'tender');assert.equal(r.sample().gesture,'nod');
  r.phase('stop');r.event(fragment(output,'b','笑死',200),'tts');r.advance(600);
  assert.equal(r.state(),'tender');
  r.start({cues:['b'],zh:'笑死'});assert.equal(r.state(),'amused');
  r.phase('listening');r.event(fragment(output,'c','你真好看',300),'tts');
  r.start({cues:['c'],zh:'你真好看'});r.advance(80);
  r.event(response(output,'c','neutral','none'));r.advance(330);
  assert.equal(r.sample().origin,'live');assert.equal(r.state(),'neutral');
});
test('a clip waits for any still-pending choice, never leaks a cancelled fallback, and tolerates playback before the data channel',()=>{
  const r=face();
  r.event(fragment(output,'a','好累'),'tts');r.event(fragment(output,'b','呀',200),'tts');
  r.start({cues:['a','b'],zh:'好累呀'});r.event(failure(output,'a'));
  assert.equal(r.sample().origin,'idle');r.event(failure(output,'b'));
  assert.equal(r.state(),'concerned');assert.equal(r.sample().origin,'local');
  for(const phase of ['stop','idle','error','listening']){
    const other=face();
    other.start({cues:['late'],zh:'哈哈'});other.phase(phase);
    other.event(fragment(output,'late','哈哈'),'tts');other.event(response(output,'late','amused','tilt'));
    other.advance(400);assert.equal(other.sample().origin,'idle');
  }
  const early=face();
  early.start({cues:['a'],zh:'好累'});
  early.advance(160);assert.equal(early.sample().origin,'idle');
  early.event(response(output,'a','happy','tilt'));early.event(fragment(output,'a','好累'),'tts');
  early.advance(310);assert.equal(early.state(),'happy');assert.equal(early.sample().origin,'live');
});
test('local voice does not anticipate a later smile or display cancelled audio',()=>{
  const r=face();
  r.event(fragment(output,'first','先这样。'),'tts');
  r.event(fragment(output,'next','哈哈。',200),'tts');
  r.event(response(output,'next','amused','tilt'));
  r.event(response(output,'first','concerned','lean'));
  assert.equal(r.state(),'neutral');
  r.advance(1800);r.start({cues:['first'],zh:'先这样。'});
  assert.equal(r.state(),'concerned');
  r.advance(1000);r.phase('stop');
  r.start({cues:['next'],zh:'哈哈。'});
  assert.equal(r.state(),'amused');assert.equal(r.sample().origin,'live');
  r.phase('listening');assert.equal(r.state(),'neutral');
  r.advance(1500);r.event(fragment(output,'late','下一句。'),'tts');
  r.start({cues:['late'],zh:'下一句。'});assert.equal(r.state(),'neutral');
  r.event(response(output,'late','smug'));assert.equal(r.state(),'smug');
});
test('the two real-time TTS queues preserve IDs across sentence splits, without putting cues in memory',async t=>{
  for(const [language,reactions] of [['zh',true],['ja',true],['zh',false]]){
    const ac=new AbortController();
    t.after(()=>ac.abort());
    const voice={close(){},speak:async()=>({duration:1200,sound:'AA==',fmt:'wav'})};
    const pipe=liveConversation({voice,language,reactions,signal:ac.signal,captionGrace:0,
      translate:async()=>({out:'可以啦。',ja:'わかった。'})});
    pipe.start();
    pipe.output(fragment(output,'one',language==='ja'?'いい':'嗯'));
    pipe.output(fragment(output,'both',language==='ja'?'よ。おやすみ。':'好。晚安。',200));
    for(const ids of [['one','both'],['both']]){
      await tick();
      const {value}=await pipe.poll(0);
      assert.equal(value.type,'speak');
      assert.deepEqual(value.cues,reactions?ids:undefined);
      pipe.control({action:'began',id:value.id});
      pipe.control({action:'played',id:value.id});
    }
    assert.deepEqual(pipe.resume(),[]);pipe.stop();
  }
});
test('the optional scripts cannot open devices, store a transcript, or run arbitrary actions',()=>{
  for(const name of ['live-avatar.js','live-reactions.js']){
    assert.doesNotMatch(script(name),/getUserMedia|getDisplayMedia|localStorage|sessionStorage|indexedDB|sendBeacon|\.innerHTML|eval\(|new Function|fetch\(|WebSocket|XMLHttpRequest/);
  }
});
