import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {existsSync,linkSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,
  rmSync,unlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename,dirname,join} from 'node:path';
import {test} from 'node:test';
import {stage,exported} from './fixture-legacy.mjs';
import {openPhoneSettings} from '../../apps/call/phone-tunnel.mjs';
import {callTicket} from '../../core/memory/call-review.mjs';
import {companionScope,openVault} from '../../platform/storage/vault.mjs';
import {createProtection} from '../../platform/runtime/protection.mjs';
import {createLegacyReader} from '../../apps/server/legacy-reader.mjs';
import {fileDigest,inventory} from '../../apps/server/migration-snapshot.mjs';
import {rehearse} from '../../apps/server/migration.mjs';

const json=x=>Buffer.from(JSON.stringify(x));
const id='4'.repeat(32);
function fixture(t,kind='standard'){
  const parent=realpathSync.native(tmpdir()),base=mkdtempSync(join(parent,'dragonbot-test-legacy-'));
  t.after(()=>{
    assert.equal(dirname(base),parent);
    assert.ok(basename(base).startsWith('dragonbot-test-legacy-'));
    assert.equal(realpathSync.native(base),base);
    rmSync(base,{recursive:true,maxRetries:4,retryDelay:60});
  });
  const app=join(base,'app'),localRoot=join(app,'local');
  const root=join(base,kind==='portable'?'用户数据':'AstraQQ');
  mkdirSync(join(localRoot,'prompts'),{recursive:true});
  mkdirSync(root);
  return {app,kind,root,localRoot,backupDir:join(base,'backup')};
}

test('a matching package version alone never authorizes a legacy reader or a launcher',t=>{
  const ctx=fixture(t);
  const marker=join(ctx.app,'unexpected');
  writeFileSync(join(ctx.app,'package.json'),json({version:'2.3.0',name:'astra-qq'}));
  writeFileSync(join(ctx.app,'启动 DragonBot.cmd'),'@echo no > "'+marker+'"');
  mkdirSync(join(ctx.app,'desktop'));
  writeFileSync(join(ctx.app,'desktop','panel.ps1'),"[IO.File]::WriteAllText('"+marker+"','no')");
  assert.throws(()=>createLegacyReader(ctx),{code:'migration-legacy',message:'migration-legacy'});
  assert.equal(existsSync(marker),false);
});

test('the Windows 2.x reader cannot be selected for an independent 3.x data root',t=>{
  assert.throws(()=>createLegacyReader(fixture(t,'separate')),{code:'migration-legacy'});
});

const other=process.env.DRAGONBOT_TEST_LEGACY_PEER;
function records(ctx){
  const {root,localRoot}=ctx,folder=join(root,'companions',id);
  const protection=ctx.protection=createProtection({root,env:{}});
  mkdirSync(folder,{recursive:true});
  const keys=[randomBytes(32),randomBytes(32)];
  const book={version:1,profiles:[
    {id:'astra',name:'Astra',protocol:'openai',enabled:true,personality:'虚构身份',
      future:{field:'不可覆盖'},openaiKey:'placeholder-not-a-real-key'},
    {id,name:'大肥鱼',protocol:'openai',preset:'whale',avatar:'whale',localAsr:true,
      chatSource:'deepseek',callSource:'deepseek',auxSource:'deepseek',enabled:false}
  ]};
  const rows=[
    [join(root,'companions.dpapi'),json(book)],
    [join(root,'qq.dpapi'),json({appId:'demo',userOpenid:'owner',appSecret:'not-a-password',paused:true})],
    [join(root,'memory-key.dpapi'),keys[0]],
    [join(folder,'memory-key.dpapi'),keys[1]]
  ];
  const blobs=protection.sealMany(rows.map(([,data])=>data));
  rows.forEach(([file],i)=>writeFileSync(file,blobs[i]));
  writeFileSync(join(localRoot,'prompts','大肥鱼.md'),'只读的示例，不执行任何动作。');
  const turns=[{source:'call',user:'看看这朵花',assistant:'好漂亮。'}];
  const at=Date.now();
  const data={version:2,notes:[{id:7,text:'虚构偏好'}],turns,pendingCalls:[callTicket(2,turns,at,true)],
    followUps:[{id:1,at:at+60000,topic:'花开了没'}],digest:{text:'问候',turns:2,passes:1},
    callSummary:{text:'看花',at,turns:1},future:{nested:true}};
  const active=dir=>openVault(dir,keys[0],'demo','owner');
  const previous=dir=>openVault(dir,keys[0],'earlier','different-owner');
  active(root).save(data);
  previous(root).save({version:2,notes:[{id:1,text:'旧账号保留'}]});
  openVault(folder,keys[1],'local:'+id,id).save({version:2,notes:[{id:9,text:'未启用的伙伴'}]});
  return {active,previous,data};
}
function contents(copy){
  return inventory(copy).map(row=>[row.path,row.dir?null:fileDigest(row.file)]);
}
if(exported){
  test('pre-roster local memory stays local on first QQ pairing and no original link is updated',async t=>{
    const ctx=stage(fixture(t)),key=randomBytes(32),{root}=ctx;
    const protection=ctx.protection=createProtection({root,env:{}});
    const [memory,account]=protection.sealMany([key,json({
      appId:'simulated',userOpenid:'first-owner',appSecret:'fixture-only'
    })]);
    writeFileSync(join(root,'memory-key.dpapi'),memory);
    writeFileSync(join(root,'qq.dpapi'),account);
    const {app,owner}=companionScope(root,key,'astra');
    openVault(root,key,app,owner).save({version:2,notes:[{id:1,text:'本地花园'}]});
    assert.equal(openPhoneSettings(root,key,app).save({action:'save',mode:'fixed',
      external:true,hostname:'example.org',port:5201,token:''}),'ok');
    const before=contents(ctx),legacy=createLegacyReader(ctx);
    await rehearse({...ctx,async verify(copy){
      const original=contents(copy),report=await legacy(copy);
      assert.equal(report.companions,1);
      assert.equal(report.memories,1);
      assert.deepEqual(contents(copy),original);
      return report;
    }});
    assert.deepEqual(contents(ctx),before);
    assert.equal(existsSync(join(root,'companions.dpapi')),false);
  });
  for(const kind of ['standard','portable']){
    test(kind+' 2.x actually reads a 3.x encrypted copy including pending tickets, disabled and old accounts',async t=>{
      const ctx=stage(fixture(t,kind)),{active,data}=records(ctx);
      const legacy=createLegacyReader(ctx),original=contents(ctx);
      await assert.rejects(legacy(ctx),{code:'migration-legacy-read'});
      const result=await rehearse({...ctx,async verify(copy){
        active(copy.root).save({...data}); // write fresh GCM bytes with the 3.x writer
        const before=contents(copy),report=await legacy(copy);
        assert.match(report.commit,/^(?:214e5a4|2a783ae|faf8816)[0-9a-f]{33}$/);
        assert.deepEqual(report,{ok:true,version:'2.3.0',commit:report.commit,companions:2,
          memories:3,turns:1,pendingCalls:1});
        assert.deepEqual(contents(copy),before);
        assert.equal(existsSync(join(copy.root,'companions',id,'companion-link.enc')),false);
        return report;
      }});
      assert.equal(result.pendingCalls,1);
      assert.equal(result.memories,3);
      assert.deepEqual(contents(ctx),original);
    });
  }
  test('reject silent 2.x data loss and unrecoverable tickets without leaking text',async t=>{
    const ctx=stage(fixture(t)),{active,data,previous}=records(ctx),legacy=createLegacyReader(ctx);
    const before=contents(ctx);
    await rehearse({...ctx,async verify(copy){
      const vault=active(copy.root);
      vault.save({...data,pendingCalls:[{...data.pendingCalls[0],signature:'changed'}]});
      await assert.rejects(legacy(copy),{code:'migration-pending-invalid',message:'migration-pending-invalid'});
      vault.save(data);
      const old=previous(copy.root);
      const original=old.load();
      old.save({...original,turns:[{user:'不可丢失',assistant:''}]});
      await assert.rejects(legacy(copy),{code:'migration-legacy-read',message:'migration-legacy-read'});
      old.save(original);
      return {ok:true};
    }});
    assert.deepEqual(contents(ctx),before);
  });
  test('pin every file, reject cross-build mixes, links and modifications after preflight',async t=>{
    const ctx=stage(fixture(t)),legacy=createLegacyReader(ctx);
    const helper=join(ctx.app,'src','memory','vault.mjs'),original=readFileSync(helper);
    const link=join(ctx.app,'other.mjs');linkSync(helper,link);
    assert.throws(()=>createLegacyReader(ctx),{code:'migration-legacy'});
    unlinkSync(link);
    writeFileSync(helper,Buffer.concat([original,Buffer.from('\nthrow Error("never run")')]));
    await assert.rejects(legacy(ctx),{code:'migration-legacy'});
    writeFileSync(helper,original);
    assert.ok(createLegacyReader(ctx));
    if(other){
      // Even if both builds identify as 2.3.0 with identical package
      // metadata, mixing only one changed module must fail in either direction.
      for(const name of ['src/chat/dialogue.mjs','src/memory/memory.mjs']){
        const target=join(ctx.app,name),saved=readFileSync(target),peer=readFileSync(join(other,name));
        if(saved.toString().replaceAll('\r\n','\n')===peer.toString().replaceAll('\r\n','\n'))continue;
        writeFileSync(target,peer);
        assert.throws(()=>createLegacyReader(ctx),{code:'migration-legacy'});
        writeFileSync(target,saved);
        assert.ok(createLegacyReader(ctx));
      }
    }
  });
}
