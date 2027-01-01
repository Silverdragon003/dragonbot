import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {projectRoot} from '../../platform/paths.mjs';
import {installCompanion,parseCompanion,profileDir} from '../../providers/profile.mjs';
import {createDialogue} from '../../apps/server/dialogue.mjs';
import {introduction,persona} from '../../providers/llm/persona.mjs';
import {voicePersona} from '../../providers/realtime/voice-settings.mjs';
import {phoneAnswer} from '../../providers/llm/model.mjs';
import {configureProvider,forCall} from '../../providers/llm/provider.mjs';

const sheet=name=>readFileSync(join(projectRoot,'prompts',name+'.md'),'utf8').trim();
const personality=sheet('大肥鱼'),voiceStyle=sheet('大肥鱼语音');

// Import only function definitions. Never run the panel, register its events,
// look up the current user's credentials or launch a bridge.
const harness=String.raw`
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Security
$repo=$env:TEST_REPO
$localRoot=Join-Path $env:LOCALAPPDATA 'local'
$utf8=[Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding=$utf8
foreach($file in 'panel.ps1','companions.ps1'){
    $source=[IO.File]::ReadAllText((Join-Path $repo ('desktop\'+$file)))
    $ast=[ScriptBlock]::Create($source).Ast
    foreach($fn in $ast.FindAll({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst]},$false)){
        if($file -eq 'companions.ps1' -or $fn.Name -in 'Read-Login','Save-Login'){
            . ([ScriptBlock]::Create($fn.Extent.Text))
        }
    }
}
function Get-OpenAIKeyFor {return ''}
function Get-DeepSeekKeyFor {return ''}
function Get-LocalDeepSeekKey {return ''}
function Set-ActiveCompanion($id){$script:activeId=$id}
function Check-PresetChoice($expected){
    # In-memory placeholders only. No UI assembly, event handler or window.
    $uiCompanionList=@{Items=[Collections.ArrayList]::new()}
    $uiCompanionWhale=@{}
    $uiCompanionCount=@{}
    $script:slots=@{}
    Update-CompanionList
    if($uiCompanionWhale.Visibility -ne $expected){throw ('preset choice should be '+$expected)}
}
function Use-Fixture($folder){
    $script:dir=Join-Path $env:LOCALAPPDATA $folder
    [void][IO.Directory]::CreateDirectory($dir)
    $script:bookFile=Join-Path $dir 'companions.dpapi'
    $script:bookFault=$false
    $script:book=@()
}
`;

function fixtureRoot(t){
  const root=mkdtempSync(join(tmpdir(),'whale-preset-'));
  t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:3}));
  return root;
}
function runDesktop(t,checks){
  const root=fixtureRoot(t);
  const {SystemRoot}=process.env;
  const run=spawnSync('powershell.exe',['-NoLogo','-NoProfile','-NonInteractive','-Command',harness+checks],{
    cwd:root,env:{SystemRoot,windir:SystemRoot,TEMP:root,TMP:root,LOCALAPPDATA:root,APPDATA:root,TEST_REPO:projectRoot},
    encoding:'utf8',windowsHide:true,timeout:20000
  });
  assert.equal(run.status,0,run.error?.message||run.stderr);
  return {root,stdout:run.stdout};
}

const desktop=String.raw`
Use-Fixture 'fresh'
Read-CompanionBook
if($script:bookFault -or $script:book.Count -ne 2 -or $script:book[0].id -cne 'astra'){throw 'first launch'}
if(![IO.File]::Exists($script:bookFile)){throw 'defaults were not persisted'}
$whale=$script:book[1]
if($whale.preset -cne 'whale' -or $whale.personality -cne '' -or $whale.voiceStyle -cne '' -or
   !$whale.PSObject.Properties['promptVersion']){throw 'new whale should follow the prompt files'}
if($whale.openaiKey -or $whale.deepseekKey -or $whale.customKey){throw 'preset credentials'}
if((New-WhaleCompanionRecord).id -ceq $whale.id){throw 'reused profile id'}
if((Get-CompanionLoginPath $whale.id) -cne (Join-Path $dir ('companions\'+$whale.id+'\qq.dpapi'))){throw 'shared QQ login'}
if([IO.File]::Exists((Get-CompanionLoginPath $whale.id))){throw 'unexpected binding'}
Select-InitialCompanion
if($script:activeId -cne 'astra'){throw 'no-key default'}
Check-PresetChoice 'Collapsed'
ConvertTo-BridgeLine (Get-CompanionPublicSettings $whale)

Read-CompanionBook
if($script:book.Count -ne 2 -or $script:book[1].id -cne $whale.id){throw 'unstable first launch'}
$edited=$script:book[1]
$edited.name='小蓝'
$edited.personality='自定义'
$edited.voiceStyle='轻声'
$edited.avatar='off'
$edited.enabled=$false
Save-CompanionBook $script:book
Read-CompanionBook
$loaded=Get-Companion $whale.id
if($script:book.Count -ne 2 -or $loaded.name -cne '小蓝' -or $loaded.personality -cne '自定义' -or
   $loaded.voiceStyle -cne '轻声' -or $loaded.avatar -cne 'off' -or $loaded.enabled){throw 'edited profile overwritten'}

foreach($marker in 'qq.dpapi','memory-key.dpapi','companions','book'){
    Use-Fixture ('legacy-'+$marker)
    $path=Join-Path $dir $marker
    if($marker -eq 'companions'){[void][IO.Directory]::CreateDirectory($path)}
    elseif($marker -eq 'book'){Save-CompanionBook @(New-CompanionRecord 'astra' 'Astra')}
    else{[IO.File]::WriteAllText($path,'fixture')}
    Read-CompanionBook
    if($script:bookFault -or $script:book.Count -ne 1 -or $script:book[0].id -cne 'astra'){throw ('legacy '+$marker)}
    Check-PresetChoice 'Visible'
}
Save-CompanionBook ($script:book + (New-WhaleCompanionRecord))
Read-CompanionBook
if($script:book.Count -ne 2 -or $script:book[1].name -cne '大肥鱼'){throw 'manual addition'}
Check-PresetChoice 'Collapsed'
Use-Fixture 'damaged'
[IO.File]::WriteAllText($script:bookFile,'damaged')
Read-CompanionBook
if(!$script:bookFault -or [IO.File]::ReadAllText($script:bookFile) -cne 'damaged'){throw 'unreadable book overwritten'}
Check-PresetChoice 'Collapsed'
`;

test('Windows seeds the whale once and preserves edited, legacy and unreadable profiles',
  {skip:process.platform!=='win32'},t=>{
    const {root,stdout}=runDesktop(t,desktop);
    const raw=JSON.parse(stdout);
    for(const key of ['openaiKey','customKey','deepseekKey','login','greeting','preset','promptVersion'])assert(!Object.hasOwn(raw,key));
    assert.equal(raw.promptPreset,'whale');
    const p=parseCompanion(raw);
    assert.match(p.id,/^[a-f0-9]{32}$/);
    assert.equal(profileDir(root,p.id),join(root,'companions',p.id));
    assert.equal(p.name,'大肥鱼');
    assert.equal(p.promptPreset,'whale');
    assert.equal(p.personality,'');
    assert.equal(p.voiceStyle,'');
    assert.equal(p.avatar,'whale');
    assert.equal(p.localAsr,true);
    assert.deepEqual([p.chatSource,p.callSource,p.auxSource],Array(3).fill('deepseek'));
    assert.deepEqual([p.model,p.voiceModel,p.auxModel],Array(3).fill('deepseek-flash'));
  });

test('desktop greetings stay private, persist independently and fall back after clearing or upgrading',
  {skip:process.platform!=='win32'},t=>{
    runDesktop(t,String.raw`
Use-Fixture 'greetings'
Read-CompanionBook
$astra,$whale=$script:book
$windowSeat='靠窗的位置，给你留着呢。'
$rice='我饿了~要吃白饭~'
if($astra.greeting -cne '' -or $whale.greeting -cne '' -or $whale.preset -cne 'whale'){throw 'preset greeting fields'}
if((Get-CompanionGreeting $astra) -cne $windowSeat){throw 'default Astra greeting'}
if((Get-CompanionGreeting $whale) -cne $rice){throw 'default whale greeting'}
$other=New-CompanionRecord ('b'*32) '小满'
$generic=Get-CompanionGreeting $other
if([string]::IsNullOrWhiteSpace($generic) -or $generic -eq $windowSeat -or $generic -eq $rice){throw 'generic greeting'}
$other.avatar='whale'
if((Get-CompanionGreeting $other) -cne $generic){throw 'avatar alone changed the greeting'}
$other.avatar=''

$astra.greeting='今天想去哪儿？'
$whale.greeting='晚饭给你留了一份。'
$whale.name='小蓝'
$whale.avatar='off'
Save-CompanionBook @($astra,$whale,$other)
Read-CompanionBook
$astra,$whale,$other=$script:book
if((Get-CompanionGreeting $astra) -cne '今天想去哪儿？' -or (Get-CompanionGreeting $whale) -cne '晚饭给你留了一份。' -or
   (Get-CompanionGreeting $other) -cne $generic){throw 'shared or lost greeting'}
foreach($entry in $astra,$whale){
    $settings=Get-CompanionPublicSettings $entry
    if($settings.ContainsKey('greeting') -or ($settings|ConvertTo-Json -Depth 8).Contains($entry.greeting)){throw 'greeting sent to bridge'}
}
$whale.greeting=''
Save-CompanionBook $script:book
Read-CompanionBook
if((Get-CompanionGreeting $script:book[1]) -cne $rice -or
   (Get-CompanionGreeting $script:book[0]) -cne '今天想去哪儿？'){throw 'cleared greeting after rename'}

Use-Fixture 'before-greetings'
$oldAstra=New-CompanionRecord 'astra' 'Astra'
$oldWhale=New-WhaleCompanionRecord
foreach($entry in $oldAstra,$oldWhale){
    $entry.PSObject.Properties.Remove('greeting')
    $entry.PSObject.Properties.Remove('preset')
}
Save-CompanionBook @($oldAstra,$oldWhale)
Read-CompanionBook
if($script:bookFault -or $script:book.Count -ne 2){throw 'legacy greetings migration'}
foreach($entry in $script:book){
    if(!$entry.PSObject.Properties['greeting'] -or $entry.greeting -cne ''){throw 'missing empty greeting'}
}
if((Get-CompanionGreeting $script:book[0]) -cne $windowSeat -or
   (Get-CompanionGreeting $script:book[1]) -cne $rice){throw 'legacy greeting fallback'}
`);
  });

test('Windows updates only unedited whale prompts on load without rewriting stored profiles',
  {skip:process.platform!=='win32'},t=>{
    runDesktop(t,String.raw`
Use-Fixture 'previous-whale'
$astra=New-CompanionRecord 'astra' 'Astra'
$chat=[IO.File]::ReadAllText((Join-Path $repo 'prompts\大肥鱼.md')).Trim()
$voice=[IO.File]::ReadAllText((Join-Path $repo 'prompts\大肥鱼语音.md')).Trim()
$beforeChat=$chat.Replace('台词要自然到能直接发出去或念出来。别把括号动作、内心旁白或表情指令写进台词里。','只说能直接发出去或念出来的话，省去括号动作、内心旁白和表情指令。')
$beforeVoice=$voice.Replace('笑意、犹豫和心虚都藏在语气和停顿里，台词里不用描述自己的表情和动作。','只念对白，动作和表情交给形象去做。')
if($beforeChat -ceq $chat -or $beforeVoice -ceq $voice){throw 'missing legacy text'}
$legacy=New-WhaleCompanionRecord
$legacy.PSObject.Properties.Remove('preset')
$legacy.personality=$beforeChat -replace '\r?\n',[Environment]::NewLine
$legacy.voiceStyle=$beforeVoice
$shipped=New-WhaleCompanionRecord
$shipped.name='小蓝'
$shipped.avatar='off'
$shipped.personality=$chat
$shipped.voiceStyle=$voice
$edited=New-WhaleCompanionRecord
$edited.personality=$beforeChat+' 叫我船长。'
$edited.voiceStyle=$beforeVoice
$spoken=New-WhaleCompanionRecord
$spoken.personality=$chat
$spoken.voiceStyle=$voice+' 放慢一点。'
$other=New-CompanionRecord ('f'*32) '另一位伙伴'
$other.avatar='whale'
$other.personality=$beforeChat
$other.voiceStyle=$beforeVoice
foreach($entry in $legacy,$shipped,$edited,$spoken,$other){$entry.PSObject.Properties.Remove('promptVersion')}
$pinned=New-WhaleCompanionRecord
$pinned.personality=$chat
$pinned.voiceStyle=$voice
Save-CompanionBook @($astra,$legacy,$shipped,$edited,$spoken,$other,$pinned)
$disk=[Convert]::ToBase64String([IO.File]::ReadAllBytes($script:bookFile))
Read-CompanionBook
if($script:bookFault -or $script:book.Count -ne 7){throw 'cannot read previous profiles'}
foreach($entry in $legacy,$shipped){
    $loaded=Get-Companion $entry.id
    $current=Get-CompanionPublicSettings $loaded
    if(!$loaded.promptVersion -or $current.promptPreset -cne 'whale' -or $current.personality -cne '' -or
       $current.voiceStyle -cne ''){throw 'shipped prompts did not migrate to file defaults'}
}
$saved=Get-Companion $edited.id
if($saved.personality -cne $edited.personality -or $saved.voiceStyle -cne ''){throw 'custom chat was lost'}
$saved=Get-Companion $spoken.id
if($saved.personality -cne '' -or $saved.voiceStyle -cne $spoken.voiceStyle){throw 'custom voice was lost'}
$saved=Get-Companion $pinned.id
if($saved.personality -cne $chat -or $saved.voiceStyle -cne $voice){throw 'explicit copies were migrated again'}
$untouched=Get-Companion $other.id
if($untouched.personality -cne $beforeChat -or $untouched.voiceStyle -cne $beforeVoice -or
   (Get-CompanionPublicSettings $untouched).promptPreset){throw 'avatar changed another profile'}
if($disk -cne [Convert]::ToBase64String([IO.File]::ReadAllBytes($script:bookFile))){throw 'read rewrote vault'}
# A partial installation must retain the embedded copy for any missing file.
$repo=Join-Path $dir 'incomplete'
[void][IO.Directory]::CreateDirectory((Join-Path $repo 'prompts'))
[IO.File]::WriteAllText((Join-Path $repo 'prompts\大肥鱼.md'),$chat)
Read-CompanionBook
$partial=Get-Companion $shipped.id
if($script:bookFault -or $partial.personality -cne '' -or $partial.voiceStyle -cne $voice){throw 'lost missing template'}
`);
  });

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
  for(const language of ['zh','ja'])await forCall(phoneAnswer)('',[],'刚才说错了。',{language});
  assert.equal(prompts.length,2);
  for(const prompt of prompts){
    assert.ok(prompt.includes(personality)&&prompt.includes(voiceStyle));
    assert.match(prompt,/主人/);
    assert.doesNotMatch(prompt,/只说能直接发出去|只念对白/);
    assert.match(prompt,/单个合法 JSON 对象/);
    assert.doesNotMatch(prompt,/银龙|用「私」「君」/);
  }
  assert.match(prompts[1],/ご主人様/);
});
