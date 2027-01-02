import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {projectRoot} from '../../platform/paths.mjs';
import {installCompanion,parseCompanion} from '../../providers/profile.mjs';
import {createDialogue} from '../../apps/server/dialogue.mjs';
import {introduction,persona} from '../../providers/llm/persona.mjs';
import {voicePersona} from '../../providers/realtime/voice-settings.mjs';
import {phoneAnswer} from '../../providers/llm/model.mjs';
import {configureProvider,forCall} from '../../providers/llm/provider.mjs';

const sheet=name=>readFileSync(join(projectRoot,'presets',name.startsWith('大肥鱼')?'whale':'astra',['大肥鱼','人格设定'].includes(name)?'personality.md':'voice.md'),'utf8').trim();
const personality=sheet('大肥鱼'),voiceStyle=sheet('大肥鱼语音');

function fixtureRoot(t){
  const root=mkdtempSync(join(tmpdir(),'whale-preset-'));
  t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:3}));
  return root;
}

// Workers load one profile for their lifetime. Change the personal files
// between calls in that same worker, keeping both presets in the same folder.
function promptSnapshots(t,profile){
  const root=fixtureRoot(t);
  const probe=String.raw`
    import {mkdirSync,writeFileSync,unlinkSync} from 'node:fs';
    import {join} from 'node:path';
    import {installCompanion} from './providers/profile.mjs';
    import {persona,introduction} from './providers/llm/persona.mjs';
    import {voicePersona} from './providers/realtime/voice-settings.mjs';
    const dir=join(process.env.ASTRA_QQ_LOCAL,'prompts');
    mkdirSync(dir);
    installCompanion(JSON.parse(process.argv[1]));
    const read=()=>({chat:persona(),voice:voicePersona(),intro:introduction()});
    const file=name=>join(dir,name+'.md');
    const presets=[['人格设定','语音人格','银龙'],['大肥鱼','大肥鱼语音','鲸鱼']];
    const original=read();
    for(const [chat,,label] of presets)writeFileSync(file(chat),'## 自我介绍\n'+label+'个人版');
    const chatOnly=read();
    for(const [,voice,label] of presets)writeFileSync(file(voice),label+'语气');
    const both=read();
    for(const [chat,voice,label] of presets){
      writeFileSync(file(chat),'## 自我介绍\n'+label+'新版');
      unlinkSync(file(voice));
    }
    console.log(JSON.stringify([original,chatOnly,both,read()]));
  `;
  const run=spawnSync(process.execPath,['--input-type=module','-e',probe,JSON.stringify(profile)],{
    cwd:projectRoot,env:{SystemRoot:process.env.SystemRoot,LOCALAPPDATA:root,ASTRA_QQ_LOCAL:root},
    encoding:'utf8',windowsHide:true,timeout:10000
  });
  assert.equal(run.status,0,run.error?.message||run.stderr);
  return JSON.parse(run.stdout);
}

test('both presets follow their own chat and voice files independently of one-field overrides',t=>{
  const whale={id:'a'.repeat(32),name:'小蓝',avatar:'off',promptPreset:'whale'};
  for(const [profile,label,chat,voice] of [[whale,'鲸鱼',personality,voiceStyle],
    [{avatar:'whale'},'银龙',sheet('人格设定'),sheet('语音人格')]]){
    const [original,chatOnly,both,revised]=promptSnapshots(t,profile);
    assert.ok(original.chat.includes(chat));
    assert.equal(original.voice,voice);
    assert.ok(chatOnly.chat.includes(label+'个人版'));
    assert.deepEqual([chatOnly.intro,chatOnly.voice],[label+'个人版',voice]);
    assert.deepEqual(both,{...chatOnly,voice:label+'语气'});
    assert.deepEqual([revised.intro,revised.voice],[label+'新版',voice]);
    const [initial,,custom]=promptSnapshots(t,{...profile,personality:'## 自我介绍\n自己写的介绍'});
    assert.equal(initial.voice,voice);
    assert.deepEqual([custom.intro,custom.voice],['自己写的介绍',label+'语气']);
    const [,,spoken]=promptSnapshots(t,{...profile,voiceStyle:'小声说'});
    assert.deepEqual([spoken.intro,spoken.voice],[label+'个人版','小声说']);
  }
});

test('a matching name or avatar cannot select preset files for other companions',t=>{
  for(const profile of [{id:'c'.repeat(32),name:'大肥鱼',avatar:'whale'},{id:'astra',name:'小满'}]){
    const [original,...changed]=promptSnapshots(t,profile);
    for(const snapshot of changed)assert.deepEqual(snapshot,original);
    assert.doesNotMatch(original.chat+original.voice,/鲸鲸|银龙/);
  }
});

test('the whale has its own chat, voice and local QQ introduction',async t=>{
  // The provider checks its proxy settings before calling the mocked fetch.
  const before=process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA=fixtureRoot(t);
  t.after(()=>{if(before===undefined)delete process.env.LOCALAPPDATA;else process.env.LOCALAPPDATA=before;});
  const preset={id:'b'.repeat(32),name:'大肥鱼',promptPreset:'whale',personality,voiceStyle,avatar:'whale',
    chatSource:'deepseek',callSource:'deepseek',auxSource:'deepseek'};
  assert.throws(()=>parseCompanion({...preset,avatar:'../whale'}));
  assert.equal(installCompanion(preset).legacy,false);
  assert.ok(persona().includes(personality));
  assert.equal(voicePersona(),voiceStyle);
  const intro=introduction();
  assert.match(intro,/鲸鲸/);
  assert.doesNotMatch(intro,/##|Astra|银龙/);
  const sent=[];
  let calls=0;
  const d=createDialogue({owner:'owner',report:()=>{},send:async(_,text)=>sent.push(text),ask:async()=>{calls++}});
  for(const id of ['other','owner'])await d.handle({kind:'c2c',messageId:id,author:{id},content:'/人格',
    replyTarget:{scope:'c2c',targetId:id,msgId:id}});
  assert.deepEqual(sent,[intro]);
  assert.equal(calls,0);
  configureProvider('',undefined,'fixture');
  const prompts=[];
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    assert.equal(url,'https://api.deepseek.com/responses');
    const request=JSON.parse(init.body);
    assert.equal(request.model,'deepseek-flash');
    prompts.push(request.input[0].content);
    const text=JSON.stringify({out:'主人，对不起。',ja:'ご主人様、ごめんなさい。',tone:'soft'});
    return Response.json({status:'completed',output:[{type:'message',content:[{type:'output_text',text}]}]});
  });
  for(const language of ['zh','ja'])await forCall(phoneAnswer)('',[],'你能做表情吗？',{language,callAvatar:{mode:'full',custom:true}});
  assert.equal(prompts.length,2);
  for(const prompt of prompts){
    assert.ok(prompt.includes(personality)&&prompt.includes(voiceStyle));
    assert.match(prompt,/主人/);
    assert.match(prompt,/Live2D 形象就是你的虚拟身体.*语气.*带动表情.*动作/);
    assert.equal(prompt.split('Live2D').length,2);
    assert.doesNotMatch(prompt,/只说能直接发出去|只念对白/);
    assert.match(prompt,/单个合法 JSON 对象/);
    assert.doesNotMatch(prompt,/银龙|用「私」「君」/);
  }
  assert.match(prompts[1],/ご主人様/);
});
