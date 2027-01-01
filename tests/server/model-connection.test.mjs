import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename,dirname,join} from 'node:path';
import {test} from 'node:test';
import {modelConnection} from '../../apps/server/catalog.mjs';
import {createManagement} from '../../apps/server/management.mjs';

const desktop={remote:false,id:'desktop'};
const phone={remote:true,id:'phone',grants:{astra:['read','edit','call','memory']}};
const path='/v1/model-connection';
function fixture(t){
  const parent=realpathSync.native(tmpdir()),base=mkdtempSync(join(parent,'dragonbot-model-connection-'));
  t.after(()=>{
    assert.equal(dirname(base),parent);
    assert.ok(basename(base).startsWith('dragonbot-model-connection-'));
    assert.equal(realpathSync.native(base),base);
    rmSync(base,{recursive:true,maxRetries:4,retryDelay:50});
  });
  const root=join(base,'data'),localRoot=join(base,'local'),other=join(base,'other');
  for(const dir of [root,localRoot,other])mkdirSync(dir);
  // These inherited locations differ from the worker's managed directories.
  const host={root,localRoot,draining:()=>false,env:{
    DRAGONBOT_MANAGED_ROOT:other,ASTRA_QQ_LOCAL:other,LOCALAPPDATA:other,
    HTTPS_PROXY:'http://private:password@example.invalid:8900',OPENAI_API_KEY:'private-key'
  }};
  writeFileSync(join(other,'subscription-proxy.json'),'{"mode":"off"}');
  writeFileSync(join(other,'codex-route.txt'),'invalid');
  const route=join(localRoot,'codex-route.txt'),ssh=join(localRoot,'codex-ssh.txt');
  const proxy=join(root,'subscription-proxy.json');
  const api=createManagement(host,{connections:{close:()=>{}}});
  t.after(()=>api.close());
  const request=(session=desktop,method='GET',options={})=>api.request({path,session,method,...options});
  const status=async()=>(await request()).data;
  return {host,root,localRoot,route,ssh,proxy,request,status};
}

test('model connection reports only assigned settings, no CLI, proxy discovery or login probe',async t=>{
  const {root,localRoot,status,ssh,proxy}=fixture(t);
  const defaults={subscription:'local',proxy:{mode:'auto',services:['subscription','api']}};
  assert.deepEqual(await status(),defaults);
  assert.deepEqual(readdirSync(root),[]);
  assert.deepEqual(readdirSync(localRoot),[]);
  writeFileSync(ssh,'private-user@unused-host');
  assert.deepEqual(await status(),defaults);
  writeFileSync(proxy,JSON.stringify({mode:'manual',address:'hidden-address.example:8042',
    services:{subscription:false,api:true,deepseek:true,custom:true}}));
  assert.deepEqual(await status(),{subscription:'local',proxy:{mode:'manual',services:['api','deepseek','custom']}});
  writeFileSync(proxy,'{"mode":"off"}');
  assert.deepEqual(await status(),{subscription:'local',proxy:{mode:'off',services:[]}});
});

test('SSH honours Windows text encodings and a child route override, without disclosing the target',async t=>{
  const {host,route,ssh,proxy,status}=fixture(t);
  writeFileSync(route,Buffer.from('\ufeffremote\r\n','utf16le'));
  writeFileSync(ssh,Buffer.from('\ufeffprivate-user@private-host\r\n','utf16le').swap16());
  writeFileSync(proxy,'{"mode":"manual","address":"private.example:8123"}');
  const remote={subscription:'ssh',proxy:{mode:'manual',services:['api']}};
  const local={subscription:'local',proxy:{mode:'manual',services:['subscription','api']}};
  assert.deepEqual(await status(),remote);
  host.env.ASTRA_CODEX_ROUTE='local';
  assert.deepEqual(await status(),local);
  writeFileSync(route,'local');
  host.env.ASTRA_CODEX_ROUTE='remote:username@different-host';
  assert.deepEqual(await status(),remote);
  host.env.ASTRA_CODEX_ROUTE='invalid';
  assert.deepEqual(await status(),{...remote,subscription:'invalid'});
  delete host.env.ASTRA_CODEX_ROUTE;
  host.env.astra_codex_route='remote:lowercase-host';
  assert.deepEqual(await status(),process.platform==='win32'?remote:local);
});

test('bad configuration stays distinct from local or direct, and diagnostics redact both files',async t=>{
  const {host,route,ssh,proxy,status}=fixture(t);
  writeFileSync(route,'remote');
  writeFileSync(proxy,'{"mode":"manual","address":"http://user:secret@private.example:8123"}');
  const invalid={subscription:'invalid',proxy:{mode:'invalid',services:[]}};
  assert.deepEqual(await status(),invalid);
  writeFileSync(ssh,'private-host --invalid');
  assert.deepEqual(await status(),invalid);
  writeFileSync(ssh,'valid-host');
  assert.deepEqual(await status(),{...invalid,subscription:'ssh'});
  writeFileSync(route,' '.repeat(4097)+'local');
  assert.deepEqual(await status(),invalid);
  assert.deepEqual(modelConnection({...host,root:undefined}),invalid);
  assert.deepEqual(modelConnection({...host,localRoot:undefined}),invalid);
});

test('shared model connection status is local and read only, regardless of phone or edit grants',async t=>{
  const {request,route,proxy}=fixture(t);
  writeFileSync(route,'local');
  writeFileSync(proxy,'{"mode":"off"}');
  for(const method of ['GET','POST','PATCH','PUT','DELETE']){
    await assert.rejects(request(phone,method),{code:'forbidden',status:403});
    if(method!=='GET')await assert.rejects(request(desktop,method,{
      match:'old-profile',body:{mode:'manual',address:'example.org:1234',subscription:'ssh'}
    }),{code:'method',status:405});
  }
  await assert.rejects(request(desktop,'GET',{query:new URLSearchParams('host=example.org')}),{status:400});
  assert.equal(readFileSync(route,'utf8'),'local');
  assert.equal(readFileSync(proxy,'utf8'),'{"mode":"off"}');
});
