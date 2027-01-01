import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {existsSync,mkdtempSync,rmSync} from 'node:fs';
import * as modules from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';

// This fixture disables sockets and marks any attempt to import the SDK.
// Keep stdin open until the actual managed worker has acknowledged startup.
const helper=fileURLToPath(new URL('../support/offline-bridge.mjs',import.meta.url));
const login={appId:'blocked',appSecret:'mock',userOpenid:'owner'};
const withoutBili=process.env.DRAGONBOT_TEST_MISSING_BILI==='1';
const cases=[
  ['unbound',{},'unbound'],
  ['paused',{login:{...login,paused:true}},'paused'],
  ['disabled',{login,plugins:{qq:false}},'paused'],
  ['offline',{offlineOnly:true,login:{appId:'blocked',userOpenid:'owner',paused:true}},'paused']
];
for(const [mode,config,state] of cases)test('managed bridge without Tencent SDK: '+mode,
  {skip:!modules.registerHooks},async t=>{
    const dir=mkdtempSync(join(tmpdir(),'qq-workers-'));
    t.after(()=>rmSync(dir,{recursive:true,maxRetries:4,force:true}));
    const child=spawn(process.execPath,[helper],{windowsHide:true,cwd:dir,timeout:20000,
      env:{SystemRoot:process.env.SystemRoot||'',HOME:dir,TEMP:dir,TMP:dir,LOCALAPPDATA:dir,
        ASTRA_QQ_LOCAL:join(dir,'local'),DRAGONBOT_MANAGED_ROOT:join(dir,'data')},
      stdio:['pipe','pipe','pipe']});
    let errors='';
    child.stderr.setEncoding('utf8').on('data',chunk=>{if(errors.length<700)errors+=chunk.slice(0,700);});
    const done=once(child,'close');
    const write=value=>child.stdin.write(JSON.stringify({v:1,...value})+'\n');
    const lines=createInterface({input:child.stdout});
    let reported=false,ready=false,result,unavailable=0;
    try{
      write({memoryKey:randomBytes(32).toString('base64'),...(!config.offlineOnly&&{openaiKey:'synthetic'}),
        ...config,plugins:{bilibili:withoutBili,...config.plugins}});
      for await(const line of lines){
        const event=JSON.parse(line);
        assert.equal(event.v,1);
        assert.doesNotMatch(line,/mock|synthetic|appSecret|userOpenid/);
        if(event.type==='biliState'&&event.phase==='unavailable'&&event.signed===false)unavailable++;
        if(event.qqState===state)reported=true;
        if(event.type==='workerReady'){
          ready=true;
          assert.equal(event.offline,!!config.offlineOnly);
          write({type:'qqConnection',request:4,enabled:mode!=='paused'});
        }
        if(event.type==='controlResult'&&event.request===4){result=event.result;break;}
      }
    }finally{child.stdin.end();await done;}
    assert(ready&&reported,'No local-ready state: '+errors.slice(0,700));
    assert.equal(unavailable,withoutBili&&!config.offlineOnly?1:0);
    assert.equal(result,mode==='paused'?'ok':'unavailable');
    assert.equal(existsSync(join(dir,child.pid+'.sdk')),false);
    assert.equal(child.exitCode,0);
  });
