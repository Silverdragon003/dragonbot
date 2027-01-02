import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmdirSync,unlinkSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {voicePersona,readLocalVoices,effectiveVoice,canUseVoice} from '../../providers/realtime/voice-settings.mjs';
import {liveSession} from '../../providers/realtime/live-model.mjs';
import {persona} from '../../providers/llm/persona.mjs';
import {createDialogue} from '../../apps/server/dialogue.mjs';
import {answer} from '../../providers/llm/model.mjs';
import {initial} from '../../core/memory/memory.mjs';

const silver={id:'voice_synthetic_test_1234',prompt:'Test voice only, do not copy into preferences.'};
const profile={type:'prompt',...silver};
function temporary(t,name){
  const dir=mkdtempSync(join(tmpdir(),'astra-voice-'));
  const file=join(dir,name);
  t.after(()=>{if(existsSync(file))unlinkSync(file);rmdirSync(dir);});
  return {dir,file};
}

test('voice sheet reloads, including after an empty save or a temporary missing file',t=>{
  const {file}=temporary(t,'语音人格.md');
  const fallback=voicePersona(file);
  assert.match(fallback,/银龙/);
  writeFileSync(file,'\uFEFF清亮、随性');
  assert.equal(voicePersona(file),'清亮、随性');
  writeFileSync(file,'下次电话生效');
  assert.equal(voicePersona(file),'下次电话生效');
  for(const text of ['','\n','\0','\uFFFD']){writeFileSync(file,text);assert.equal(voicePersona(file),fallback);}
  writeFileSync(file,'风'.repeat(6000));assert.ok(voicePersona(file).length<=3200);
});
test('only local prompt-generated voice metadata is accepted. Missing or malformed data falls back to Marin',t=>{
  const {dir,file}=temporary(t,'silver-voice.json');
  assert.equal(readLocalVoices(dir).silver,null);
  for(const bad of ['{',JSON.stringify({...profile,id:'file:/tmp/example'}),JSON.stringify({...profile,type:'audio_sample'}),
    JSON.stringify({...profile,prompt:' '}),JSON.stringify({...profile,prompt:'x'.repeat(2001)})]){
    writeFileSync(file,bad);assert.equal(readLocalVoices(dir).silver,null);
  }
  writeFileSync(file,'\uFEFF'+JSON.stringify({...profile,unused:'ignored'}));
  assert.deepEqual(readLocalVoices(dir).silver,silver);
  assert.equal(effectiveVoice({},readLocalVoices(dir)),'silver');
  assert.equal(effectiveVoice({voiceChoice:'silver'},{}),'marin');
  assert.equal(canUseVoice('silver',{}),false);
  assert.equal(canUseVoice('marin',{}),true);
  assert.equal(canUseVoice('voice_other_test_id',{silver}),false);
});
test('Changing the native voice changes only the audio selection. Neither native calls nor QQ text use the speech sheet',async t=>{
  const a=liveSession({designed:{id:silver.id}}),b=liveSession();
  assert.deepEqual(a.audio.output.voice,{id:silver.id});
  assert.equal(b.audio.output.voice,'marin');
  assert.deepEqual({...a,audio:b.audio},b);
  assert.ok(!b.instructions.includes(silver.prompt));
  for(const s of [a,b]){
    assert.equal(s.instructions,persona().slice(0,6800));
    assert.ok(!s.instructions.includes(voicePersona()));
    assert.deepEqual(s.input,[]);
    assert.equal(s.store,false);
    assert.equal(s.delegation.type,'client');
    assert.equal(JSON.stringify(s.input).includes(voicePersona()),false);
  }
  t.mock.method(globalThis,'fetch',async(_,opts)=>{
    const req=JSON.parse(opts.body);
    assert.ok(JSON.stringify(req).includes(JSON.stringify(persona()).slice(1,-1)));
    assert.ok(!JSON.stringify(req).includes(JSON.stringify(voicePersona()).slice(1,-1)));
    assert.ok(!opts.body.includes(silver.id)&&!opts.body.includes(silver.prompt));
    return Response.json({output:[{type:'message',content:[{text:'{"out":"ok"}'}]}]});
  });
  await answer('offline',[],'早安',{});
});
function fixture(custom=silver,additional=null,cheerful=null){
  let db={...initial(Date.now()),turns:[{user:'今天呢',assistant:'晴天'}]};
  let live,bot,n=0,fail=false;
  const sent=[],events=[];
  function start(){
    bot=createDialogue({owner:'me',localVoices:{silver:custom,frost:additional,sugar:cheerful},voiceFactory:cfg=>{live=cfg;return {phase:'active',stop(){}};},
      ask:async()=>{assert.fail('no text model')},openStorage:()=>({load:()=>structuredClone(db),
        save:value=>{if(fail)throw Error('disk');db=structuredClone(value);}}),
      send:async(_,text)=>sent.push(text),report:(type,payload)=>events.push({type,...payload}),
      recall:{mode:'fixture',prune(){},search:async()=>[]}});
    bot.ready();
  }
  start();
  return {start,sent,events,profile:()=>db,context:()=>live.readContext(),change:value=>bot.configure('voiceChoice',value),
    fail:()=>{fail=true;},msg(text,author='me',kind='c2c'){
      const id='evt'+(++n);
      return bot.handle({kind,messageId:id,author:{id:author},content:text,replyTarget:{scope:kind,targetId:author,msgId:id}});
    }};
}
test('panel voice selection persists; an ongoing call keeps its snapshot; no credentials, texts or audio written',async()=>{
  const a=fixture(),first=await a.context();
  assert.deepEqual(first.designed,{id:silver.id});
  assert.ok(!JSON.stringify(first).includes(silver.prompt));
  const before=structuredClone(a.profile());
  assert.equal(a.change('marin'),'ok');
  assert.deepEqual({...before,voiceChoice:'marin'},a.profile());
  assert.notEqual((await a.context()).designed?.id,silver.id);
  assert.deepEqual(first.designed,{id:silver.id});
  a.start();assert.notEqual((await a.context()).designed?.id,silver.id);
  assert.equal(a.change('silver'),'ok');a.start();
  assert.deepEqual((await a.context()).designed,{id:silver.id});
  assert.equal(a.change('voice_unknown'),'invalid');
  assert.equal(a.sent.length,0);
  const data=JSON.stringify([a.profile(),a.events]);
  assert.ok(!data.includes(silver.id)&&!data.includes(silver.prompt));
  a.fail();assert.equal(a.change('marin'),'storage');
  assert.equal(a.profile().voiceChoice,'silver');
});
test('QQ owner can inspect and change the next call. Others and arbitrary IDs cannot select a voice',async()=>{
  const a=fixture();
  await a.msg('/声线 Marin','other');await a.msg('/声线 Marin','me','group');
  assert.equal(a.sent.length,0);
  await a.msg('/声线');assert.match(a.sent.at(-1),/银月/);
  await a.msg('/声线 voice_unknown');
  assert.deepEqual((await a.context()).designed,{id:silver.id});
  await a.msg('/声线 mArIn');
  assert.match(a.sent.at(-1),/Marin/);
  a.start();assert.notEqual((await a.context()).designed?.id,silver.id);
  await a.msg('/声线 银月');
  assert.match(a.sent.at(-1),/银月/);
  assert.deepEqual((await a.context()).designed,{id:silver.id});
  assert.equal(a.profile().turns.length,1);
  assert.equal(a.profile().pushed,0);
  const b=fixture(null);
  assert.equal(b.change('silver'),'invalid');
  await b.msg('/声线 银月');
  assert.match(b.sent.at(-1),/Marin/);
  assert.notEqual((await b.context()).designed?.id,silver.id);
});
const frost={id:'voice_fictional_frost01234',prompt:'Synthetic test voice for Frost only.'};
test('Frost only reads its trusted local metadata. An unavailable selection falls back to Marin',t=>{
  const {dir,file}=temporary(t,'frost-voice.json');
  assert.equal(readLocalVoices(dir).frost,null);
  for(const invalid of ['{',JSON.stringify({...frost,type:'audio_sample'}),JSON.stringify({...frost,id:'file:/tmp/example',type:'prompt'})]){
    writeFileSync(file,invalid);assert.equal(readLocalVoices(dir).frost,null);
  }
  writeFileSync(file,'\uFEFF'+JSON.stringify({type:'prompt',...frost,extra:'ignore'}));
  assert.deepEqual(readLocalVoices(dir).frost,frost);
  assert.equal(readLocalVoices(dir).silver,null);
  assert.equal(effectiveVoice({},{silver,frost}),'silver');
  assert.equal(effectiveVoice({voiceChoice:'frost'},{silver}),'marin');
  assert.equal(effectiveVoice({voiceChoice:'marin'},{silver,frost}),'marin');
  assert.equal(canUseVoice('frost',{frost}),true);
  assert.equal(canUseVoice('frost',{silver}),false);
  assert.equal(canUseVoice(frost.id,{silver,frost}),false);
});
test('only the owner can enable Frost. A new call uses one profile and preserves Astra across restart and switch-back',async()=>{
  const a=fixture(silver,frost),first=await a.context();
  assert.deepEqual(first.designed,{id:silver.id});
  assert.notEqual(first.designed?.id,frost.id);
  await a.msg('/声线 霜羽','other');
  await a.msg('/声线 霜羽','me','group');
  assert.equal(a.sent.length,0);
  await a.msg('/声线');assert.match(a.sent.at(-1),/霜羽/);
  await a.msg('/声线 '+frost.id);
  assert.notEqual((await a.context()).designed?.id,frost.id);
  await a.msg('/声线 霜羽');
  assert.match(a.sent.at(-1),/霜羽/);
  assert.equal(a.profile().voiceChoice,'frost');
  a.start();
  const ctx=await a.context(),session=liveSession(ctx);
  assert.notEqual(ctx.designed?.id,silver.id);
  assert.deepEqual(ctx.designed,{id:frost.id});
  assert.deepEqual(session.audio.output.voice,{id:frost.id});
  assert.equal(session.instructions,persona().slice(0,6800));
  assert.ok(!session.instructions.includes(frost.prompt));
  assert.ok(!session.instructions.includes(silver.prompt));
  assert.ok(!JSON.stringify(session.input).includes(frost.prompt));
  assert.equal(session.store,false);
  assert.deepEqual(liveSession(first).audio.output.voice,{id:silver.id});
  assert.equal(a.change('marin'),'ok');
  const builtin=liveSession(await a.context());
  assert.equal(builtin.audio.output.voice,'marin');
  assert.ok(!builtin.instructions.includes(frost.prompt));
  await a.msg('/声线 FrOsT');
  assert.deepEqual((await a.context()).designed,{id:frost.id});
  assert.equal(a.change('silver'),'ok');
  assert.deepEqual((await a.context()).designed,{id:silver.id});
  assert.notEqual((await a.context()).designed?.id,frost.id);
  const data=JSON.stringify([a.profile(),a.events,a.sent]);
  assert.ok(!data.includes(frost.id)&&!data.includes(frost.prompt));
  assert.equal(a.profile().turns.length,1);
  const b=fixture(silver,null);
  assert.equal(b.change('frost'),'invalid');
  await b.msg('/声线 霜羽');
  assert.deepEqual((await b.context()).designed,{id:silver.id});
});
const sugar={id:'voice_synthetic_sugar123456',prompt:'A cheerful fictional heroine for testing.'};
test('Sugar only loads trusted prompt metadata, never overwrites an existing preference and fails safely',t=>{
  const {dir,file}=temporary(t,'sugar-voice.json');
  assert.equal(readLocalVoices(dir).sugar,null);
  for(const bad of ['invalid',JSON.stringify({...sugar,type:'audio_sample'}),JSON.stringify({...sugar,id:'file:///tmp/sugar',type:'prompt'})]){
    writeFileSync(file,bad);assert.equal(readLocalVoices(dir).sugar,null);
  }
  writeFileSync(file,'\uFEFF'+JSON.stringify({type:'prompt',...sugar,extra:'ignored'}));
  assert.deepEqual(readLocalVoices(dir).sugar,sugar);
  assert.equal(readLocalVoices(dir).frost,null);
  assert.equal(readLocalVoices(dir).silver,null);
  assert.equal(effectiveVoice({},{silver,frost,sugar}),'silver');
  for(const value of ['marin','silver','frost','sugar']){
    assert.equal(effectiveVoice({voiceChoice:value},{silver,frost,sugar}),value);
  }
  assert.equal(effectiveVoice({voiceChoice:'sugar'},{silver,frost}),'marin');
  assert.equal(canUseVoice('sugar',{sugar}),true);
  assert.equal(canUseVoice(sugar.id,{silver,frost,sugar}),false);
});
test('Sugar is owner-only and survives restart. Other voices keep the same base persona and current calls keep their snapshot',async()=>{
  const a=fixture(silver,frost,sugar);
  assert.equal(a.change('frost'),'ok');
  const first=await a.context();
  await a.msg('/声线 星糖','other');await a.msg('/声线 星糖','me','group');
  assert.equal(a.sent.length,0);
  await a.msg('/声线');assert.match(a.sent.at(-1),/星糖/);
  await a.msg('/声线 '+sugar.id);
  assert.notEqual((await a.context()).designed?.id,sugar.id);
  await a.msg('/声线 星糖');assert.match(a.sent.at(-1),/下一通用星糖/);
  assert.equal(a.profile().voiceChoice,'sugar');
  a.start();
  const ctx=await a.context(),session=liveSession(ctx);
  assert.deepEqual(ctx.designed,{id:sugar.id});
  assert.notEqual(ctx.designed?.id,frost.id);assert.notEqual(ctx.designed?.id,silver.id);
  assert.deepEqual(session.audio.output.voice,{id:sugar.id});
  assert.equal(session.instructions,persona().slice(0,6800));
  assert.ok(!session.instructions.includes(sugar.prompt));
  for(const other of [silver,frost])assert.ok(!session.instructions.includes(other.prompt));
  assert.ok(!JSON.stringify(session.input).includes(sugar.prompt));assert.equal(session.store,false);
  assert.deepEqual(liveSession(first).audio.output.voice,{id:frost.id});
  for(const name of ['marin','silver','frost']){
    assert.equal(a.change(name),'ok');
    const next=liveSession(await a.context());
    assert.equal(next.instructions,session.instructions);
    assert.deepEqual(next.audio.output.voice,name==='marin'?'marin':{id:(name==='frost'?frost:silver).id});
  }
  await a.msg('/声线 SuGaR');assert.equal(a.profile().voiceChoice,'sugar');
  assert.equal(a.profile().turns.length,1);
  assert.equal(a.change('frost'),'ok');a.fail();assert.equal(a.change('sugar'),'storage');
  assert.equal(a.profile().voiceChoice,'frost');
  const data=JSON.stringify([a.profile(),a.events,a.sent]);
  assert.ok(!data.includes(sugar.id)&&!data.includes(sugar.prompt));
  const b=fixture(silver,frost);
  assert.equal(b.change('sugar'),'invalid');await b.msg('/声线 星糖');
  assert.deepEqual((await b.context()).designed,{id:silver.id});
});

test('Absent project voices stay out of help, status and old QQ commands, preserving the selected built-in',async()=>{
  const a=fixture(null);
  assert.equal(a.change('harema'),'ok');
  for(const command of ['/帮助','/声线','/声线 星糖','/声线 霜羽','/声线 银月']){
    await a.msg(command);
    assert.doesNotMatch(a.sent.at(-1),/星糖|霜羽|银月/);
    assert.match(a.sent.at(-1),/Harema/);
    assert.match(a.sent.at(-1),/Marin/);
    assert.doesNotMatch(a.sent.at(-1),/Harema.{0,6}日语|Marin.{0,6}普通话/);
    assert.equal(a.profile().voiceChoice,'harema');
  }
  for(const key of ['silver','sugar','frost']){
    assert.equal(a.change(key),'invalid');
    assert.equal(effectiveVoice({voiceChoice:key}),'marin');
  }
  const ctx=await a.context();
  assert.equal(liveSession(ctx).audio.output.voice,'harema');
});

test('Harema is an optional native voice through both panel and QQ, never an implicit default',async()=>{
  const a=fixture(null);
  assert.equal(liveSession(await a.context()).audio.output.voice,'marin');
  await a.msg('/声线 Harema','other');await a.msg('/声线 Harema','me','group');
  assert.equal(a.sent.length,0);
  assert.equal(a.change('harema'),'ok');a.start();
  const original=await a.context();
  assert.equal(original.nativeVoice,'harema');
  assert.equal(liveSession(original).audio.output.voice,'harema');
  assert.equal(liveSession(original,'live-ja').audio.output.voice,'marin');
  assert.equal(liveSession(original,'live-zh').audio.output.voice,'marin');
  await a.msg('/声线 Marin');a.start();
  assert.equal((await a.context()).nativeVoice,'marin');
  await a.msg('/声线 HaReMa');
  assert.match(a.sent.at(-1),/Harema/);
  assert.equal(a.profile().voiceChoice,'harema');a.start();
  await a.msg('/声线 状态');assert.match(a.sent.at(-1),/Harema/);
  assert.equal((await a.context()).nativeVoice,'harema');
  const c=fixture();
  assert.equal(c.change('harema'),'ok');
  assert.notEqual((await c.context()).designed?.id,silver.id);
  assert.equal(c.change('silver'),'ok');
  assert.deepEqual(liveSession(await c.context()).audio.output.voice,{id:silver.id});
});
test('Bailin changes only native audio, survives a restart and is selectable by the owner alone',async()=>{
  const a=fixture(null);
  const before=await a.context();
  await a.msg('/声线 Bailin','other');await a.msg('/声线 Bailin','me','group');
  assert.equal(a.sent.length,0);assert.equal((await a.context()).nativeVoice,'marin');
  await a.msg('/声线');
  assert.match(a.sent.at(-1),/\/声线 Bailin/);
  assert.equal(a.change('bailin'),'ok');
  assert.equal(a.events.at(-1).voiceChoice,'bailin');
  a.start();
  const selected=await a.context();
  assert.equal(selected.nativeVoice,'bailin');
  assert.deepEqual(liveSession(selected),{...liveSession({...selected,nativeVoice:'marin'}),audio:{output:{voice:'bailin'}}});
  assert.equal(liveSession(before).audio.output.voice,'marin');
  assert.deepEqual(liveSession(selected,'vc','zh'),liveSession(selected));
  assert.deepEqual(liveSession(selected,'vc','ja'),liveSession(selected));
  assert.equal(liveSession(selected,'live-zh').audio.output.voice,'marin');
  assert.equal(liveSession({nativeVoice:'voice_untrusted'}).audio.output.voice,'marin');
  assert.equal(a.change('harema'),'ok');
  await a.msg('/声线 bAiLiN');
  assert.equal(a.profile().voiceChoice,'bailin');assert.match(a.sent.at(-1),/下一通用Bailin/);
  await a.msg('/声线 状态');assert.match(a.sent.at(-1),/下一通用Bailin/);
});
