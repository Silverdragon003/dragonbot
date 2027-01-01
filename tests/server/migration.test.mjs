import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createCipheriv,createDecipheriv,randomBytes} from 'node:crypto';
import {existsSync,linkSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,
  rmSync,symlinkSync,truncateSync,unlinkSync,writeFileSync} from 'node:fs';
import {basename,dirname,join} from 'node:path';
import {tmpdir} from 'node:os';
import {openVault,companionScope} from '../../platform/storage/vault.mjs';
import {createProtection} from '../../platform/runtime/protection.mjs';
import {openSwitchJournal,rehearse} from '../../apps/server/migration.mjs';
import {checkSnapshot,inventory,isolatedCopy} from '../../apps/server/migration-snapshot.mjs';
import {openProfiles} from '../../apps/server/profiles.mjs';
import {createSupervisor} from '../../apps/server/supervisor.mjs';

const json=value=>Buffer.from(JSON.stringify(value));
const fish='6'.repeat(32);
const permission={authorized:true,locked:true,idle:true,previousStopped:true};
const message='演练私聊 only-in-the-vault';
function mockProtection(){
  const key=randomBytes(32);
  return {
    seal(bytes){
      const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,iv);
      const body=Buffer.concat([cipher.update(bytes),cipher.final()]);
      return Buffer.concat([iv,cipher.getAuthTag(),body]);
    },
    open(bytes){
      const cipher=createDecipheriv('aes-256-gcm',key,bytes.subarray(0,12));
      cipher.setAuthTag(bytes.subarray(12,28));
      return Buffer.concat([cipher.update(bytes.subarray(28)),cipher.final()]);
    }
  };
}
function fixture(t,kind='separate',native=false){
  const parent=realpathSync.native(tmpdir()),base=mkdtempSync(join(parent,'dragonbot-switch-test-'));
  t.after(()=>{
    assert.equal(dirname(base),parent);assert.ok(basename(base).startsWith('dragonbot-switch-test-'));
    assert.equal(realpathSync.native(base),base);
    rmSync(base,{recursive:true,maxRetries:4,retryDelay:50});
  });
  const root=join(base,kind==='portable'?'用户数据':'AstraQQ'),localRoot=join(base,'app','local');
  const backupDir=join(base,'.dragonbot-backups','fixture'),home=join(root,'companions',fish);
  mkdirSync(home,{recursive:true});mkdirSync(join(localRoot,'prompts'),{recursive:true});
  const master=join(base,'master');
  writeFileSync(master,randomBytes(32),{mode:0o600});
  const protection=native?createProtection({root,env:{DRAGONBOT_MASTER_KEY_FILE:master}}):mockProtection();
  const opts={root,kind,localRoot,backupDir,protection};
  const keys=[randomBytes(32),randomBytes(32)];
  const book={version:1,future:{preserve:[0,1]},profiles:[
    {id:'astra',name:'Astra',protocol:'openai',unknown:{color:'silver'}},
    {id:fish,name:'大肥鱼',protocol:'openai',enabled:false,unknown:true}
  ]};
  const records=[
    [join(root,'companions.dpapi'),json(book)],
    [join(root,'memory-key.dpapi'),keys[0]],
    [join(home,'memory-key.dpapi'),keys[1]],
    [join(root,'qq.dpapi'),json({appId:'1000',userOpenid:'first',appSecret:'private-secret',paused:true})],
    [join(home,'qq.dpapi'),json({appId:'1001',userOpenid:'second',appSecret:'other-secret'})],
    [join(root,'desktop-pets.dpapi'),json({version:1,pets:[{id:fish,captionAutoHide:false}]})]
  ];
  const blobs=records.map(([,bytes])=>bytes);
  const stored=protection.sealMany?protection.sealMany(blobs):blobs.map(protection.seal);
  records.forEach(([path],i)=>writeFileSync(path,stored[i]));
  const main=dir=>openVault(dir,keys[0],'1000','first');
  main(root).save({version:2,notes:[{id:1,text:message,created:1234,importId:'demo'}],
    turns:[{user:'冰淇淋',assistant:'两个球！'}],future:{nested:[1,2]},
    pendingCalls:[{id:'not-an-instruction',text:message}],followUps:[]});
  openVault(home,keys[1],'1001','second').save({version:2,notes:[{id:1,text:'不要串号'}]});
  writeFileSync(join(root,'.dragonbot-v3.lock'),'fake-lock');
  writeFileSync(join(root,'.dragonbot-control'),'fake-control');
  writeFileSync(join(root,'custom.wav'),randomBytes(550000));
  writeFileSync(join(root,'extra.json'),message);
  writeFileSync(join(localRoot,'prompts','persona.md'),message);
  writeFileSync(join(localRoot,'outside.md'),'not a prompt');
  return {base,home,opts,main,book,keys};
}
const noOp=()=>true;
const code=code=>({code});

for(const kind of ['standard','portable']){
  test(kind+' uses the platform protection on an isolated 2.x → 3.0 → 2.x rehearsal',async t=>{
    const {opts,main}=fixture(t,kind,true),{root,protection}=opts;
    const originals=readdirSync(root,{recursive:true});
    const originalBook=readFileSync(join(root,'companions.dpapi'));
    const originalMemory=main(root).load();
    let copy;
    const report=await rehearse({...opts,async verify({root:dir,localRoot}){
      copy=dir;
      assert.notEqual(root,dir);assert.notEqual(localRoot,opts.localRoot);
      assert.equal(readFileSync(join(localRoot,'prompts','persona.md'),'utf8'),message);
      assert.equal(readFileSync(join(dir,'extra.json'),'utf8'),message);
      assert.equal(existsSync(join(localRoot,'outside.md')),false);
      assert.equal(existsSync(join(dir,'.dragonbot-control')),false);
      assert.equal(existsSync(join(dir,'.dragonbot-v3.lock')),false);
      assert.deepEqual(readFileSync(join(dir,'custom.wav')),readFileSync(join(root,'custom.wav')));
      const list=openProfiles({root:dir,localRoot,env:{},protection,portable:kind==='portable'}).list();
      assert.deepEqual(list.map(r=>[r.id,r.qqBound,r.qqPaused]),[['astra',true,true],[fish,true,false]]);
      const vault=main(dir);
      assert.deepEqual(vault.load(),originalMemory);
      vault.save({...vault.load(),audioStreaming:true});
      assert.deepEqual(vault.load().pendingCalls,originalMemory.pendingCalls);
      return {ignored:message};
    }});
    assert.equal(existsSync(copy),false);
    assert.equal(report.verified,true);
    assert.equal(report.kind,kind);assert.equal(report.memories,2);assert.equal(report.companions,2);
    assert.equal(report.pendingCalls,1);assert.ok(report.bytes>550000);assert.ok(report.files>=11);
    assert.deepEqual(readdirSync(root,{recursive:true}),originals);
    assert.deepEqual(readFileSync(join(root,'companions.dpapi')),originalBook);
    assert.deepEqual(main(root).load(),originalMemory);
    assert.ok(!JSON.stringify(report).includes(message));
    const names=readdirSync(report.snapshot);
    assert.ok(names.includes('index.enc'));assert.ok(names.includes('wrapped-key.bin'));
    for(const name of names){
      assert.match(name,/^(?:index\.enc|wrapped-key\.bin|\d+\.bin)$/);
      const bytes=readFileSync(join(report.snapshot,name));
      for(const token of [message,'private-secret','persona.md','custom.wav',root])assert.ok(!bytes.includes(token));
    }
  });
}

test('switch journal reads without writing, requires authority, and recovers only by explicit takeover',async t=>{
  const {opts,main}=fixture(t),{backupDir,root}=opts;
  const journal=openSwitchJournal(opts);
  assert.equal(journal.read(),null);
  for(const key of Object.keys(permission))
    assert.throws(()=>journal.begin({...permission,to:'3.0',[key]:false}),
      code(key==='authorized'?'migration-authorization':'migration-busy'));
  assert.equal(existsSync(backupDir),false);
  const {id}=journal.begin({...permission,to:'3.0'});
  assert.throws(()=>openSwitchJournal({...opts,localRoot:join(opts.localRoot,'wrong')}).read(),code('migration-path'));
  assert.throws(()=>openSwitchJournal({...opts,localRoot:undefined}).read(),code('migration-path'));
  const {snapshot}=await rehearse({...opts,verify:noOp});
  assert.throws(()=>journal.advance(id,'activating'),code('migration-phase'));
  assert.equal(journal.advance(id,'verified',{snapshot}).pendingCalls,1);
  const afterCrash=openSwitchJournal(opts);
  assert.equal(afterCrash.read().phase,'verified');
  assert.throws(()=>afterCrash.begin({...permission,to:'3.0'}),code('migration-interrupted'));
  assert.throws(()=>afterCrash.advance(id,'activating'),code('migration-interrupted'));
  assert.throws(()=>afterCrash.resume(id,{}),code('migration-authorization'));
  afterCrash.resume(id,permission);
  assert.throws(()=>journal.cancel(id),code('migration-interrupted'));
  assert.equal(afterCrash.advance(id,'activating').phase,'activating');
  const recovery=openSwitchJournal(opts);
  assert.equal(recovery.read().phase,'activating');
  recovery.resume(id,permission);
  assert.throws(()=>recovery.cancel(id),code('migration-activated'));
  assert.equal(recovery.advance(id,'complete').to,'3.0');
  assert.throws(()=>recovery.begin({...permission,to:'3.0'}),code('migration-direction'));
  // A rollback verifies the current vault, never resurrects the original.
  const vault=main(root),latest=vault.load();
  latest.notes.push({id:2,text:'3.0 added this'});vault.save(latest);
  const down=recovery.begin({...permission,to:'2.x'});
  assert.throws(()=>recovery.advance(down.id,'verified',{snapshot}),code('migration-changed'));
  const now=await rehearse({...opts,verify:({root})=>assert.deepEqual(main(root).load(),latest)});
  assert.notEqual(now.snapshot,snapshot);assert.equal(now.memories,3);
  recovery.advance(down.id,'verified',now);
  assert.throws(()=>recovery.advance(down.id,'activating'),code('migration-pending'));
  recovery.advance(down.id,'activating',{handoffPending:true});
  const rollback=openSwitchJournal(opts);
  assert.equal(rollback.read().handoffPending,true);
  rollback.resume(down.id,permission);
  latest.pendingCalls.push({id:'new task'});vault.save(latest);
  const checked=await rehearse({...opts,verify:noOp});
  assert.throws(()=>rollback.advance(down.id,'activating',checked),code('migration-pending'));
  rollback.advance(down.id,'activating',{...checked,handoffPending:true});
  const done=rollback.advance(down.id,'complete');
  assert.equal(done.handoffPending,true);assert.equal(done.snapshot,checked.snapshot);assert.equal(done.pendingCalls,2);
  assert.deepEqual(vault.load(),latest);
  assert.equal(readFileSync(join(backupDir,'switch.dpapi')).includes(snapshot),false);
});

test('verification aborts safely on lost fields, changed counts, failed workers or a concurrent source edit',async t=>{
  const {opts,main,book}=fixture(t);
  const original=main(opts.root).load();
  for(const [reason,change] of [
    ['migration-count',v=>{v.pendingCalls=[];}],
    ['migration-memory',v=>{v.notes[0].created=0;}],
    ['migration-memory',v=>{delete v.future.nested;}]
  ]){
    await assert.rejects(rehearse({...opts,verify({root}){
      const vault=main(root),v=vault.load();change(v);vault.save(v);
    }}),code(reason));
  }
  await assert.rejects(rehearse({...opts,verify({root}){
    delete book.future;
    writeFileSync(join(root,'companions.dpapi'),opts.protection.seal(json(book)));
  }}),code('migration-profile'));
  await assert.rejects(rehearse({...opts,verify({localRoot}){
    writeFileSync(join(localRoot,'prompts','persona.md'),'replaced');
  }}),code('migration-profile'));
  let scratch;
  await assert.rejects(rehearse({...opts,verify(copy){scratch=copy.root;throw Error(message);}}),
    error=>error.code==='migration-verifier'&&!error.message.includes(message));
  assert.equal(existsSync(scratch),false);
  assert.deepEqual(main(opts.root).load(),original);
  await assert.rejects(rehearse({...opts,verify(){
    writeFileSync(join(opts.root,'changed-by-legacy'),'new');
  }}),code('migration-changed'));
  assert.equal(readFileSync(join(opts.root,'changed-by-legacy'),'utf8'),'new');
  const unverified=join(opts.backupDir,readdirSync(opts.backupDir)[0]);
  const journal=openSwitchJournal(opts),{id}=journal.begin({...permission,to:'3.0'});
  assert.throws(()=>journal.advance(id,'verified',{snapshot:unverified}),code('migration-unverified'));
  assert.equal(journal.cancel(id).phase,'cancelled');
});

test('bad keys, damaged vaults and duplicate logins never launch the offline verifier or reset originals',async t=>{
  const {opts,home}=fixture(t);
  const {root,protection}=opts;
  let called=false;
  const verify=()=>{called=true;};
  for(const [dir,name,broken] of [
    [home,'memory-key.dpapi',Buffer.from('corrupt')],
    [home,'qq.dpapi',protection.seal(json({appId:'1000',appSecret:'secret',userOpenid:'third'}))],
    [root,readdirSync(root).find(s=>s.endsWith('.enc')),randomBytes(50)]
  ]){
    const file=join(dir,name),original=readFileSync(file);
    writeFileSync(file,broken);
    await assert.rejects(rehearse({...opts,verify}),code(name==='qq.dpapi'?'duplicateBot':'migration-integrity'));
    assert.equal(called,false);assert.deepEqual(readFileSync(file),broken);
    writeFileSync(file,original);
  }
  const missing=join(home,'memory-key.dpapi');
  unlinkSync(missing);
  await assert.rejects(rehearse({...opts,verify}),code('locked'));
  assert.equal(called,false);assert.equal(existsSync(missing),false);
});

test('in-flight source changes and snapshot corruption prevent activation; failed journal writes keep last committed state',async t=>{
  const {opts}=fixture(t);
  const journal=openSwitchJournal(opts),{id}=journal.begin({...permission,to:'3.0'});
  const {snapshot}=await rehearse({...opts,verify:noOp});
  const part=join(snapshot,readdirSync(snapshot).find(n=>/^\d+\.bin$/.test(n)));
  const original=readFileSync(part);
  writeFileSync(part,Buffer.from('tampered'));
  assert.throws(()=>journal.advance(id,'verified',{snapshot}),code('migration-snapshot'));
  writeFileSync(part,original);
  const seal=opts.protection.seal;
  opts.protection.seal=()=>{throw Error('simulated failure');};
  assert.throws(()=>journal.advance(id,'verified',{snapshot}),code('migration-integrity'));
  opts.protection.seal=seal;
  assert.equal(journal.read().phase,'locked');
  journal.advance(id,'verified',{snapshot});
  writeFileSync(join(opts.localRoot,'prompts','persona.md'),'edited after verification');
  assert.throws(()=>journal.advance(id,'activating'),code('migration-changed'));
  assert.equal(journal.read().phase,'verified');
  assert.equal(journal.cancel(id).phase,'cancelled');
});

test('plaintext fallbacks and foreign links are rejected before touching another directory',async t=>{
  const {opts,base}=fixture(t),other=join(base,'unrelated');
  const {root}=opts;
  const verify=noOp;
  await assert.rejects(rehearse({...opts,verify,backupDir:join(root,'inside')}),code('migration-path'));
  await assert.rejects(rehearse({...opts,verify,protection:{open:b=>b,seal:b=>b}}),code('locked'));
  mkdirSync(other);
  const outsider=join(other,'private');writeFileSync(outsider,'do not touch');
  const link=join(root,'alias');
  linkSync(outsider,link);
  await assert.rejects(rehearse({...opts,verify}),code('migration-file'));
  unlinkSync(link);
  symlinkSync(other,link,process.platform==='win32'?'junction':'dir');
  await assert.rejects(rehearse({...opts,verify}),code('migration-file'));
  assert.equal(readFileSync(outsider,'utf8'),'do not touch');
});

test('offline rehearsal also validates the private binding of a QQ-free companion',async t=>{
  const {opts,keys}=fixture(t);
  unlinkSync(join(opts.root,'qq.dpapi'));
  companionScope(opts.root,keys[0],'astra');
  await rehearse({...opts,verify({root}){
    assert.deepEqual(companionScope(root,keys[0],'astra'),{app:'local:astra',owner:'astra'});
  }});
  await assert.rejects(rehearse({...opts,verify({root}){
    companionScope(root,keys[0],'astra','2222','new-binding');
  }}),code('migration-profile'));
  await assert.rejects(rehearse({...opts,verify({root}){
    writeFileSync(join(root,'qq.dpapi'),opts.protection.seal(json({
      appId:'2222',appSecret:'secret',userOpenid:'new-binding'
    })));
  }}),code('migration-profile'));
});

test('real offline worker leaves pending calls, history, imported identities and other owners intact',async t=>{
  const {opts,main}=fixture(t);
  const original=main(opts.root).load();
  let workerResult;
  await rehearse({...opts,async verify({root,localRoot}){
    const env={LOCALAPPDATA:root,APPDATA:root,HOME:root,USERPROFILE:root,TEMP:root,TMP:root,
      SystemRoot:process.env.SystemRoot,windir:process.env.SystemRoot};
    const profiles=openProfiles({root,localRoot,env,create:true,protection:opts.protection});
    const supervisor=createSupervisor({profiles,root,localRoot,env,offline:true});
    try{workerResult=await supervisor.start('astra');}
    finally{await supervisor.close({force:true});}
  }});
  assert.equal(workerResult?.phase,'running');
  assert.equal(workerResult.offline,true);
  assert.deepEqual(main(opts.root).load(),original);
});

test('rehearsal preserves expired reminders exactly, ordinary startup still prunes them',async t=>{
  const {opts,main}=fixture(t);
  const now=Date.now(),hour=3600000;
  const expired={id:1,topic:'上周的演出',createdAt:now-66*hour,at:now-50*hour};
  const future={id:2,topic:'明天的演出',createdAt:now-hour,at:now+12*hour};
  const original={...main(opts.root).load(),followSeq:2,followUps:[expired,future]};
  main(opts.root).save(original);
  async function load({root,localRoot},trial){
    const env={LOCALAPPDATA:root,APPDATA:root,HOME:root,USERPROFILE:root,TEMP:root,TMP:root,
      SystemRoot:process.env.SystemRoot,windir:process.env.SystemRoot};
    const profiles=openProfiles({root,localRoot,env,create:true,protection:opts.protection});
    const worker=(id,options)=>({...profiles.worker(id,options),rehearsal:true});
    const supervisor=createSupervisor({profiles:trial?{...profiles,worker}:profiles,root,localRoot,env,offline:true});
    try{
      await supervisor.start('astra');
      const visible=await supervisor.command('astra',{type:'memory',action:'list',section:'followUps'});
      assert.deepEqual(visible.items.map(item=>item.text),[future.topic]);
    }finally{await supervisor.close({force:true});}
  }
  await rehearse({...opts,verify:copy=>load(copy,true)});
  assert.deepEqual(main(opts.root).load(),original);
  // Only this test-owned fixture is started normally after verification.
  await load(opts,false);
  assert.deepEqual(main(opts.root).load().followUps,[future]);
});

test('v1 snapshots include personal assets without exposing runtime paths or recordings to the verifier',async t=>{
  const {opts}=fixture(t),{localRoot}=opts;
  const baseline=await rehearse({...opts,verify:noOp});
  assert.equal(checkSnapshot(opts,baseline.snapshot).pendingCalls,1);
  const avatar='a'.repeat(64),ref='b'.repeat(64);
  const files=new Map([
    ['config.json',json({rvcHome:'private-runtime',referenceSha256:ref,referenceVoices:[{id:'sample',sha256:ref}]})],
    ['assets/astra-ns.jpg',Buffer.from('private-banner')],
    ['avatar/characters/characters.json',json({models:[{id:avatar,settings:{rule:message}}]})],
    ['avatar/characters/'+avatar+'.bin',randomBytes(710123)],
    ['avatar/silver-v1/decisions.enabled',Buffer.from('on')],
    ['avatar/whale-v1/decisions.enabled',Buffer.from('off')],
    ['tts/references/iro.wav',Buffer.from('private-audio')],
    ['tts/references/sample.wav',randomBytes(540100)],
    ['codex-route.txt',Buffer.from('remote')],
    ['codex-ssh.txt',Buffer.from('private-destination')],
    ['node-path.txt',Buffer.from('private-runtime')]
  ]);
  for(const [name,bytes] of files){
    const target=join(localRoot,name);
    mkdirSync(dirname(target),{recursive:true});
    writeFileSync(target,bytes);
  }
  for(const excluded of ['tts/references/outtake.wav','avatar/silver-v1/model.bin','avatar/characters/cache.js'])
    writeFileSync(join(localRoot,excluded),'unrelated');
  // Nothing about old data-only snapshots changes, but an uncovered change
  // since their creation must prevent using them as fresh verification.
  assert.throws(()=>checkSnapshot(opts,baseline.snapshot),code('migration-changed'));
  let checked=false;
  const report=await rehearse({...opts,verify(copy){
    checked=true;
    assert.deepEqual(readdirSync(copy.localRoot),['prompts']);
    assert.equal(readFileSync(join(copy.localRoot,'prompts','persona.md'),'utf8'),message);
  }});
  assert(checked);
  assert.equal(report.files-baseline.files,files.size);
  assert.equal(report.bytes-baseline.bytes,[...files.values()].reduce((n,b)=>n+b.length,0));
  for(const name of readdirSync(report.snapshot)){
    const data=readFileSync(join(report.snapshot,name));
    for(const text of [avatar,'sample.wav','private-runtime','private-audio','private-destination',message])
      assert(!data.includes(text));
  }
  for(const [name,bytes] of files){
    const target=join(localRoot,name),changed=Buffer.from(bytes);
    changed[0]^=1;
    writeFileSync(target,changed);
    assert.throws(()=>checkSnapshot(opts,report.snapshot),code('migration-changed'),name);
    writeFileSync(target,bytes);
  }
  const rows=inventory(opts);
  const part=rows.findIndex(r=>r.path.endsWith(avatar+'.bin'));
  assert(part>=0);
  const file=join(report.snapshot,part+'.bin'),bytes=readFileSync(file);
  bytes[500000]^=1;
  writeFileSync(file,bytes);
  await assert.rejects(isolatedCopy(opts,report.snapshot,noOp));
  assert.throws(()=>checkSnapshot(opts,report.snapshot),code('migration-snapshot'));
});

test('local overlay paths stay inside the application, reject aliases and bound private assets before copying',async t=>{
  const {opts,base}=fixture(t),{localRoot}=opts,foreign=join(base,'foreign');
  const config=join(localRoot,'config.json'),avatar=join(localRoot,'avatar');
  mkdirSync(join(foreign,'references'),{recursive:true});
  const original=join(foreign,'references','iro.wav');
  writeFileSync(original,'outside');
  writeFileSync(config,json({ttsHome:foreign,referenceSha256:'c'.repeat(64)}));
  assert(!inventory(opts).some(r=>r.path.endsWith('.wav')&&r.path.startsWith('local/')));
  symlinkSync(foreign,avatar,process.platform==='win32'?'junction':'dir');
  assert.throws(()=>inventory(opts),code('migration-file'));
  unlinkSync(avatar);
  const chars=join(avatar,'characters');
  mkdirSync(chars,{recursive:true});
  const alias=join(chars,'characters.json');
  linkSync(original,alias);
  assert.throws(()=>inventory(opts),code('migration-file'));
  unlinkSync(alias);
  writeFileSync(alias,'{}');
  truncateSync(alias,16*1024*1024+1);
  assert.throws(()=>inventory(opts),code('migration-size'));
  writeFileSync(alias,'{}');
  for(let i=0;i<65;i++)writeFileSync(join(chars,i.toString(16).padStart(64,'0')+'.bin'),'x');
  assert.throws(()=>inventory(opts),code('migration-size'));
  assert.equal(readFileSync(original,'utf8'),'outside');
});
