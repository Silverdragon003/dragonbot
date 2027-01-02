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
function fixture(t,probe){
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
  const api=createManagement(host,{connections:{close:()=>{},busy:()=>false},proxyProbe:probe});
  t.after(()=>api.close());
  const request=(session=desktop,method='GET',options={})=>api.request({path,session,method,...options});
  const status=async()=>(await request()).data;
  return {host,root,localRoot,route,ssh,proxy,request,status,api};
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

test('only local editors can edit the shared proxy, with an explicit revision and no automatic probe',async t=>{
  let calls=0;
  const {request,proxy,status}=fixture(t,()=>{calls++;throw Error('unexpected probe');});
  const path='/v1/proxy';
  for(const method of ['GET','PUT','POST']){
    await assert.rejects(request(phone,method,{path}),{status:403});
    await assert.rejects(request(phone,method,{path:path+'/test'}),{status:403});
  }
  const {data:original}=await request(desktop,'GET',{path});
  assert.equal(original.source,'env');
  assert.doesNotMatch(JSON.stringify(original),/private|password|example|8900/);
  const changes={mode:'manual',address:'127.0.0.1:17890',services:{...original.proxy.services,deepseek:true,api:false}};
  const put=(proxy,match=original.revision,confirm=true)=>request(desktop,'PUT',{path,body:{confirm,proxy},match});
  await assert.rejects(put(changes,null),{status:428});
  await assert.rejects(put(changes,original.revision,false),{status:403});
  await assert.rejects(put({...changes,address:'http://name:pw@host:12'}),{status:400});
  await assert.rejects(put({...changes,services:{api:true}}),{status:400});
  const {data:saved}=await put(changes);
  assert.equal(saved.source,'manual');
  assert.equal(saved.proxy.address,'http://127.0.0.1:17890');
  assert.deepEqual(JSON.parse(readFileSync(proxy,'utf8')),saved.proxy);
  assert.deepEqual((await status()).proxy,{mode:'manual',services:['subscription','deepseek']});
  await assert.rejects(put({mode:'off'}),{status:412});
  const {data:off}=await put({...changes,mode:'off'},saved.revision);
  assert.equal(off.proxy.address,'');
  assert.deepEqual(off.proxy.services,changes.services);
  assert.equal(calls,0);
});

test('proxy test takes only a draft and allowed target, does not save, is cancellable and rejects offline probes',async t=>{
  const pending=Promise.withResolvers();
  const probes=[];
  const {request,proxy,host,api}=fixture(t,(_,req,signal)=>{
    probes.push(req);
    signal.addEventListener('abort',()=>pending.resolve({ok:false,reason:'private string'}),{once:true});
    return pending.promise;
  });
  const path='/v1/proxy';
  writeFileSync(proxy,'{"mode":"off"}');
  const {data:{revision:match}}=await request(desktop,'GET',{path});
  const probe=(target,extra={})=>request(desktop,'POST',{path:path+'/test',match,
    body:{confirm:true,target,proxy:{mode:'manual',address:'localhost:7000'},...extra}});
  await assert.rejects(probe('custom'),{status:400});
  await assert.rejects(probe('api',{text:'untrusted'}),{status:400});
  await assert.rejects(probe('subscription',{confirm:false}),{status:403});
  host.offline=true;
  await assert.rejects(probe('api'),{status:409});
  host.offline=false;
  const response=probe('api');
  assert.ok(api.busy());
  await assert.rejects(probe('api'),{code:'busy'});
  assert.equal(probes.length,1);
  assert.deepEqual(Object.keys(probes[0]).sort(),['action','proxy','target']);
  assert.equal(probes[0].proxy.address,'http://localhost:7000');
  await api.close();
  assert.deepEqual((await response).data,{ok:false,reason:'failed',source:'unsupported'});
  assert.equal(readFileSync(proxy,'utf8'),'{"mode":"off"}');
});
