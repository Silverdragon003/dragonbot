import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import * as modules from 'node:module';
import {createCommandReader,validStartup,validCommand,validEvent,resultFor,matchesResult,workerVersion as v} from '../../sdk/worker.mjs';

test('a QR helper cannot inherit a vault or a model key, and an offline worker cannot inherit a live account',()=>{
  assert.ok(validStartup({v,scanOnly:true}));
  assert.ok(validStartup({v,offlineOnly:true,login:{paused:true},plugins:{bilibili:false}}));
  for(const extra of [{profile:{}},{login:{}},{memoryKey:'fake'},{openaiKey:'fake'},{confirmBinding:true}]){
    assert.equal(validStartup({v,scanOnly:true,...extra}),false);
  }
  for(const extra of [{plugins:{bilibili:'off'}},{login:{paused:false}},{login:{paused:true,appSecret:'fake'}},
    {rehearsal:1},{scan:1},{liveOnce:true},{openaiKey:'fake'},{speechSession:'fake'},{request:1},{type:'call'}]){
    assert.equal(validStartup({v,offlineOnly:true,...extra}),false);
  }
});

test('one command reader per worker rejects reversed IDs, retries and wrong versions before dispatch',()=>{
  const a=createCommandReader(),b=createCommandReader();
  const memory={v,type:'memory',request:1,section:'turns',action:'list'};
  assert.ok(a(memory));
  assert.equal(a(memory),false);
  assert.ok(b(memory));
  assert.ok(a({v,type:'refreshVoices',removed:'demo'}));
  assert.ok(a({v,type:'call',action:'end',request:3}));
  assert.equal(a({...memory,request:2}),false);
  assert.equal(a({...memory,request:4,v:2}),false);
  assert.ok(a({...memory,request:4}));
  for(const item of [null,[],{},'hello',{...memory,section:'all'},{...memory,kind:'memory'},
    {...memory,request:0},{...memory,request:1.2},{...memory,action:'complete'},
    {v,type:'call',action:'desktop-voice',owner:'other',request:1},
    {v,type:'qqConnection',enabled:1,request:6},{v,type:'retire'}, {v,type:'__proto__',request:7}]){
    assert.equal(validCommand(item),false);
  }
});

test('worker replies cannot complete a different kind of request or smuggle a startup event into the result lane',()=>{
  assert.equal(resultFor('constructor'),undefined);
  for(const [command,reply] of [['import','importResult'],['export','importResult'],['audition','auditionResult'],
    ['memory','memoryResult'],['nativeVoice','nativeResult'],['retire','controlResult']]){
    const expected=resultFor(command);
    assert.equal(expected,reply);
    assert.ok(matchesResult(expected,{v,type:reply,request:5,result:'ok'}));
    assert.ok(matchesResult(expected,{v,type:'controlResult',request:5,result:'unavailable'}));
    assert.equal(matchesResult(expected,{v,type:reply==='memoryResult'?'importResult':'memoryResult',request:5,result:'ok'}),false);
    assert.equal(matchesResult(expected,{v,type:'workerReady',request:5,offline:true}),false);
  }
  for(const item of [null,0,[],{v,type:'workerReady',offline:1},{v,type:'liveStatus'},
    {v,type:'controlResult',result:'ok'},{v,type:'memoryResult',request:7,result:[]},{v,type:'unknown'}])
    assert.equal(validEvent(item),false);
});

test('real worker rejects duplicate edits and malformed controls, then answers a new request on the same pipe',
  {skip:!modules.registerHooks,timeout:18000},async t=>{
    const root=mkdtempSync(join(tmpdir(),'qq-workers-protocol-'));
    t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:4}));
    const helper=fileURLToPath(new URL('../support/offline-bridge.mjs',import.meta.url));
    const proc=spawn(process.execPath,[helper],{cwd:root,windowsHide:true,timeout:14000,stdio:['pipe','pipe','ignore'],
      env:{SystemRoot:process.env.SystemRoot??'',TEMP:root,TMP:root,HOME:root,LOCALAPPDATA:root,
        DRAGONBOT_MANAGED_ROOT:join(root,'data'),ASTRA_QQ_LOCAL:join(root,'local')}});
    const done=once(proc,'close');
    const send=value=>proc.stdin.write(JSON.stringify({v,...value})+'\n');
    const lines=createInterface({input:proc.stdout}),replies=[];
    try{
      send({memoryKey:randomBytes(32).toString('base64'),offlineOnly:true});
      for await(const line of lines){
        const row=JSON.parse(line);
        assert.ok(validEvent(row),row.type);
        if(row.type==='workerReady'){
          send({type:'memory',section:'notes',request:1,action:'list'});
        }else if(row.type==='memoryResult'&&row.request===1){
          assert.equal(row.result,'ok');
          const edit={type:'memory',section:'notes',action:'add',request:2,revision:row.revision,pinned:false,text:'周日一起去听海。'};
          send(edit);
          send(edit);
          send({type:'call',action:'desktop-voice',v:99,request:3});
          send({type:'memory',section:'notes',action:'list',request:4});
        }else if(row.request){
          replies.push([row.request,row.result]);
          if(row.request===4){
            assert.equal(row.total,1);
            break;
          }
        }
      }
    }finally{proc.stdin.end();await done;}
    assert.deepEqual(replies,[[2,'ok'],[2,'protocol'],[3,'protocol'],[4,'ok']]);
    assert.equal(proc.exitCode,0);
  });
