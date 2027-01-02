// Exercise the installed command, real workers, protected files and built
// Web UI in a new, disposable directory. Never reuse the caller's vault,
// model path, cloud credentials or any inherited API proxy.
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {execFile,spawn} from 'node:child_process';
import {once} from 'node:events';
import {chmodSync,existsSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename,dirname,join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {promisify} from 'node:util';
import {projectRoot} from '../platform/paths.mjs';

const parent=realpathSync.native(tmpdir()),dir=mkdtempSync(join(parent,'db3-standalone-'));
const root=join(dir,'虚构档案'),master=join(dir,'key'),app=join(dir,'app');
const command=join(projectRoot,'scripts','dragonbot.mjs');
const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>
  /^(?:path|systemroot|systemdrive|windir|comspec|pathext|programdata|programfiles(?:\(x86\))?|lang|DRAGONBOT_CONTAINER)$/i.test(k)));
Object.assign(env,{HOME:dir,USERPROFILE:dir,TEMP:dir,TMP:dir,TMPDIR:dir,LOCALAPPDATA:dir,APPDATA:dir,
  DRAGONBOT_MASTER_KEY_FILE:master});
const args=action=>[command,action,'--root',root,'--app',app];
const opts={cwd:dir,env,windowsHide:true};
const cli=async(action,extra={})=>(await promisify(execFile)(process.execPath,args(action),
  {...opts,env:{...env,...extra},timeout:45000})).stdout.trim();
const hosts=new Set();
async function start(){
  const child=spawn(process.execPath,args('start'),{...opts,stdio:['ignore','pipe','pipe']});
  const done=once(child,'close');
  hosts.add(child);
  let output='';
  for(const stream of [child.stdout,child.stderr])stream.on('data',bytes=>output+=bytes);
  // The worker has its own 60 s startup deadline. Include the hosting
  // process and Windows' first use of DPAPI in this outer test deadline.
  const started=Date.now(),until=started+(process.platform==='win32'?120000:70000);
  const control=join(root,'.dragonbot-control');
  while(!existsSync(control)&&Date.now()<until&&child.exitCode===null&&child.signalCode===null)await delay(70);
  if(child.exitCode!==null||child.signalCode!==null||!existsSync(control)){
    const phase=['companions.dpapi','.dragonbot-profiles.dpapi','memory-key.dpapi'].filter(f=>existsSync(join(root,f)));
    const code=output.match(/\[[a-zA-Z-]+\]/)?.[0]??child.signalCode??child.exitCode??'timeout';
    assert.fail('daemon startup failed: '+code+', initialized: '+(phase.join(',')||'none'));
  }
  const status=JSON.parse(await cli('status'));
  assert.equal(status.version,1);
  assert(status.offline&&status.companions.length===2&&status.companions.every(c=>c.phase==='running'&&c.offline&&!c.qqBound),
    'offline worker readiness: '+status.companions.map(c=>c.phase+' '+(c.issue??'')).join(', '));
  return async signal=>{
    if(signal)child.kill('SIGTERM');
    else assert.equal(JSON.parse(await cli('stop')).stopped,true);
    const timer=setTimeout(()=>child.kill('SIGKILL'),30000);
    try{assert.equal((await done)[0],0);}finally{clearTimeout(timer);}
    hosts.delete(child);
    assert(!existsSync(join(root,'.dragonbot-control')));
    assert.doesNotMatch(output,/https?:|memoryKey|appSecret|userOpenid|openaiKey|api_key/i);
    return status;
  };
}
async function browser(){
  const {hash,origin,hostname,protocol}=new URL(await cli('web'));
  assert.equal(hostname,'127.0.0.1');
  assert.equal(protocol,'http:');
  const headers={origin};
  const send=(path,method='GET',body)=>fetch(origin+path,{method,headers:{...headers,...(body&&{'Content-Type':'application/json'})},
    body:body&&JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(25000)});
  for(const route of ['/','/app.js','/app.css','/icon.ico']){
    const asset=await send(route);
    assert.equal(asset.status,200);
    assert((await asset.arrayBuffer()).byteLength>20);
  }
  assert.equal((await send('/v1/companions')).status,401);
  const claim=()=>send('/v1/session','POST',{token:hash.slice(1)});
  const response=await claim();
  assert.equal(response.status,200);
  assert.equal((await claim()).status,401);
  const session=await response.json();
  assert.equal(session.protocol,1);
  assert.equal(session.remote,false);
  headers.cookie=response.headers.get('set-cookie').split(';')[0];
  assert.equal((await send('/v1/session','DELETE',{})).status,403);
  headers['X-CSRF-Token']=session.csrf;
  return async(...args)=>{
    const response=await send(...args);
    assert(response.ok,args[0]+' returned '+response.status);
    return response.json();
  };
}

// A short UUID prefix can contain seven consecutive digits and be
// correctly rejected by the memory privacy filter. IDs stay on the request.
const text='约好周五去山顶的天文台看流星';
const base='/v1/companions',astra=base+'/astra';
async function check(){
  mkdirSync(app,{mode:0o700});
  if(process.platform!=='win32'){
    await assert.rejects(cli('start'),e=>e.stderr?.includes('[locked]'));
    assert(!existsSync(root));
    await cli('init-key');
    const key=readFileSync(master);
    assert.equal(key.length,32);
    await assert.rejects(cli('init-key'),e=>e.stderr?.includes('[keyExists]'));
    assert(key.equals(readFileSync(master)));
    key.fill(0);
  }
  assert.equal(JSON.parse(await cli('preview')).find(x=>x.explicit).exists,false);
  assert(!existsSync(root));
  const stop=await start();
  await assert.rejects(cli('start'),e=>e.stderr?.includes('[busy]'));
  const first=await browser();
  const state=await first(base);
  assert.equal(state.capabilities.system,process.platform);
  assert.equal(state.capabilities.container,env.DRAGONBOT_CONTAINER==='1');
  assert.deepEqual(state.companions.map(c=>c.name),['Astra','大肥鱼']);
  assert.equal((await first('/v1/devices')).enabled,false);
  const fish=base+'/'+state.companions[1].id;
  const {revision}=await first(astra+'/memory');
  const body={action:'memory',requestId:randomUUID(),params:{action:'add',section:'notes',revision,text,pinned:false}};
  const save=()=>first(astra+'/commands','POST',body);
  const item=await save();
  assert.equal((await save()).id,item.id);
  let result;
  for(let i=0;i<250;i++){
    result=await first('/v1/operations/'+item.id);
    if(result.status!=='running')break;
    await delay(50);
  }
  assert.equal(result.status,'done','memory save: '+(result.error??result.status));
  assert.equal(result.result.items.length,1);
  assert.equal(result.result.items[0].text,text);
  assert.equal((await first(fish+'/memory')).items.length,0);
  assert.equal(JSON.parse(await cli('web-off')).enabled,false);
  const before=await stop(false);
  const roster=join(root,'companions.dpapi'),book=readFileSync(roster);
  for(const file of readdirSync(root,{recursive:true,withFileTypes:true})){
    if(file.isFile())assert(!readFileSync(join(file.parentPath,file.name)).includes(Buffer.from(text)));
  }
  if(process.platform!=='win32'){
    const bad=join(dir,'wrong');
    writeFileSync(bad,randomBytes(32),{mode:0o600,flag:'wx'});
    for(const source of ['',bad]){
      await assert.rejects(cli('start',{DRAGONBOT_MASTER_KEY_FILE:source}),e=>e.stderr?.includes('[locked]'));
    }
    chmodSync(master,0o644);
    await assert.rejects(cli('start'),e=>e.stderr?.includes('[locked]'));
    chmodSync(master,0o600);
    assert(readFileSync(roster).equals(book));
  }
  const finish=await start();
  const next=await browser();
  const saved=await next(astra+'/memory');
  assert.equal(saved.items.length,1);
  assert.equal(saved.items[0].text,text);
  assert.equal((await next(fish+'/memory')).items.length,0);
  const after=await finish(process.platform!=='win32');
  assert.deepEqual(after.companions.map(c=>c.id),before.companions.map(c=>c.id));
  assert(after.companions.every((c,i)=>c.run!==before.companions[i].run));
  console.log(JSON.stringify({ok:true,node:process.version,platform:process.platform,container:env.DRAGONBOT_CONTAINER==='1',
    uid:process.getuid?.(),offline:true,companions:2,remembered:[1,0],remote:false,
    storage:process.platform==='win32'?'DPAPI':'key-file',restart:true,shutdown:process.platform==='win32'?'command':'SIGTERM'}));
}
try{await check();}
finally{
  if(hosts.size){
    await cli('stop').catch(()=>{});
    for(const child of hosts){
      if(child.exitCode!==null||child.signalCode!==null)continue;
      const closed=once(child,'close');
      child.kill('SIGKILL');await closed;
    }
  }
  assert.equal(realpathSync.native(dir),dir);
  assert.equal(dirname(dir),parent);
  assert(basename(dir).startsWith('db3-standalone-'));
  rmSync(dir,{recursive:true,maxRetries:8,retryDelay:120});
}
