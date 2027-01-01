import test from 'node:test';
import assert from 'node:assert/strict';
import {chmodSync,existsSync,mkdirSync,mkdtempSync,realpathSync,rmSync,symlinkSync,unlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {delimiter,dirname,join} from 'node:path';
// Keep pure layout checks separate from the later managed-root fixture.
import {executableFile,voicePython} from '../../platform/paths.mjs?layout-only';

const windows=process.platform==='win32';
function scratch(t){
  const base=realpathSync.native(tmpdir()),dir=mkdtempSync(join(base,'dragonbot-paths-'));
  t.after(()=>{
    assert.equal(dirname(dir),base);
    assert.equal(realpathSync.native(dir),dir);
    rmSync(dir,{recursive:true,maxRetries:3});
  });
  return dir;
}
function put(dir,name,data='fixture'){
  const file=join(dir,name);
  mkdirSync(dirname(file),{recursive:true,mode:0o700});
  writeFileSync(file,data,{mode:0o700});
  return file;
}
function environment(t,values){
  for(const [key,value] of Object.entries(values)){
    const previous=process.env[key];
    const set=v=>{if(v===undefined)delete process.env[key];else process.env[key]=v;};
    set(value);t.after(()=>set(previous));
  }
}

test('Python discovery uses only the selected project and keeps each native installation layout',t=>{
  const home=scratch(t),exe=put(home,'.venv/Scripts/python.exe'),runtime=put(home,'runtime/python.exe');
  put(home,'bin/python');put(home,'python3');
  const env=put(home,'venv/bin/python3');
  assert.equal(voicePython(home,{platform:'win32'}),exe);
  assert.equal(voicePython(home,{platform:'win32',rvc:true}),runtime);
  for(const platform of ['linux','darwin']){
    assert.equal(voicePython(home,{platform}),env);
    assert.equal(voicePython(home,{platform,rvc:true}),env);
  }
  const venv=put(home,'.venv/bin/python');
  assert.equal(voicePython(home,{platform:'linux'}),venv);
  unlinkSync(venv);unlinkSync(env);
  const rvc=put(home,'runtime/bin/python3');
  assert.equal(voicePython(home,{platform:'linux',rvc:true}),rvc);
  assert.equal(executableFile(voicePython(home,{platform:'linux'})),false);
  assert.equal(executableFile(home),false);
  assert.equal(executableFile('python'),false);
});

test('POSIX venv symlinks keep the venv path and require execute permission',{skip:windows},t=>{
  const home=scratch(t),target=put(home,'system/interpreter'),bin=join(home,'.venv','bin');
  mkdirSync(bin,{recursive:true});
  const python=join(bin,'python');symlinkSync(target,python);
  assert.equal(voicePython(home),python);
  assert.equal(executableFile(python),true);
  chmodSync(target,0o600);
  assert.equal(executableFile(python),false);
  const other=put(home,'venv/bin/python3');
  assert.equal(voicePython(home),other);
});

test('optional backends use the managed roots without LOCALAPPDATA or launching any runtime',async t=>{
  // Set the roots before importing modules with startup-time local path checks.
  const base=scratch(t),local=join(base,'local 文件'),root=join(base,'private'),bin=join(base,'bin');
  environment(t,{ASTRA_QQ_LOCAL:local,DRAGONBOT_MANAGED_ROOT:root,LOCALAPPDATA:undefined,
    ASTRA_CODEX_ROUTE:undefined,PATH:bin});
  put(local,'config.json',JSON.stringify({rvcHome:'变声',breezeHome:'中文',breezeInt4Home:'量化'}));
  const {voicePaths:paths,readVoicePaths,speechRunner,hasEngine}=await import('../../providers/tts/voice-paths.mjs');
  const interpreter=windows?'.venv/Scripts/python.exe':'.venv/bin/python';
  await t.test('Irodori availability and launch agree, a foreign interpreter does not count',()=>{
    const dir=join(paths.ttsHome,'Irodori-TTS');
    put(dir,'irodori_tts/__init__.py');
    put(paths.ttsHome,'cache/hf/hub/models--Aratako--Irodori-TTS-v5-Small/config.json');
    put(dir,windows?'.venv/bin/python':'.venv/Scripts/python.exe');
    assert.equal(hasEngine('irodori'),false);
    const exe=put(dir,interpreter);
    assert.equal(hasEngine('irodori'),true);
    assert.equal(speechRunner('irodori',paths).exe,exe);
    assert.equal(speechRunner('voxcpm',paths).exe,join(paths.ttsHome,'VoxCPM',interpreter));
  });
  await t.test('a managed INT4 installation cannot borrow the original interpreter',()=>{
    const shared=put(paths.breezeHome,interpreter);
    assert.equal(speechRunner('breeze',paths).exe,shared);
    assert.equal(speechRunner('breeze-int4',paths).exe,shared);
    put(paths.breezeInt4Home,'.dragonbot-setup');
    const own=speechRunner('breeze-int4',paths).exe;
    assert.equal(executableFile(own),false);
    assert.equal(own,put(paths.breezeInt4Home,interpreter));
    assert.equal(hasEngine('breeze-int4'),false);
  });
  await t.test('RVC requires a real configured project, runtime, weights and a matching selector',async()=>{
    assert.equal(readVoicePaths(base,{requireRvcHome:true}).rvcHome,'');
    const {canConvert}=await import('../../providers/conversion/live-vc-worker.mjs');
    const dir=paths.rvcHome;
    for(const path of ['infer/rtrvc.py','infer/hubert.py','infer/rmvpe.py','tools/cuda_graph.py',
      'assets/hubert_base/config.json','assets/hubert_base/pytorch_model.bin','assets/rmvpe/rmvpe.pt',
      'assets/weights/voice.pth'])put(dir,path);
    assert.equal(canConvert(),false);
    put(dir,windows?'runtime/python.exe':'venv/bin/python3');
    assert.equal(canConvert(),true);
    assert.equal(canConvert({weights:'../voice.pth',index:'',rate:0,pitch:0}),false);
    assert.equal(canConvert({weights:'voice.pth',index:'missing.index',rate:50,pitch:0}),false);
    if(!windows){
      chmodSync(join(dir,'tools'),0o777);
      assert.equal(canConvert(),false);
    }
  });
  await t.test('FFmpeg uses the platform binary under local/bin, never the other platform file',async()=>{
    const {childEnvironment}=await import('../../apps/server/worker.mjs');
    const env=()=>childEnvironment({root,localRoot:local,env:{}});
    put(local,windows?'bin/ffmpeg':'bin/ffmpeg.exe');
    assert.equal(env().ASTRA_FFMPEG,undefined);
    const exe=put(local,windows?'bin/ffmpeg.exe':'bin/ffmpeg');
    assert.equal(env().ASTRA_FFMPEG,exe);
  });
  await t.test('an external fixed tunnel still works when there is no trusted native connector',async()=>{
    const {tunnel}=await import('../../apps/call/live-tunnel.mjs');
    const options={port:5201,signal:new AbortController().signal};
    const fixed={origin:'https://phone.example.com',external:true,port:options.port};
    const disabled=windows?null:undefined;
    await assert.rejects(tunnel(options,disabled),/tunnel unavailable/);
    const route=await tunnel({...options,fixed},disabled);
    assert.equal(route.origin,fixed.origin);
    route.stop();
  });
  await t.test('the private subscription proxy belongs to the managed data root',async()=>{
    const {readProxy,saveProxy}=await import('../../providers/subscription/proxy-settings.mjs');
    const proxy={mode:'manual',address:'http://127.0.0.1:8131'};
    saveProxy(proxy);
    assert.deepEqual(readProxy(),proxy);
    assert.equal(existsSync(join(root,'subscription-proxy.json')),true);
    assert.equal(existsSync(join(local,'subscription-proxy.json')),false);
  });
  await t.test('SSH uses a fixed client and never takes executable arguments from the route',async()=>{
    const {sshCodex,codexPath}=await import('../../providers/subscription/codex.mjs');
    put(bin,'ssh');put(bin,'ssh.exe');
    const env={PATH:bin,SystemRoot:join(base,'System')};
    const spec=sshCodex('fixture@host',env);
    assert.equal(spec.exe,windows?join(env.SystemRoot,'System32','OpenSSH','ssh.exe'):'/usr/bin/ssh');
    assert.ok(spec.args.includes('StrictHostKeyChecking=yes'));
    assert.throws(()=>sshCodex('-bad',env),{subscription:'connection'});
    if(!windows){
      const fake=join(base,'not-a-command');
      mkdirSync(join(fake,'codex'),{recursive:true});
      process.env.PATH=['.',fake,bin].join(delimiter);
      const cli=put(bin,'codex');
      assert.equal(await codexPath(),cli);
      chmodSync(cli,0o600);
      await assert.rejects(codexPath(),{subscription:'missing'});
    }
  });
});
