import {test} from 'node:test';
import assert from 'node:assert/strict';
import {platformReport,componentReport} from '../../platform/runtime/report.mjs';
import {createManagement} from '../../apps/server/management.mjs';
import {createSettings} from '../../apps/server/settings.mjs';

const mockEnv={HOME:'private-folder',DRAGONBOT_MASTER_KEY_FILE:'private-file',OPENAI_API_KEY:'private-value',
  DISPLAY:'private-display',CUDA_VISIBLE_DEVICES:'0',DRAGONBOT_CONTAINER:'0'};
const worker={running:true,phase:'running',offline:true,stats:{retrieval:'待加载'},call:{phase:'idle'}};
const engines={asr:true,qwenAsr:false,models:{irodori:true,'breeze-int4':false,voxcpm:false,
  unknown:'private-model'},path:'private-path'};

test('platform capabilities distinguish a Windows preview from macOS and Linux without claiming a GPU or device probe',()=>{
  for(const platform of ['win32','linux','darwin','private-os']){
    const report=platformReport({env:mockEnv,platform,kind:'separate'});
    const windows=platform==='win32';
    assert.deepEqual(report,{
      system:platform==='private-os'?'other':platform,container:false,
      desktop:windows?'preview':'unverified',login:windows?'desktop':'unavailable',
      devices:'receiver',gpu:'untested'
    });
  }
  for(const kind of ['standard','portable'])
    assert.equal(platformReport({env:mockEnv,platform:'win32',kind}).login,'desktop');
  assert.equal(platformReport({env:mockEnv,platform:'win32'}).login,'unavailable');
});

test('only the explicit container flag reports a backend-only package, including on a desktop host',()=>{
  for(const flag of [undefined,'0','true','1']){
    const env={...mockEnv,DRAGONBOT_CONTAINER:flag};
    const report=platformReport({platform:'linux',kind:'separate',env});
    assert.equal(report.container,flag==='1');
    assert.equal(report.desktop,flag==='1'?'separate':'unverified');
    assert.equal(report.login,'unavailable');
    assert.doesNotMatch(JSON.stringify(report),/private|HOME|CUDA|API_KEY/);
  }
  assert.equal(platformReport({env:{DRAGONBOT_CONTAINER:'1'},platform:'win32',kind:'separate'}).login,'unavailable');
});

test('file checks, unknown components, old VoxCPM installations and actual retrieval modes stay distinct',()=>{
  const summary=componentReport(worker,engines);
  assert.deepEqual(summary,{sensevoice:'detected',qwen:'missing',irodori:'detected',
    'breeze-int4':'missing',breeze:'unknown',memory:'pending'});
  const optional=componentReport(worker,{asr:1,qwenAsr:'yes',models:{voxcpm:true}});
  assert.equal(optional.voxcpm,'detected');
  assert.equal(optional.sensevoice,'unknown');
  assert.equal(optional.qwen,'unknown');
  for(const [retrieval,mode] of [['本地向量 + 关键词','vector'],['关键词','keyword'],['待加载','pending'],
    ['private-mode','unknown'],[null,'unknown']]){
    assert.equal(componentReport({...worker,stats:{retrieval}},engines).memory,mode);
  }
  for(const state of [{...worker,running:false},{...worker,phase:'starting'},{...worker,phase:'retry'}]){
    const result=componentReport(state,{...engines,models:{voxcpm:true}});
    assert.equal(result.voxcpm,undefined);
    assert.ok(Object.values(result).every(v=>v==='unknown'));
  }
});

test('only a local management session sees deployment and model reports; device grants stay unchanged',async t=>{
  const id='astra',profile={id,name:'test',revision:'r1'};
  const host={kind:'separate',offline:true,draining:()=>false,env:{...mockEnv,DRAGONBOT_CONTAINER:'1'},
    profiles:{get:()=>profile,list:()=>[profile]},
    service:{status:()=>worker,menus:()=>({voice:{engines}}),command(){assert.fail('no model or device action');}}};
  const settings=createSettings(host),connections={status:()=>({phase:'idle'}),close:async()=>{}};
  const api=createManagement(host,{settings,connections});
  t.after(()=>api.close());
  const read=async(session={},suffix='')=>(await api.request({method:'GET',path:'/v1/companions'+suffix,session})).data;
  const local={remote:false,id:'local'},path='/astra/settings';
  const roster=await read(local),before=await read(local,path);
  assert.equal(roster.capabilities.container,true);
  assert.equal(roster.capabilities.desktop,'separate');
  assert.deepEqual(before.components,componentReport(worker,engines));
  assert.doesNotMatch(JSON.stringify([roster,before]),/private-|OPENAI_API_KEY|HOME/);
  for(const rights of [['read'],['read','edit','memory','call']]){
    const remote={remote:true,id:'paired',grants:{[id]:rights}};
    const list=await read(remote),info=await read(remote,path);
    assert.equal(list.companions.length,1);
    assert.ok(!Object.hasOwn(list,'capabilities'));
    assert.ok(!Object.hasOwn(info,'components'));
    assert.doesNotMatch(JSON.stringify([list,info]),/private-|container|DRAGONBOT_CONTAINER|GPU/);
  }
  const unpaired={remote:true,id:'elsewhere',grants:{}};
  assert.equal((await read(unpaired)).companions.length,0);
  await assert.rejects(read(unpaired,path),{code:'forbidden',status:403});
  // A newly reported retrieval mode is information, not a preference edit.
  host.service.status=()=>({...worker,stats:{retrieval:'关键词'}});
  const after=await read(local,path);
  assert.equal(after.components.memory,'keyword');
  assert.equal(after.revision,before.revision);
});
