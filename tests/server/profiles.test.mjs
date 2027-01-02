import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {chmodSync,existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,symlinkSync,unlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {adoptProfiles,identityFile,openProfiles} from '../../apps/server/profiles.mjs';
import {createProtection} from '../../platform/runtime/protection.mjs';
import {profileDir,parseCompanion} from '../../providers/profile.mjs';
import {projectRoot} from '../../platform/paths.mjs';
import {companionScope,openVault} from '../../platform/storage/vault.mjs';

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

test('recycling preserves the vault, private settings and binding across restart and re-adoption',t=>{
  const {open,root,book,put,read,protection}=fixture(t,{owner:'separate'});
  const p=open(),[,whale]=p.list(),{id}=whale;
  p.save(id,{personality:'私有设定',enabled:false},whale.revision);
  p.setKey(id,'deepseek','my-private-key');
  const before=p.bind(id,{...login,paused:true}),config=p.worker(id);
  const folder=profileDir(root,id),key=Buffer.from(config.memoryKey,'base64');
  const vault=openVault(folder,key,login.appId,login.userOpenid);
  vault.save({version:2,notes:['虚构记忆']});
  assert.throws(()=>p.recycle('astra',p.get('astra').revision),{code:'primary'});
  assert.throws(()=>p.recycle(id,whale.revision),{code:'conflict'});
  assert.throws(()=>open(false).recycle(id,before.revision),{code:'locked'});
  p.recycle(id,before.revision);
  assert.deepEqual(read(book).profiles.map(p=>p.id),['astra']);
  const bin=open().trash(),[entry]=bin;
  assert.equal(entry.id,id);
  assert.equal(entry.qqBound,true);
  assert.doesNotMatch(JSON.stringify(bin),/my-private|bot_123|test-owner|private-test|私有设定|虚构记忆/);
  assert.throws(()=>p.worker(id),{code:'missing'});
  assert.throws(()=>p.credentialsFor(id,'deepseek'),{code:'missing'});
  assert.throws(()=>open(false).restore(id,entry.revision),{code:'locked'});
  assert.throws(()=>open(false).purge(id,entry.revision,entry.name),{code:'locked'});
  // An older release may save only version and profiles.
  put(book,{version:1,profiles:read(book).profiles});
  adoptProfiles({root,protection,kind:'standard'},'separate');
  assert.ok(read(join(root,identityFile)).homes.includes(id));
  const after=open();
  after.bind('astra',login);
  assert.throws(()=>after.restore(id,entry.revision),{code:'duplicateBot'});
  assert.deepEqual(open().trash(),bin);
  after.removeBinding('astra');
  after.restore(id,entry.revision);
  assert.notEqual(after.get(id).revision,before.revision);
  assert.deepEqual(after.worker(id),config);
  assert.deepEqual(open().trash(),[]);
  assert.deepEqual(vault.load().notes,['虚构记忆']);
  assert.equal(open().get(id).enabled,false);
});

test('permanent deletion retires only its own identity, pet, secrets and encrypted vault files',t=>{
  const {open,root,put,read}=fixture(t,{owner:'separate'});
  const p=open(),[a,{id,name}]=p.list(),other=p.add({name:'小蓝'});
  const main=p.worker(a.id),second=p.worker(other.id),removed=p.worker(id);
  p.bind(id,login);
  const home=profileDir(root,id),pets=join(root,'desktop-pets.dpapi');
  const references=join(home,'references');
  mkdirSync(references);
  writeFileSync(join(references,'voices.json'),'shared');
  writeFileSync(join(home,'personal.txt'),'mine');
  put(join(home,'voice-usage.dpapi'),{ttsZh:'whale'});
  put(pets,{version:1,pets:[{id,word:'唤醒词'},{id:other.id,word:'其他伙伴'}],future:3});
  for(const file of ['memory','outbound','phone-tunnel'])writeFileSync(join(home,file+'-'+'1'.repeat(64)+'.enc'),'test');
  companionScope(home,Buffer.from(removed.memoryKey,'base64'),id);
  p.recycle(id,p.get(id).revision);
  const [entry]=p.trash();
  assert.throws(()=>p.purge(id,entry.revision,'其他名字'),{code:'invalid'});
  assert.throws(()=>p.purge(id,'expired',name),{code:'conflict'});
  assert.throws(()=>p.purge('astra',entry.revision,name),{code:'primary'});
  p.purge(id,entry.revision,name);
  assert.deepEqual(readdirSync(home).sort(),['personal.txt','references']);
  assert.equal(readFileSync(join(references,'voices.json'),'utf8'),'shared');
  assert.deepEqual(read(pets),{version:1,pets:[{id:other.id,word:'其他伙伴'}],future:3});
  assert.deepEqual(read(join(root,identityFile)).ids,[a.id,other.id]);
  const q=open();
  assert.deepEqual(q.worker(a.id),main);assert.deepEqual(q.worker(other.id),second);
  assert.deepEqual(q.trash(),[]);
  assert.throws(()=>q.restore(id,entry.revision),{code:'missing'});
  const unused=q.add({name,enabled:false});
  q.recycle(unused.id,unused.revision);
  q.purge(unused.id,q.trash()[0].revision,name);
  assert.ok(!existsSync(profileDir(root,unused.id)));
  assert.deepEqual(open().list().map(p=>p.id),[a.id,other.id]);
});

test('interrupted roster writes keep the active record and a partial purge can only be retried',t=>{
  const {open,root,protection,put,read}=fixture(t,{owner:'separate'});
  const p=open(),[,row]=p.list(),{id,name}=row;
  p.worker(id);
  const seal=protection.seal;
  let reject='profiles';
  protection.seal=function(bytes){
    if(reject&&Object.hasOwn(JSON.parse(bytes),reject))throw Error('simulated failed write');
    return seal.call(this,bytes);
  };
  assert.throws(()=>p.recycle(id,row.revision),{code:'locked'});
  assert.deepEqual(open().trash(),[]);
  assert.equal(open().get(id).name,name);
  reject='';
  p.recycle(id,row.revision);
  const [entry]=open().trash();
  reject='profiles';
  assert.throws(()=>open().restore(id,entry.revision),{code:'locked'});
  assert.deepEqual(open().trash(),[entry]);
  reject='';
  const pets=join(root,'desktop-pets.dpapi');
  put(pets,{version:1,pets:[{id}]});
  reject='pets';
  assert.throws(()=>open().purge(id,entry.revision,name),{code:'storage'});
  const next=open();
  assert.ok(next.trash()[0].purging);
  assert.throws(()=>next.restore(id,entry.revision),{code:'locked'});
  reject='';
  next.purge(id,entry.revision,name);
  assert.deepEqual(read(pets).pets,[]);
  assert.deepEqual(open().trash(),[]);
  assert.ok(!existsSync(profileDir(root,id)));
});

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
  const raw=p.worker(whale.id).profile,profile=parseCompanion(raw);
  assert.match(profile.id,/^[a-f0-9]{32}$/);
  assert.equal(profile.promptPreset,'whale');
  assert.equal(profile.avatar,'whale');
  assert.equal(profile.localAsr,true);
  assert.deepEqual([profile.chatSource,profile.callSource,profile.auxSource],Array(3).fill('deepseek'));
  assert.deepEqual([profile.model,profile.voiceModel,profile.auxModel],Array(3).fill('deepseek-flash'));
  for(const key of ['openaiKey','customKey','deepseekKey','login','greeting','preset','promptVersion'])
    assert(!Object.hasOwn(raw,key));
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

test('greetings stay local to each profile and clearing one preserves its preset after a rename',t=>{
  const {open}=fixture(t),p=open(),[a,b]=p.list();
  assert.equal(a.greeting,'');assert.equal(b.greeting,'');
  p.save(a.id,{greeting:'今天想去哪儿？'},a.revision);
  p.save(b.id,{greeting:'晚饭给你留了一份。',name:'小蓝',avatar:'off'},b.revision);
  const next=open();
  assert.deepEqual(next.list().map(row=>row.greeting),['今天想去哪儿？','晚饭给你留了一份。']);
  for(const {id,greeting} of next.list())assert(!JSON.stringify(next.worker(id)).includes(greeting));
  const cleared=next.save(b.id,{greeting:''},next.get(b.id).revision);
  assert.equal(cleared.preset,'whale');
  assert.deepEqual(open().list().map(row=>row.greeting),['今天想去哪儿？','']);
});

test('legacy whale prompts upgrade field by field without touching custom copies or rewriting the book',t=>{
  const {root,book,put,open,dir,protection}=fixture(t);
  const sheet=name=>readFileSync(join(projectRoot,'presets','whale',name==='大肥鱼'?'personality.md':'voice.md'),'utf8').trim();
  const chat=sheet('大肥鱼'),voice=sheet('大肥鱼语音');
  const oldChat=chat.replace('台词要自然到能直接发出去或念出来。别把括号动作、内心旁白或表情指令写进台词里。',
    '只说能直接发出去或念出来的话，省去括号动作、内心旁白和表情指令。').replace(/\r?\n/g,'\r\n');
  const oldVoice=voice.replace('笑意、犹豫和心虚都藏在语气和停顿里，台词里不用描述自己的表情和动作。',
    '只念对白，动作和表情交给形象去做。');
  assert.notEqual(oldChat.replaceAll('\r\n','\n'),chat.replaceAll('\r\n','\n'));
  assert.notEqual(oldVoice,voice);
  const legacy={name:'大肥鱼',protocol:'openai',avatar:'whale',personality:oldChat,voiceStyle:oldVoice};
  const shipped={...legacy,preset:'whale',name:'小蓝',avatar:'off',personality:chat,voiceStyle:voice};
  const rows=[legacy,shipped,{...legacy,personality:oldChat+' 叫我船长。'},
    {...shipped,voiceStyle:voice+' 放慢一点。'},{...legacy,name:'另一位伙伴'},{...shipped,promptVersion:1}];
  mkdirSync(root);
  put(book,{version:1,profiles:[{id:'astra',name:'Astra',protocol:'openai'},
    ...rows.map((row,i)=>({...row,id:String(i+1).repeat(32)}))]});
  const before=readFileSync(book),view=open(false);
  const [astra,...normalized]=view.list();
  assert.equal(astra.greeting,'');
  assert.deepEqual(normalized.map(row=>[row.preset,row.personality,row.voiceStyle,row.greeting]),[
    ['whale','','',''],['whale','','',''],['whale',rows[2].personality,'',''],
    ['whale','',rows[3].voiceStyle,''],['',oldChat,oldVoice,''],['whale',chat,voice,'']
  ]);
  // An unusable local replacement must preserve the embedded voice text.
  const localRoot=join(dir,'local');
  mkdirSync(join(localRoot,'prompts'),{recursive:true});
  writeFileSync(join(localRoot,'prompts','大肥鱼语音.md'),'');
  const partial=openProfiles({root,localRoot,protection,env:{}}).get(normalized[1].id);
  assert.equal(partial.personality,'');assert.equal(partial.voiceStyle,voice);
  assert.deepEqual(readFileSync(book),before);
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

if(process.platform==='win32')test('CurrentUser DPAPI round trip with the 2.x book, login and raw key formats',t=>{
  const {root,book}=sandbox(t);
  const protection=createProtection({root});
  const p=openProfiles({root,env:{},create:true,protection});
  const [,b]=p.list();
  p.bind(b.id,login);
  const config=p.worker(b.id);
  assert.ok(!readFileSync(book).includes(Buffer.from('大肥鱼')));
  // Exercise the external file format directly. The optional legacy-reader
  // suite checks actual 2.x readers against a separately verified export.
  const code=[
    "$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Security",
    "$utf8=[Text.UTF8Encoding]::new($false);[Console]::OutputEncoding=$utf8",
    "$scope=[Security.Cryptography.DataProtectionScope]::CurrentUser",
    "function Read-Bytes($file){return ,([Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($file),$null,$scope))}",
    "$file=Join-Path $env:TEST_DIR 'companions.dpapi'",
    "$book=$utf8.GetString((Read-Bytes $file))|ConvertFrom-Json",
    "if($book.version -ne 1 -or $book.profiles.Count -ne 2){throw 'bad book'}",
    "$b=$book.profiles[1];$dir=Join-Path (Join-Path $env:TEST_DIR 'companions') $b.id",
    "$login=$utf8.GetString((Read-Bytes (Join-Path $dir 'qq.dpapi')))|ConvertFrom-Json",
    "$key=Read-Bytes (Join-Path $dir 'memory-key.dpapi')",
    "$result=@{id=$b.id;name=$b.name;user=$login.userOpenid;key=[Convert]::ToBase64String($key)}",
    "$b.greeting='legacy';$bytes=$utf8.GetBytes(($book|ConvertTo-Json -Depth 8 -Compress))",
    "[IO.File]::WriteAllBytes($file,[Security.Cryptography.ProtectedData]::Protect($bytes,$null,$scope))",
    "$result | ConvertTo-Json -Compress -Depth 6"
  ].join('\n');
  // Keep the independent 5.1 reader even when DragonBot uses PowerShell 7.
  // Use only the system modules, just like the real 2.x reader. Cold starts
  // on a busy Windows runner can outlast the old 30 s test watchdog.
  const win=process.env.SystemRoot,system=join(win,'System32'),shell=join(system,'WindowsPowerShell','v1.0');
  const env={SystemRoot:win,windir:win,PATH:system+';'+shell,PSModulePath:join(shell,'Modules'),TEST_DIR:root,
    TEMP:root,TMP:root,APPDATA:root,LOCALAPPDATA:root,USERPROFILE:root};
  const start=performance.now();
  const ret=spawnSync(join(shell,'powershell.exe'),['-NoLogo','-NoProfile','-NonInteractive','-Command',code],
    {env,cwd:root,windowsHide:true,encoding:'utf8',timeout:60000});
  t.diagnostic('Windows PowerShell 5.1 compatibility reader: '+Math.round(performance.now()-start)+' ms');
  assert.ifError(ret.error);
  assert.equal(ret.status,0,ret.stderr||ret.signal);
  const check=JSON.parse(ret.stdout);
  assert.equal(check.id,config.profile.id);
  assert.equal(check.name,config.profile.name);
  assert.equal(check.user,login.userOpenid);
  assert.equal(check.key,config.memoryKey);
  assert.equal(p.get(b.id).greeting,'legacy');
  assert.deepEqual(p.worker(b.id),config);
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
