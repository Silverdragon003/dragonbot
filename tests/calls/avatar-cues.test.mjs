import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {readFileSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import {runInNewContext} from 'node:vm';
import {createCalls} from '../../apps/call/live.mjs';
import {connectLive,expressionTriggers,liveSession} from '../../providers/realtime/live-model.mjs';
import {profile,savedProfile,renderProfile,activeRules,enabledSpecials,customKey,nextCue,cueLimits,
  mapping,overrides,emotions,gestures,langParameter} from '../../sdk/avatar-options.js';

const input='session.input_transcript.delta',output='session.output_transcript.delta';
const rule=(name,when,side='both',enabled=true)=>({name,when,side,enabled});
const fixture=()=>({
  expressions:{face_1:{kind:'param',id:'ParamCheek',value:1},face_2:{kind:'expression',index:8}},
  gestures:{move_1:{kind:'param',id:'ParamTailSway',value:.9,pattern:'swing'},
    move_2:{kind:'motion',index:0},move_3:{kind:'preset',id:'shake'},tail_wag:{kind:'param',id:'Tail',value:.8}},
  rules:{expressions:{face_1:rule('被抓包','对方发现蛋糕被她吃掉了。','input'),face_2:rule('装傻','她装作不知情。','output')},
    gestures:{move_1:rule('心虚甩尾','被拆穿时'),move_2:rule('挥手','她说晚安时','output'),
      move_3:rule('暂时不用','暂停的条件','both',false),tail_wag:rule('ignored','只在她提到金子时','output')}}
});
const idsOf=triggers=>Object.fromEntries(triggers.map(t=>[t.event_type,
  Object.fromEntries(t.decisions.questions.map(q=>[q.name,q.choices.map(x=>x.value)]))]));
const ask=raw=>expressionTriggers(false,enabledSpecials(raw),activeRules(raw,'full'));
test('old poses, custom mapping and enabled rules round trip without treating model data as rules',()=>{
  const data=fixture(),saved=savedProfile(data);
  assert.deepEqual(profile(saved),saved);
  assert.equal(saved.rules.gestures.tail_wag.name,'摇尾巴');
  assert.equal(saved.gestures.move_2.index,0);assert.equal(saved.rules.gestures.move_3.enabled,false);
  assert.equal(nextCue('expressions',saved.rules.expressions),'face_3');
  const render=renderProfile(saved);
  assert.ok(!Object.hasOwn(render,'rules'));assert.equal(render.gestures.move_3,undefined);
  assert.deepEqual(profile(render).expressions,saved.expressions);
  assert.doesNotMatch(JSON.stringify(render),/蛋糕|拆穿|甩尾|金子/);
  const old={gestures:{tail_wag:data.gestures.tail_wag},expressions:{tender:{kind:'off'}}};
  assert.deepEqual(savedProfile(old).gestures,old.gestures);
  assert.equal(activeRules(old,'full'),undefined);assert.deepEqual(ask(old),expressionTriggers(false,['tail_wag']));
});
test('LangCore uses the actual rotation, physics and positive-only ranges for custom targets',()=>{
  for(const [id,min,max] of [['ParamAngleY',-30,30],['ParamBodyAngleZ',-12,12],['ParamTailSway',-1.2,1.2],
    ['ParamEyeLOpen',0,1.25],['ParamCheek',0,1],['ParamMouthForm',-1,1],['ParamMouthTongueOut',0,1]]){
    const p=langParameter(id);
    assert.equal(p.min,min);assert.equal(p.max,max);assert.ok(p.initial>=min&&p.initial<=max);assert.ok(p.name);
  }
});
test('invalid names, IDs, scope, overflow, mismatched bindings and recursive presets cannot become rules',()=>{
  for(const id of ['__proto__','toString','face_0','face_01','face_129','face_1_','move_3','../a','🔥']){
    assert.equal(customKey('expressions',id),false);
    const data=fixture();data.rules.expressions[id]=rule('test','a');
    if(id!=='__proto__')assert.throws(()=>savedProfile(data));
  }
  for(const x of [rule('','a'),rule('开心','a'),rule(' 装傻 ','a'),rule('test',' '),rule('a','b','any'),
      rule('x'.repeat(cueLimits.name+1),'a'),rule('x','a'.repeat(cueLimits.when+1)),rule('test','a','both','false')]){
    const data=fixture();data.rules.expressions.face_1=x;
    assert.throws(()=>savedProfile(data));
  }
  for(const a of [{kind:'param',id:'constructor'},{kind:'expression',index:1},{kind:'preset',id:'move_2'},
    {kind:'preset',id:'shy'},{kind:'preset',id:['nod']},{kind:'motion',index:128},{kind:'off'},{}]){
    const data=fixture();data.gestures.move_1=a;
    assert.throws(()=>savedProfile(data));
    assert.equal(activeRules(data,'full')?.gestures?.move_1,undefined);
  }
  const orphan=fixture();delete orphan.rules.expressions.face_1;
  assert.throws(()=>savedProfile(orphan));assert.ok(!renderProfile(orphan).expressions.face_1);
});
test('choice descriptions and direction are isolated per question, without extra triggers',()=>{
  const data=fixture(),triggers=ask(data),ids=idsOf(triggers);
  assert.equal(triggers.length,2);
  for(const {decisions:{questions:q}} of triggers){
    assert.equal(q.length,3);assert.equal(q[1].choices.length,3);
    assert.doesNotMatch(JSON.stringify(q),/暂停|暂时不用|Param|index|pattern|ignored/);
  }
  assert.deepEqual(ids[input].expression.filter(id=>id.startsWith('face_')),['face_1']);
  assert.deepEqual(ids[output].expression.filter(id=>id.startsWith('face_')),['face_2']);
  assert.ok(!ids[input].gesture.includes('tail_wag'));
  assert.ok(ids[output].gesture.includes('tail_wag'));
  assert.deepEqual(ids[input].gesture.filter(id=>id.startsWith('move_')),['move_1']);
  assert.deepEqual(ids[output].gesture.filter(id=>id.startsWith('move_')),['move_1','move_2']);
  assert.match(triggers[0].decisions.questions[0].choices.at(-1).description,/被抓包.*蛋糕/);
  assert.doesNotMatch(JSON.stringify(triggers[1]),/被抓包|蛋糕/);
  assert.deepEqual(expressionTriggers(true,['tail_wag'],activeRules(data,'full')),[triggers[0]]);
  assert.equal(activeRules(data,'reduced').gestures.move_1,undefined);
  assert.equal(activeRules(data,'reduced').expressions.face_1.name,'被抓包');
  assert.equal(activeRules(data,null),undefined);assert.equal(activeRules({...data,intensity:0},'full'),undefined);
  data.gestures.tail_wag={kind:'off'};assert.doesNotMatch(JSON.stringify(ask(data)),/tail_wag|金子/);
});
test('all positions fit the two existing choice questions and a speaker with no active options stays at rest',()=>{
  const many=profile();
  for(const tab of ['expressions','gestures']){
    for(let n=1;n<=cueLimits.count;n++){
      const k=nextCue(tab,many.rules[tab]);
      many.rules[tab][k]=rule('custom '+n,'only test '+n,'input');
      many[tab][k]={kind:'param',id:'P',value:1};
    }
    assert.equal(nextCue(tab,many.rules[tab]),'');
    for(const key of Object.keys(tab==='expressions'?emotions:gestures)){
      if(key!=='neutral')many.rules[tab][key]=rule('test','听你说','input');
    }
  }
  const ids=idsOf(ask(savedProfile(many)));
  for(const choices of Object.values(ids[input])){
    assert.ok(choices.length<=255);assert.equal(new Set(choices).size,choices.length);
  }
  assert.ok(ids[input].expression.includes('face_128'));assert.ok(ids[input].gesture.includes('move_128'));
  assert.deepEqual(ids[output].expression,['neutral','rest']);assert.deepEqual(ids[output].gesture,['none','rest']);
});
test('parameter cues blend, swing and stop. Preset poses use the built-in animation without chaining another binding',()=>{
  const settings=fixture();
  const frame={expression:'face_1',gesture:'move_1',progress:.5,power:.7,strength:1};
  const calls=[];
  const put=(...args)=>calls.push(args);
  overrides(frame,savedProfile(settings),[],put);
  assert.deepEqual(calls,[['ParamCheek',1,.7],['ParamTailSway',.9,1]]);
  overrides({...frame,progress:.3},savedProfile(settings),[],put);assert.ok(calls.at(-1)[1]<0);
  settings.gestures.move_1.pattern='pulse';
  overrides({...frame,progress:.3},savedProfile(settings),[],put);assert.equal(calls.at(-1)[1],.9);
  settings.expressions.face_1={kind:'preset',id:'shy'};
  settings.gestures.move_1={kind:'preset',id:'tilt'};
  settings.gestures.tilt={kind:'off'};
  assert.deepEqual(mapping(frame,savedProfile(settings)).state,{...frame,expression:'shy',gesture:'tilt'});
});

const browserScript=readFileSync(new URL('../../apps/call/client/live-reactions.js',import.meta.url),'utf8');
function cartoon(data=fixture(),ids=idsOf(ask(data))){
  const window={};runInNewContext(browserScript,{window});
  let now=0;
  const r=window.AstraReactions({now:()=>now,specials:enabledSpecials(data),bindings:renderProfile(data)});
  r.enable(true,ids);
  const fragment=(side,id,text,route='native')=>r.event({type:side,event_id:id,end_ms:now,delta:text},route);
  const answer=(side,id,expression,gesture)=>r.event({type:'decision.event',source_event_type:side,source_event_id:id,
    event:{type:'decision.completed',decision:{answers:Object.entries({expression,gesture,intensity:'high'})
      .map(([name,choice])=>({type:'choice',name,choice}))}}});
  return {...r,fragment,answer,tick:n=>{now+=n;},check:(expression,gesture)=>{
    const snap=r.sample();assert.equal(snap.expression,expression);assert.equal(snap.gesture,gesture);
  }};
}
test('only choices offered to that speaker and mapped in this invitation can affect playback',()=>{
  const r=cartoon();
  r.fragment(input,'1','蛋糕呢');
  r.answer(input,'1','face_2','move_2');r.answer(input,'1','face_1','move_3');
  r.answer(input,'1','face_1','tail_wag');r.answer(output,'1','face_2','move_1');
  r.answer(input,'1','face_1','move_129');r.answer(input,'1','face_1','constructor');
  r.check('neutral','none');
  r.answer(input,'1','face_1','move_1');r.check('face_1','move_1');
  r.tick(1750);r.answer(output,'2','face_2','move_2');r.fragment(output,'2','我不知道');
  r.check('face_2','move_2');r.phase('listening');r.check('neutral','none');
  r.tick(2000);r.fragment(input,'3','蛋糕呢');r.answer(input,'3','face_1','move_1');
  r.check('face_1','move_1');
  r.tick(4000);r.check('neutral','none');r.answer(input,'1','face_1','move_1');r.check('neutral','none');
  const stray=cartoon(fixture(),{[input]:{expression:['face_42'],gesture:['move_1']}});
  stray.fragment(input,'x','x');stray.answer(input,'x','face_42','move_1');stray.check('neutral','none');
});
test('a trailing punctuation-only result cannot erase the custom cue for a TTS clip, even out of order',()=>{
  for(const order of ['before','during','after']){
    const r=cartoon();
    r.fragment(output,'s','说不定','tts');r.tick(100);r.fragment(output,'p','。','tts');
    if(order!=='after')r.answer(output,'s','face_2','move_2');
    if(order!=='during')r.answer(output,'p','neutral','none');
    r.check('neutral','none');
    r.start({cues:['s','p'],zh:'说不定。'});r.tick(80);
    if(order==='after')r.answer(output,'s','face_2','move_2');
    if(order==='during')r.answer(output,'p','neutral','none');
    r.check('face_2','move_2');r.phase('listening');r.check('neutral','none');
  }
  const r=cartoon();
  r.fragment(output,'s','说不定','tts');r.fragment(output,'t','今天就算了','tts');
  r.answer(output,'s','face_2','move_2');r.answer(output,'t','neutral','none');
  r.start({cues:['s','t']});r.check('neutral','none');
});
test('a newer fragment, disabled reactions and an interrupted audio queue cannot revive cancelled cues',()=>{
  const r=cartoon();
  r.fragment(input,'before','蛋糕');r.tick(30);r.fragment(input,'new','今天');r.answer(input,'new','neutral','none');
  r.answer(input,'before','face_1','move_1');r.check('neutral','none');
  r.fragment(output,'cancel','才没有','tts');r.answer(output,'cancel','face_2','move_2');
  r.phase('listening');r.start({cues:['cancel']});r.check('neutral','none');
  r.clear();r.fragment(input,'off','蛋糕');r.answer(input,'off','face_1','move_1');
  assert.equal(r.sample().origin,'local');assert.equal(r.sample().expression,'neutral');
});
test('fallback respects the direction of a restricted preset and never interprets a condition as code',()=>{
  const data=fixture();
  data.rules.expressions.shy=rule('','only on reply','output');
  data.rules.gestures.look_away=rule('','only on reply','output');
  const r=cartoon(data);
  r.fragment(input,'late','你真好看');r.tick(400);r.check('neutral','none');
  r.answer(input,'late','face_1','move_1');r.check('face_1','move_1');
  const local=cartoon();local.enable(false);
  local.fragment(input,'off','被拆穿时');assert.notEqual(local.sample().gesture,'move_1');
  local.tick(3000);local.fragment(input,'off2','你真好看');assert.equal(local.sample().expression,'shy');
});

const offer='v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=fingerprint:sha-256 F1:02\r\na=ice-ufrag:ab\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n';
class Socket extends EventEmitter{
  constructor(){super();this.readyState=1;queueMicrotask(()=>this.emit('open'));}
  send(packet){if(JSON.parse(packet).type==='session.close')this.emit('message',Buffer.from('{"type":"session.closed"}'));}
  close(){this.emit('close');}
}
test('only the invited profile reaches Decisions. Rules never enter phone responses, spoken input or fallback sessions',async t=>{
  for(const mode of ['full','reduced','off','noConsent','reject','hidden']){
    const sent=[],context={nativeVoice:'harema'},avatarMode=mode==='hidden'?undefined:mode==='reduced'?'reduced':'full';
    let actual=fixture(),requested;
    const call=createCalls({key:'offline',desktopPort:0,artwork:()=>null,available:()=>false,converterAvailable:()=>false,
      readContext:async()=>context,avatar:()=>({settings:savedProfile(actual),decisions:mode!=='noConsent',
        code:Buffer.from('offline'),model:Buffer.from('offline')}),
      provider:async opts=>{
        requested=opts;
        return connectLive({...opts,Socket,fetcher:async(_,req)=>{
          sent.push(JSON.parse(req.body).session);
          if(mode==='reject'&&sent.length===1)return {status:422,ok:false};
          return {status:201,ok:true,json:async()=>({session:{id:'demo'},transport:{sdp:'answer'}})};
        }});
      }
    });
    t.after(()=>call.stop());
    const {hash,origin}=new URL(await call.invite({desktop:true}));
    actual={};
    const post=(path,data={})=>fetch(origin+'/api/'+path,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},
      body:JSON.stringify({token:hash.slice(1),...data})});
    const preview=await (await post('check')).json();
    assert.equal(preview.avatar.settings.expressions.face_1.id,'ParamCheek');
    assert.doesNotMatch(JSON.stringify(preview),/蛋糕|装傻|心虚|被抓包|暂时不用/);
    const result=await post('session',{avatarMode,reactions:mode!=='off',mode:'native',sdp:offer,
      cueRules:{expressions:{happy:rule('bad','injected')}},specials:['bristle'],control:randomBytes(24).toString('hex')});
    assert.equal(result.status,201);
    const page=await result.json();
    assert.doesNotMatch(JSON.stringify(page),/蛋糕|装傻|甩尾|injected|暂时不用/);
    assert.equal(requested.context,context);
    assert.equal(sent.length,mode==='reject'?2:1);
    assert.doesNotMatch(JSON.stringify(sent),/injected|ParamCheek|ParamTailSway|暂时不用/);
    for(const {triggers,...session} of sent)assert.deepEqual(session,liveSession(context,null,{avatarMode}));
    if(['off','noConsent','hidden'].includes(mode)){
      assert.equal(requested.cueRules,undefined);assert.doesNotMatch(JSON.stringify(sent),/蛋糕|装傻|甩尾/);
    }else assert.match(JSON.stringify(sent[0].triggers),/蛋糕/);
    if(mode==='reduced')assert.doesNotMatch(JSON.stringify(sent),/move_1|心虚甩尾|tail_wag/);
    if(['reject','off','noConsent'].includes(mode))assert.equal(sent.at(-1).triggers,undefined);
    if(mode==='full'||mode==='reduced'){
      assert.deepEqual(page.cueIds[input].expression,idsOf(sent[0].triggers)[input].expression);
      assert.equal(page.cueIds[output].gesture.includes('move_2'),mode==='full');
    }else assert.equal(page.cueIds,undefined);
    call.stop();
  }
});
