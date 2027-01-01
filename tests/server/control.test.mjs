import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,writeFileSync,existsSync,realpathSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createConnection} from 'node:net';
import {once} from 'node:events';
import {openControl,sendControl} from '../../apps/server/control.mjs';
import {createProtection} from '../../platform/runtime/protection.mjs';

test('only the current host can be controlled, guessed commands and stale pipe records have no effect',async()=>{
  const base=mkdtempSync(join(realpathSync.native(tmpdir()),'db3-pipe-'));
  const root=mkdtempSync(join(base,'root-')),master=join(base,'master');
  writeFileSync(master,randomBytes(32),{mode:0o600});
  let host;
  try{
    const protection=createProtection({root,env:{DRAGONBOT_MASTER_KEY_FILE:master}});
    const messages=[];
    const opts={root,protection,dispatch:body=>{
      messages.push(body);
      if(body.action==='throw')throw Object.assign(Error('synthetic private details'),{code:'invalid'});
      return {id:body.id};
    }};
    host=await openControl(opts);
    const path=join(root,'.dragonbot-control'),record=readFileSync(path);
    const {key,name}=JSON.parse(protection.open(record));
    assert.equal(record.includes(key),false);
    const socket=createConnection(process.platform==='win32'?'\\\\.\\pipe\\DragonBot.v3.'+name:'/tmp/dragonbot-'+name+'.sock');
    await once(socket,'data');
    socket.write(JSON.stringify({body:{action:'stop'},challenge:'1'.repeat(64),proof:'0'.repeat(64)})+'\n');
    await once(socket,'close');
    assert.equal(messages.length,0);
    const ids=[1,2,3,4,5];
    const result=await Promise.all(ids.map(id=>sendControl(opts,{id})));
    assert.deepEqual(result,ids.map(id=>({id})));
    await assert.rejects(sendControl(opts,{action:'throw'}),{code:'invalid',message:'invalid'});
    await host.close();
    assert.equal(existsSync(path),false);
    host=await openControl(opts);
    writeFileSync(path,record);
    await assert.rejects(sendControl(opts,{action:'stop'}),{code:'offline'});
    assert.equal(messages.length,6);
    await host.close();
    assert.deepEqual(record,readFileSync(path));
  }finally{
    await host?.close();
    rmSync(base,{recursive:true,force:true,maxRetries:3});
  }
});
