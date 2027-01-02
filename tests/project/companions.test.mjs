import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import * as modules from 'node:module';
import {randomBytes} from 'node:crypto';
import {openProfiles} from '../../apps/server/profiles.mjs';
import {childEnvironment} from '../../apps/server/worker.mjs';
import {profileDir} from '../../providers/profile.mjs';
import {workerVersion,validEvent} from '../../sdk/worker.mjs';
import {companionScope,openVault} from '../../platform/storage/vault.mjs';

function storage(t){
  const root=mkdtempSync(join(tmpdir(),'companion-scope-'));
  t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:4}));
  const key=randomBytes(32);
  const scope=(app,owner)=>companionScope(root,key,'astra',app,owner);
  const open=({app,owner})=>openVault(root,key,app,owner);
  return {root,key,scope,open};
}

test('only the first verified QQ pair can inherit offline calls and preferences',t=>{
  const {root,key,scope,open}=storage(t);
  const local=scope();
  const history={version:2,notes:[],turns:[{user:'新月',assistant:'我看到了。'}],callMinutes:28};
  open(local).save(history);
  assert.throws(()=>scope('robot'));
  assert.throws(()=>scope(undefined,'private'));
  const pair=scope('robot','private');
  assert.deepEqual(pair,local);
  assert.deepEqual(open(pair).load(),history);
  assert.equal(open(scope('other','private')).load(),null);
  assert.equal(open(scope('robot','stranger')).load(),null);
  assert.deepEqual(scope(),local);
  assert.deepEqual(scope('robot','private'),local);
  assert.doesNotMatch(readFileSync(join(root,'companion-link.enc')).toString(),/robot|private|新月/);
  assert.throws(()=>companionScope(root,key,'other'));
  assert.throws(()=>companionScope(root,randomBytes(32),'astra','robot','private'));
});
test('existing QQ vaults retain their original identity, even if a local profile was started separately',t=>{
  const {scope,open}=storage(t);
  const prior={app:'old',owner:'existing'};
  const record={version:2,notes:[{text:'旧账号的记忆'}]};
  open(prior).save(record);
  assert.deepEqual(scope('old','existing'),prior);
  const local=scope();
  open(local).save({version:2,notes:[],callMinutes:29});
  assert.deepEqual(open(scope('old','existing')).load(),record);
  assert.equal(open(scope('new','someone')).load(),null);
  assert.equal(open(scope()).load().callMinutes,29);
});

function workerRoot(t){
  const root=mkdtempSync(join(tmpdir(),'qq-workers-'));
  t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:4}));
  return root;
}
async function runWorker(root,config,observe,route='local'){
  const env=childEnvironment({root,localRoot:join(root,'local'),env:{SystemRoot:process.env.SystemRoot??'',
    TEMP:root,TMP:root,HOME:root,USERPROFILE:root,LOCALAPPDATA:root,APPDATA:root,ASTRA_CODEX_ROUTE:route}});
  const helper=fileURLToPath(new URL('../support/offline-bridge.mjs',import.meta.url));
  const child=spawn(process.execPath,[helper],{cwd:root,env,windowsHide:true,timeout:20000,stdio:['pipe','pipe','ignore']});
  const done=once(child,'close');
  const lines=createInterface({input:child.stdout});
  const send=item=>child.stdin.write(JSON.stringify({...item,v:workerVersion})+'\n');
  let result;
  try{
    send(config.scanOnly?config:{...config,plugins:{bilibili:false}});
    for await(const line of lines){
      const event=JSON.parse(line);
      assert.ok(validEvent(event),event.type);
      if(observe(event,send)){result=event;break;}
    }
  }finally{child.stdin.end();await done;}
  assert.equal(child.exitCode,0);
  assert.ok(result,'worker quit before its expected event');
  return result;
}

test('a disposable QR worker offers only app IDs until a specific account is selected',
  {skip:!modules.registerHooks},async t=>{
    const root=workerRoot(t);
    const selected=await runWorker(root,{scanOnly:true},(event,send)=>{
      if(event.type==='binding')return true;
      assert.deepEqual(event,{v:workerVersion,type:'chooseBot',apps:['first','second']});
      send({type:'selectBot',appId:'second'});
    });
    assert.deepEqual(selected.login,{appId:'second',appSecret:'mock',userOpenid:'owner'});
  });

test('three concurrent QQ workers isolate replies and a rejected rebind cannot expose the previous account',
  {skip:!modules.registerHooks},async t=>{
    const root=workerRoot(t);
    // Read a synthetic v1 book through the current host, keeping secrets in memory.
    const records=new Map(),protection={
      seal(bytes){
        const token=randomBytes(16).toString('hex');
        records.set(token,Buffer.from(bytes));
        return Buffer.from(token);
      },
      open(token){return Buffer.from(records.get(token.toString()));}
    };
    const profiles=[
      {id:'astra',name:'Astra',protocol:'openai',openaiKey:'primary'},
      {id:'a'.repeat(32),name:'小满',protocol:'chat',endpoint:'http://localhost:11434/v1',model:'fixture:latest',customKey:'alternate'},
      {id:'b'.repeat(32),name:'小雨',protocol:'openai',chatSource:'subscription',callSource:'subscription',
        subscriptionChatModel:'fixture-chat',subscriptionChatEffort:'high',subscriptionWindow:360000}
    ];
    writeFileSync(join(root,'companions.dpapi'),protection.seal(Buffer.from(JSON.stringify({version:1,profiles}))));
    const localRoot=join(root,'local'),book=openProfiles({root,localRoot,protection,create:true,env:{}});
    const replies=[['first','你好呀','主账号回信'],['second','岛上下雪了','小满回信'],['subscriber','去海边吗','一起去看海。']];
    const results=await Promise.allSettled(replies.map(async([appId,message,reply],index)=>{
      const {id}=profiles[index];
      book.bind(id,{appId,appSecret:'mock',userOpenid:'owner'});
      const config=book.worker(id);
      const answered=await runWorker(root,config,event=>event.type==='answered');
      assert.equal(answered.callAvailable,appId!=='second');
      if(appId==='subscriber')assert.equal(answered.contextWindow,360000);
      assert.equal(readFileSync(join(root,appId+'.reply'),'utf8'),reply);
      const vault=openVault(profileDir(root,id),Buffer.from(config.memoryKey,'base64'),appId,'owner');
      assert.deepEqual(vault.load().turns.map(row=>[row.user,row.assistant]),[[message,reply]]);
    }));
    for(const result of results)if(result.status==='rejected')throw result.reason;
    book.bind('astra',{appId:'blocked',appSecret:'mock',userOpenid:'owner'});
    const blocked=await runWorker(root,book.worker('astra'),event=>event.qqState==='blocked');
    assert.equal(blocked.type,'local');assert.equal(blocked.callAvailable,true);
    assert.equal(blocked.turns,0);
  });

test('subscription workers refresh route-specific models while preserving call preferences on restart',
  {skip:!modules.registerHooks},async t=>{
    const root=workerRoot(t);
    const config={profile:{chatSource:'subscription',callSource:'subscription',subscriptionChatModel:'fixture-chat'},
      memoryKey:randomBytes(32).toString('base64')};
    for(const [route,window,model] of [['local',272000,'fixture-vision'],['remote:server-a',128000,'ssh-only']]){
      let catalog;
      await runWorker(root,config,(event,send)=>{
        if(event.type==='callMenu')catalog=event.captionModels.map(m=>m.id);
        if(event.type==='local'){
          assert.equal(event.qqState,'unbound');assert.equal(event.callAvailable,true);
          assert.equal(event.contextWindow,window);
          assert.ok(catalog.includes('subscription:'+model));
          assert.ok(catalog.every(id=>id.startsWith('subscription:')));
          if(route!=='local'){assert.equal(event.sightActive,1.2);return true;}
          assert.equal(event.sightActive,2.5);
          send({type:'preference',name:'sightActive',value:1.2,request:1});
        }
        if(event.type==='controlResult'){assert.equal(event.result,'ok');return true;}
      },route);
    }
  });
