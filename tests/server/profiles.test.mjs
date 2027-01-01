import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {chmodSync,existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,symlinkSync,unlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openProfiles} from '../../apps/server/profiles.mjs';
import {createProtection} from '../../platform/runtime/protection.mjs';
import {profileDir,parseCompanion} from '../../providers/profile.mjs';
import {projectRoot} from '../../platform/paths.mjs';
import {companionScope} from '../../platform/storage/vault.mjs';

function sandbox(t){
  const dir=mkdtempSync(join(tmpdir(),'dragon-profiles-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:3}));
  const root=join(dir,'档案');
  return {dir,root,book:join(root,'companions.dpapi')};
}
function fixture(t,opts={}){
  const box=sandbox(t),vault=new Map();
  const protection={
    seal(bytes){
      const mark=randomBytes(16).toString('hex');
      vault.set(mark,Buffer.from(bytes));
      return Buffer.from(mark);
    },
    open(mark){return Buffer.from(vault.get(mark.toString()));},
    batches:[],
    openMany(records){this.batches.push(records.length);return records.map(mark=>this.open(mark));}
  };
  const settings={root:box.root,env:{},protection,...opts};
  const read=file=>JSON.parse(protection.open(readFileSync(file)));
  const put=(file,data)=>writeFileSync(file,protection.seal(Buffer.from(JSON.stringify(data))));
  return {...box,read,put,protection,open:(create=true)=>openProfiles({...settings,create})};
}
const login={appId:'bot_123',userOpenid:'test-owner',appSecret:'private-test-app-secret'};

test('preview never creates or upgrades files and cannot launch or return credentials',t=>{
  const {root,open,put}=fixture(t,{env:{OPENAI_API_KEY:'fixture-only'}});
  const view=open(false);
  assert.deepEqual(view.list(),[]);
  assert.equal(existsSync(root),false);
  mkdirSync(root);
  put(join(root,'qq.dpapi'),login);
  const row=view.get('astra');
  assert.ok(row.qqBound&&row.hasOpenAI);
  for(const action of [
    ()=>view.credentialsFor(row.id,'openai'),()=>view.worker(row.id,{offline:true}),
    ()=>view.save(row.id,{name:'test'},row.revision),()=>view.add({name:'test'}),
    ()=>view.setKey(row.id,'openai','new'),()=>view.bind(row.id,login),
    ()=>view.pauseQQ(row.id,true),()=>view.removeBinding(row.id)
  ])assert.throws(action,{code:'locked'});
  assert.deepEqual(readdirSync(root),['qq.dpapi']);
  assert.equal(open().list().length,1);
  assert.deepEqual(readdirSync(root),['qq.dpapi']);
});

test('Web model changes select an actual call route, keeping failed edits out of the book',t=>{
  const {open}=fixture(t),book=open();
  const get=()=>book.get('astra');
  const save=patch=>book.save('astra',patch,get().revision);
  const prior=get().revision;
  assert.throws(()=>save({apiVoiceModel:'gpt-live-unavailable'}),{code:'invalid'});
  assert.throws(()=>save({apiVoiceModel:'gpt-6-luna',localAsr:false}),{code:'invalid'});
  assert.equal(get().revision,prior);
  assert.equal(save({apiVoiceModel:'gpt-6-luna'}).localAsr,true);
  assert.equal(book.worker('astra',{offline:true}).profile.voiceModel,'gpt-6-luna');
  assert.equal(save({apiVoiceModel:'gpt-live-1.2'}).localAsr,false);
  assert.equal(save({callSource:'subscription',subscriptionVoiceModel:'@default'}).localAsr,true);
  assert.equal(save({subscriptionVoiceModel:'@live'}).localAsr,false);
});

test('fresh profiles use stable Windows IDs, isolated memory and route-specific credentials',t=>{
  const {open,book,read}=fixture(t,{env:{OPENAI_API_KEY:'env-open',DEEPSEEK_API_KEY:'env-deep'}});
  const p=open(),[astra,whale]=p.list();
  assert.deepEqual([astra.name,whale.name],['Astra','大肥鱼']);
  assert.equal(read(book).profiles[1].id,whale.id);
  assert.equal(parseCompanion(p.worker(whale.id).profile).promptPreset,'whale');
  const second=p.add({name:'测试',avatar:'whale',personality:'模拟角色',enabled:false});
  assert.equal(second.preset,'');
  assert.throws(()=>p.add({name:'asTra'}),{code:'conflict'});
  const a=p.worker(astra.id),b=p.worker(whale.id);
  assert.equal(a.openaiKey,'env-open');
  assert.equal(b.deepseekKey,'env-deep');
  assert.equal('deepseekKey' in a||'openaiKey' in b,false);
  assert.notEqual(a.memoryKey,b.memoryKey);
  assert.equal(Buffer.from(a.memoryKey,'base64').length,32);
  const reopened=open();
  assert.equal(reopened.worker(astra.id).memoryKey,a.memoryKey);
  assert.equal(reopened.get(second.id).enabled,false);
  assert.throws(()=>p.worker('../astra'),{code:'missing'});
});

test('edits preserve unknown fields and concurrent changes, reject credentials in ordinary patches',t=>{
  const {open,book,put,read}=fixture(t);
  const p=open(),raw=read(book);
  raw.future={nested:[23]};
  raw.profiles[0].extra={token:'unknown-private'};
  put(book,raw);
  const id='astra',before=p.get(id),other=open();
  assert.ok(!JSON.stringify(p.list()).includes('unknown-private'));
  for(const patch of [{id:'new'},{openaiKey:'bad'},{preset:'whale'},{extra:{}},{name:'你'},
    {greeting:'重'.repeat(25)},{avatar:'../other'},{callSource:'bogus'},
    {personality:['x']},{apiCallEffort:'extreme'},{deepseekWindow:1300000},
    {endpoint:'https://me:pass@invalid.example/'},JSON.parse('{"__proto__":{}}')]){
    assert.throws(()=>p.save(id,patch,before.revision),{code:'invalid'});
  }
  const after=other.save(id,{greeting:'见到你啦',personality:'我想吃白饭'},before.revision);
  assert.notEqual(after.revision,before.revision);
  assert.throws(()=>p.save(id,{enabled:false},before.revision),{code:'conflict'});
  assert.equal(p.get(id).greeting,'见到你啦');
  assert.deepEqual(read(book).future,raw.future);
  assert.deepEqual(read(book).profiles[0].extra,raw.profiles[0].extra);
  assert.deepEqual(read(book).profiles[1],raw.profiles[1]);
});

test('existing separately selected call service and compatible chat endpoint survive WPF upgrade',t=>{
  const {open,root,book,put,read}=fixture(t);
  mkdirSync(root);
  const old={id:'astra',name:'Astra',protocol:'chat',model:'x-local',endpoint:'http://127.0.0.1:4312/v1',
    window:18000,callSource:'subscription',subscriptionChatModel:'test-s',subscriptionChatEffort:'high',
    localAsr:true,customKey:'only-for-local'};
  put(book,{version:1,profiles:[old]});
  const p=open(),row=p.get('astra');
  assert.equal(row.chatSource,'custom');
  assert.equal(row.subscriptionVoiceModel,'test-s');
  assert.equal(row.subscriptionVoiceEffort,'high');
  assert.deepEqual(read(book).profiles[0],old);
  const config=p.worker('astra'),profile=parseCompanion(config.profile);
  assert.equal(config.customKey,old.customKey);
  assert.equal(profile.model,'x-local');
  assert.equal(profile.callSource,'subscription');
  assert.equal(profile.auxSource,'subscription');
  assert.throws(()=>p.save('astra',{endpoint:'https://other.example'},row.revision),{code:'conflict'});
  const cleared=p.setKey('astra','custom','');
  const moved=p.save('astra',{endpoint:'https://other.example/responses'},cleared.revision);
  assert.equal(moved.endpoint,'https://other.example/v1');
  assert.equal(p.credentialsFor('astra','custom'),'');
});

test('key choice never leaks into roster, offline or unrelated providers, portable defaults ignore ambient keys',t=>{
  const env={OPENAI_API_KEY:'env-unused-1',DEEPSEEK_API_KEY:'env-unused-2'};
  const {open,root,put}=fixture(t,{env,portable:true});
  const p=open(),id='astra';
  assert.ok(!p.get(id).hasOpenAI&&!p.get(id).hasDeepSeek);
  put(join(root,'deepseek.dpapi'),{version:1,key:'local-deep'});
  let row=p.save(id,{useDeepLocal:true,useEnv:true},p.get(id).revision);
  assert.equal(p.credentialsFor(id,'deepseek'),'local-deep');
  assert.equal(p.credentialsFor(id,'openai'),'env-unused-1');
  assert.throws(()=>p.setKey(id,'deepseek','sk-proj-not-a-deepseek-key'),{code:'invalid'});
  assert.throws(()=>p.setKey(id,'custom','two\nlines'),{code:'invalid'});
  for(const provider of ['openai','custom','deepseek']){
    row=p.setKey(id,provider,'synthetic-'+provider);
    assert.equal(p.credentialsFor(id,provider),'synthetic-'+provider);
  }
  assert.doesNotMatch(JSON.stringify(p.list()),/synthetic-|env-unused|local-deep|openaiKey|deepseekKey|customKey/);
  const active=p.worker(id);
  assert.equal(active.openaiKey,'synthetic-openai');
  assert.ok(!('customKey' in active)&&!('deepseekKey' in active));
  p.save(id,{callSource:'deepseek',auxSource:'custom',customAuxModel:'helper',endpoint:'https://mock.example/v1'},row.revision);
  const config=p.worker(id);
  assert.equal(config.deepseekKey,'synthetic-deepseek');
  assert.equal(config.customKey,'synthetic-custom');
  assert.equal(parseCompanion(config.profile).auxModel,'helper');
  assert.doesNotMatch(JSON.stringify(p.worker(id,{offline:true})),/synthetic-|openaiKey|deepseekKey|customKey/);
});

test('verified bindings reserve the app even when paused, and a new QQ pair cannot inherit local memory',t=>{
  const {open,root}=fixture(t);
  const p=open(),[a,b]=p.list();
  const local=p.worker(a.id);
  const key=Buffer.from(local.memoryKey,'base64');
  const scope=companionScope(root,key,a.id);
  assert.throws(()=>p.bind(a.id,{...login,userOpenid:''}),{code:'invalid'});
  assert.ok(p.bind(a.id,login).qqBound);
  assert.deepEqual(companionScope(root,key,a.id,login.appId,login.userOpenid),scope);
  assert.ok(p.pauseQQ(a.id,true).qqPaused);
  assert.throws(()=>p.checkBinding(b.id,login.appId),{code:'duplicateBot'});
  assert.throws(()=>p.bind(b.id,login),{code:'duplicateBot'});
  assert.ok(p.worker(a.id).login.paused);
  assert.equal(p.pauseQQ(a.id,false).qqPaused,false);
  const offline=p.worker(a.id,{offline:true});
  assert.ok(offline.login.paused);
  assert.equal('appSecret' in offline.login,false);
  assert.doesNotMatch(JSON.stringify(p.list()),/private-test|test-owner|bot_123/);
  assert.throws(()=>p.removeBinding(a.id),{code:'locked'});
  const other={...login,userOpenid:'other-user'};
  p.bind(a.id,other);
  assert.notDeepEqual(companionScope(root,key,a.id,other.appId,other.userOpenid),scope);
  p.bind(b.id,{...login,appId:'other_bot'});
  assert.ok(!p.removeBinding(b.id).qqBound);
});

test('unchanged snapshots reuse decrypted metadata, pending QR credentials stay inactive',t=>{
  const {open,put,root,protection}=fixture(t);
  const [a,b]=open().list();
  mkdirSync(profileDir(root,b.id),{recursive:true});
  put(join(root,'qq.dpapi'),{...login,userOpenid:''});
  put(join(profileDir(root,b.id),'qq.dpapi'),{...login,appId:'other_bot'});
  put(join(root,'deepseek.dpapi'),{version:1,key:'fake'});
  const p=open();
  assert.deepEqual(protection.batches,[1,3]);
  assert.equal(p.get(a.id).qqBound,false);
  assert.equal('login' in p.worker(a.id),false);
  p.list();
  assert.deepEqual(protection.batches,[1,3]);
  put(join(root,'qq.dpapi'),login);
  assert.ok(p.get(a.id).qqBound);
  assert.deepEqual(protection.batches,[1,3,1]);
});

test('corrupted, replaced or orphaned records never cause new keys or a silent reset',t=>{
  const {open,root,book,put,read,protection}=fixture(t);
  const p=open(),key=join(root,'memory-key.dpapi');
  const original=read(book);
  const bads=[{version:2,profiles:original.profiles},{version:1,profiles:[...original.profiles,original.profiles[0]]},
    {version:1,profiles:[original.profiles[0],{...original.profiles[1],id:'../other'}]}];
  for(const bad of bads){
    put(book,bad);
    assert.throws(()=>open());
    assert.deepEqual(read(book),bad);
  }
  writeFileSync(book,'corrupt');
  assert.throws(()=>open(),{code:'locked'});
  unlinkSync(book);
  assert.throws(()=>p.list(),{code:'locked'});
  writeFileSync(join(root,'memory-test.enc'),'existing');
  assert.throws(()=>open().worker('astra'),{code:'locked'});
  assert.ok(!existsSync(book)&&!existsSync(key));
  writeFileSync(key,protection.seal(Buffer.alloc(16)));
  assert.throws(()=>open().worker('astra'),{code:'locked'});
  assert.equal(protection.open(readFileSync(key)).length,16);
});

test('substituted companion directories cannot redirect credentials',t=>{
  const {dir,root,open}=fixture(t),p=open(),other=join(dir,'other');
  const [,b]=p.list();
  mkdirSync(other);
  symlinkSync(other,join(root,'companions'),'junction');
  assert.throws(()=>p.bind(b.id,login),{code:'locked'});
  assert.throws(()=>p.worker(b.id),{code:'locked'});
  assert.deepEqual(readdirSync(other),[]);
});

if(process.platform==='win32')test('real CurrentUser DPAPI round trip with 2.x WPF read/save helpers and a synthetic book',t=>{
  const {root,book}=sandbox(t);
  const protection=createProtection({root});
  const p=openProfiles({root,env:{},create:true,protection});
  const [,b]=p.list();
  p.bind(b.id,login);
  const config=p.worker(b.id);
  assert.ok(!readFileSync(book).includes(Buffer.from('大肥鱼')));
  const code=[
    "$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Security",
    "$utf8=[Text.UTF8Encoding]::new($false);[Console]::OutputEncoding=$utf8",
    "$dir=$env:TEST_DIR;$script:bookFile=Join-Path $dir 'companions.dpapi';$script:isPortable=$false",
    "foreach($file in 'panel.ps1','companions.ps1'){",
    " $src=[IO.File]::ReadAllText((Join-Path $env:TEST_REPO ('desktop\\'+$file)))",
    " $ast=[ScriptBlock]::Create($src).Ast",
    " foreach($fn in $ast.FindAll({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst]},$false)){",
    "   if($file -eq 'companions.ps1' -or $fn.Name -in 'Read-Login','Save-Login','Get-MemoryKey'){. ([ScriptBlock]::Create($fn.Extent.Text))}",
    " }",
    "}",
    "Read-CompanionBook;if($script:bookFault){throw 'bad book'}",
    "$b=$script:book[1];$login=Read-Login (Get-CompanionLoginPath $b.id)",
    "$result=@{profile=(Get-CompanionPublicSettings $b);user=$login.userOpenid;key=(Get-MemoryKey (Get-CompanionHome $b.id))}",
    "$b.greeting='WPF';Save-CompanionBook $script:book",
    "$result | ConvertTo-Json -Compress -Depth 6"
  ].join('\n');
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(systemroot|windir|path|temp|tmp|userprofile|localappdata|appdata|programfiles|programdata)$/i.test(k)));
  const ret=spawnSync(join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),
    ['-NoProfile','-NonInteractive','-Command',code],{env:{...env,TEST_DIR:root,TEST_REPO:projectRoot},windowsHide:true,encoding:'utf8',timeout:30000});
  assert.equal(ret.status,0,ret.stderr);
  const check=JSON.parse(ret.stdout);
  assert.deepEqual(check.profile,config.profile);
  assert.equal(check.user,login.userOpenid);
  assert.equal(check.key,config.memoryKey);
  assert.equal(p.get(b.id).greeting,'WPF');
  assert.throws(()=>protection.open(Buffer.from('invalid')),{code:'locked'});
});
else test('non-Windows requires an external, account-only master key and detects tampering',t=>{
  const {dir,root}=sandbox(t),key=join(dir,'key');
  const open=(file=key)=>createProtection({root,env:{DRAGONBOT_MASTER_KEY_FILE:file}});
  assert.throws(()=>open(),{code:'locked'});
  writeFileSync(key,randomBytes(32),{mode:0o600});
  const p=open(),payload=Buffer.from('合成数据');
  const sealed=p.seal(payload);
  assert.deepEqual(open().open(sealed),payload);
  sealed[sealed.length-1]^=1;
  assert.throws(()=>p.open(sealed),{code:'locked'});
  chmodSync(key,0o644);
  assert.throws(()=>open(),{code:'locked'});
  mkdirSync(root);
  const internal=join(root,'unsafe');
  writeFileSync(internal,randomBytes(32),{mode:0o600});
  assert.throws(()=>open(internal),{code:'locked'});
});
