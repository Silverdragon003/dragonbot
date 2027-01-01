import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {createAuxReactions} from '../../providers/realtime/aux-reaction.mjs';
import {reactionFeed} from '../../core/sessions/reply-cues.mjs';
import {conversation} from '../../apps/call/live-hybrid.mjs';
import {installCompanion} from '../../providers/profile.mjs';
import {createDialogue} from '../../apps/server/dialogue.mjs';
import {answer} from '../../providers/llm/model.mjs';
import {configureProvider,forCall} from '../../providers/llm/provider.mjs';
import {initial} from '../../core/memory/memory.mjs';
import {renderProfile,enabledSpecials,overrides,mapping} from '../../sdk/avatar-options.js';

const rule=(name,when,side='both',enabled=true)=>({name,when,side,enabled});
const settings={
  expressions:{face_1:{kind:'param',id:'ParamCheek',value:1},face_2:{kind:'preset',id:'happy'},annoyed:{kind:'off'}},
  gestures:{move_1:{kind:'param',id:'ParamTailSway',value:1,pattern:'swing'},move_2:{kind:'motion',index:0},
    move_3:{kind:'preset',id:'shake'},spread_wings:{kind:'param',id:'ParamWing',value:.7},nod:{kind:'off'}},
  rules:{expressions:{face_1:rule('脸红','对方发现她偷吃蛋糕','input'),face_2:rule('偷乐','她偷偷开心')},
    gestures:{move_1:rule('甩尾','对方拆穿了她','input'),move_2:rule('挥手','她说晚安时','output'),
      move_3:rule('已停用','无效','both',false),lean:rule('ignored','对方说受伤时','input'),
      bristle:rule('ignored','没绑定'),move_8:rule('孤立','没绑定')}}};
const cues=createAuxReactions(settings,'full');
const bindings=renderProfile(settings);
const custom={expression:'face_1',gesture:'move_1',intensity:'medium'};
const farewell={expression:'tender',gesture:'move_2',intensity:'low'};
const calm={expression:'neutral',gesture:'none',intensity:'low'};
const script=readFileSync(new URL('../../apps/call/client/live-reactions.js',import.meta.url),'utf8');
function player(options=cues.ids){
  const window={};let clock=0;
  runInNewContext(script,{window});
  const p=window.AstraReactions({now:()=>clock,bindings,specials:enabledSpecials(settings)});
  p.enable(false,undefined,options);
  return {...p,start({reaction,...line}){
    const id='voice_'+clock;
    p.auxiliary({side:'output',id,reaction,ageMs:0});
    p.start({...line,id});
  },advance:ms=>{clock+=ms;return p.sample();}};
}

test('the auxiliary menu is isolated by speaker, visibility and motion preference',()=>{
  for(const mode of ['hidden',undefined,'disabled'])assert.equal(createAuxReactions(settings,mode),undefined);
  assert.equal(createAuxReactions({...settings,intensity:0},'full'),undefined);
  const {input,output}=cues;
  assert.match(input.prompt,/偷吃蛋糕/);assert.doesNotMatch(input.prompt,/挥手/);
  assert.match(output.prompt,/挥手/);assert.doesNotMatch(output.prompt,/甩尾/);
  assert.ok(!input.ids.gesture.includes('move_2')&&!output.ids.gesture.includes('move_1'));
  assert.ok(!cues.ids.gesture.includes('move_8')&&!cues.ids.gesture.includes('nod'));
  assert.doesNotMatch(JSON.stringify(cues),/ParamTailSway|ParamCheek|已停用|孤立/);
  assert.deepEqual(createAuxReactions(settings,'reduced').ids.gesture,['none']);
});

test('late and interrupted decisions never overtake another turn or survive hangup',async()=>{
  const ac=new AbortController(),pending=[];
  const faces=reactionFeed({signal:ac.signal,choices:cues,judge:(choices,text,{signal})=>{
    const job=Promise.withResolvers();pending.push({text,signal,...job});return job.promise;
  }});
  faces.decide('input','大肥鱼？');await Promise.resolve();
  faces.decide('output','我在','a');await Promise.resolve();
  faces.decide('input','等一下');await Promise.resolve();
  assert.ok(pending[0].signal.aborted&&pending[1].signal.aborted);
  pending[0].resolve(custom);pending[1].resolve(farewell);
  pending[2].reject(Error('offline'));
  const {seq,value}=await faces.poll(0);
  assert.equal(seq,1);assert.equal(value.side,'input');assert.equal(value.reaction,null);
  const next=faces.poll(seq);
  faces.decide('output','好呀','b');await Promise.resolve();
  ac.abort();
  assert.equal(await next,null);
  assert.ok(pending[3].signal.aborted);
  pending[3].resolve(custom);
});

test('the audio start owns the expression, even after a recent nod, and an interrupt clears it',()=>{
  for(const delay of [240,770,1300,2400]){
    const r=player();
    r.event({type:'session.input_transcript.delta',delta:'是不是你偷吃的蛋糕呀？'},'deep');
    assert.notEqual(r.advance(delay).expression,'face_1');
    r.start({zh:'哼，才没有！',tone:'tease',reaction:custom});
    const state=r.advance(410),params=[];
    assert.equal(state.origin,'reply');
    assert.equal(state.expression,'face_1');assert.equal(state.gesture,'move_1');
    assert.equal(state.strength,.77);
    overrides(state,bindings,[],(id,value,power)=>params.push([id,value,power]));
    assert.equal(params[0][0],'ParamCheek');assert.equal(params[1][0],'ParamTailSway');
    assert.ok(Math.abs(params[1][1])>.4&&params[1][2]>.2);
    r.phase('listening');
    assert.equal(r.sample().expression,'neutral');assert.equal(r.sample().gesture,'none');
    r.advance(2000);r.start({reaction:farewell});
    assert.deepEqual(mapping(r.sample(),bindings).act,{kind:'motion',index:0});
    r.advance(2200);r.start({reaction:farewell});
    assert.equal(r.sample().gesture,'none','the same motion still obeys cooldown');
    r.start({zh:'笑死我了！',tone:'bright',reaction:calm});
    assert.equal(r.sample().origin,'reply');assert.equal(r.sample().expression,'neutral');
    r.clear();r.start({zh:'晚安。',reaction:custom});
    assert.equal(r.sample().origin,'local');
  }
});

test('malformed, unbound or disabled reactions fall back immediately without throwing away the line',()=>{
  for(const invalid of [null,{},undefined,{...custom,gesture:'move_8'},{...custom,expression:'constructor'},
    {...custom,intensity:'toString'},{...custom,intensity:['medium']},{...custom,gesture:'bristle'}]){
    const r=player();
    r.start({zh:'晚安。',reaction:invalid});
    assert.equal(r.sample().origin,'local');assert.equal(r.sample().expression,'tender');
  }
  const p=player(null);
  p.start({zh:'晚安。',reaction:custom});
  assert.equal(p.sample().origin,'local');
});

test('only the auxiliary model receives the speaker rules, including proactive Japanese; playback never waits',async t=>{
  installCompanion({id:'d'.repeat(32),name:'小霁',personality:'虚构的伙伴',voiceStyle:'简短轻快',
    chatSource:'api',callSource:'deepseek',auxSource:'api',auxModel:'aux-fixture'});
  configureProvider('',undefined,'test-voice');
  const requests=[],lines=[],judged=[];
  const hold=Promise.withResolvers();t.after(()=>hold.resolve({tokens:12}));
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    assert.equal(url,'https://api.deepseek.com/responses');assert.equal(init.headers.Authorization,'Bearer test-voice');
    const req=JSON.parse(init.body);
    assert.equal(req.model,'deepseek-flash');assert.equal(req.text.format.name,'astra_phone_reply');
    requests.push(req);
    const response=[
      {out:'才没偷吃呢。',ja:'食べてないよ。',tone:'tease',reaction:custom},
      {out:'晚安啦。',ja:'おやすみ。',tone:'soft',reaction:farewell},
      {out:'天都黑了。',tone:'quiet',reaction:{...custom,gesture:'no_such_move'}},
      {out:'甜的。',tone:'warm'}
    ][requests.length-1];
    return Response.json({status:'completed',output:[{type:'message',content:[
      {type:'output_text',text:JSON.stringify({...response,searchQuery:''})}]}]});
  });
  let hooks,time=0;
  const bot=createDialogue({owner:'fixture',report:()=>{},send:()=>assert.fail('QQ'),
    openStorage:()=>({load:()=>({...initial(Date.now()),turns:[],notes:[],webMode:'off'}),save(){}}),
    judge:async(choices,text)=>{judged.push({choices,text});return hold.promise;},
    voiceFactory:h=>{hooks=h;return {stop(){}};},ask:(history,text,ctx)=>answer('',history,text,ctx)});
  bot.localReady('paused');t.after(()=>bot.disconnect());
  const delegate=forCall(hooks.delegate);
  const voice={ready:Promise.resolve({}),speak:async(line,tone)=>{lines.push([line,tone]);return {};},close(){}};
  const ac=new AbortController();t.after(()=>ac.abort());
  const convo=conversation({voice,delegate,language:'ja',signal:ac.signal,settleMs:5,waitMs:600,now:()=>time,
    sight:{speech(){}},faces:reactionFeed({signal:ac.signal,choices:cues,judge:hooks.judge}),remember:true,topicContext:await hooks.readContext()});
  const play=async()=>{
    let seq=-1;
    for(let i=0;i<12;i++){
      const snap=await convo.poll(seq);
      assert.ok(snap);seq=snap.seq;const m=snap.value;
      assert.notEqual(m.type,'error',m.kind);
      if(m.type!=='speak')continue;
      for(const action of ['began','played'])assert.ok(convo.control({id:m.id,action}));
      return m;
    }
    assert.fail('no speech');
  };
  convo.start();await play();
  convo.listen({delta:'是不是你偷吃了草莓蛋糕？',start_ms:3000,end_ms:4500});
  const first=await play();
  assert.equal(first.reaction,undefined);
  time+=90000;
  assert.ok(convo.control({action:'topic',audioOnly:true,id:'7'.repeat(48),after:convo.version,version:0}));
  const second=await play();
  assert.equal(second.reaction,undefined);
  assert.deepEqual(judged.map(x=>x.text),['是不是你偷吃了草莓蛋糕？','食べてないよ。','おやすみ。']);
  assert.equal(judged[0].choices,cues.input);assert.equal(judged[2].choices,cues.output);
  assert.deepEqual(lines,[['食べてないよ。','tease'],['おやすみ。','soft']]);
  assert.deepEqual(convo.resume(),[{user:'是不是你偷吃了草莓蛋糕？',assistant:'才没偷吃呢。'}]);
  assert.doesNotMatch(JSON.stringify([first,second,convo.resume()]),/心虚|甩尾|ParamCheek|挥手|触发条件/);
  assert.equal(requests.length,2);
  for(const req of requests){
    assert.ok(!req.text.format.schema.required.includes('reaction'));
    assert.doesNotMatch(JSON.stringify(req),/ParamCheek|ParamTailSway|挥手|甩尾|aux-fixture/);
  }
  await delegate({question:'窗外怎么样？',history:[],alive:()=>true,hybrid:true,language:'zh'});
  assert.deepEqual(requests[2].text.format.schema.required,['out','tone','searchQuery']);
  assert.doesNotMatch(JSON.stringify(requests[2]),/face_1|甩尾|reaction|move_2|触发条件/);
});
