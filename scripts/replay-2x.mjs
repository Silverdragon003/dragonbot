// Opt-in development check. Run the fixed 2.x call stack against the same
// fake devices, timing, playback and memory assertions as the 3.0 checks.
// No checkout, package installation, real provider or persistent profile.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {lstatSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {basename,dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {unzipSync} from 'fflate';

const commit='214e5a41324b4d6d21956874d0e91c23324c2925';
const target=process.argv[2];
if(process.argv.length!==3||!['web','desktop'].includes(target))throw Error('用法  node scripts/replay-2x.mjs web|desktop');
const scripts=realpathSync.native(dirname(fileURLToPath(import.meta.url)));
const root=dirname(scripts);
const work=join(root,'work');
mkdirSync(work,{recursive:true});
assert.equal(realpathSync.native(work),work);
assert(!lstatSync(work).isSymbolicLink());
let baseline;
try{
  baseline=execFileSync('git',['--no-replace-objects','archive','--format=zip',commit,'--',
    'src','web/call','assets/astra.ico','voice/style-presets.json','skills','prompts','package.json','config.example.json'],{
    cwd:root,windowsHide:true,maxBuffer:16*1024*1024,stdio:['ignore','pipe','pipe']
  });
}catch{throw Error('请在保留 214e5a4 历史的 DragonBot 开发仓库中运行。');}

// Always fail if a hook moves. Running the current build twice would give
// plausible-looking numbers for the wrong version.
function replace(text,from,to){
  assert.equal(text.split(from).length,2,'旧版回放需要更新测试适配器 '+from);
  return text.replace(from,()=>to);
}
function legacyVoice(...args){
  const voice=timingVoice(...args);
  return {model:'breeze-int4',ready:voice.ready,close(){},
    async stream(text,tone,signal,chunk){
      for await(const part of voice.synthesize({text,tone,language:'zh'},'pcm24',signal)){
        if(part.kind==='pcm')chunk(part.bytes.toString('base64'));
        if(part.kind==='done')return {duration:part.totalSamples/24};
      }
      throw Error('合成没有返回完成标记');
    }};
}

const dir=mkdtempSync(join(work,'call-replay-'));
const write=(path,content)=>{
  const file=join(dir,path);
  mkdirSync(dirname(file),{recursive:true});
  writeFileSync(file,content,{flag:'wx'});
};
const source=name=>readFileSync(join(scripts,name),'utf8').replace(/'\.\.\/(?=(?:apps|providers|platform|core|sdk|plugins|src|desktop)\/)/g,"'../../");
try{
  for(const [name,data] of Object.entries(unzipSync(baseline))){
    if(name.endsWith('/'))continue;
    assert(!/[:\\]/.test(name)&&name.split('/').every(part=>part&&part!=='.'&&part!=='..'));
    if(target==='desktop'&&name==='web/call/live-pet.js'){
      // The previous page expected WebView2. Attach to the test Electron
      // preload instead. Neither the renderer nor the measurement can use IPC directly.
      write('old/'+name,replace(Buffer.from(data).toString(),'const host=window.chrome?.webview;',
        'const host=window.chrome?.webview||window.dragonPetBridge;'));
    }else write('old/'+name,data);
  }
  let fixture=replace(source('call-fixture.mjs'),"'../../apps/call/live.mjs'","'./old/src/calls/live.mjs'");
  fixture=replace(fixture,'measure?timingVoice(','measure?legacyVoice(');
  write('call-fixture.mjs',fixture+'\n'+legacyVoice.toString()+'\n');
  const timing=source('call-timing-fixture.mjs');
  assert(timing.includes('window.AstraPcm'));
  write('call-timing-fixture.mjs',timing.replaceAll('window.AstraPcm','window.AstraBreeze'));
  const name=target==='desktop'?'check-desktop.mjs':'check-web-call.mjs';
  let check=source(name);
  // The in-call device picker was added in 3.0.
  if(target==='desktop')check=replace(check,"document.querySelector('#desktopDevices').hidden","Boolean(document.querySelector('#desktopDevices'))");
  write(name,check);
  execFileSync(process.execPath,[join(dir,name),'--timing'],{cwd:root,windowsHide:true,stdio:'inherit'});
}finally{
  assert.equal(realpathSync.native(dir),dir);
  assert.equal(dirname(dir),work);
  assert.match(basename(dir),/^call-replay-[a-z0-9]+$/i);
  rmSync(dir,{recursive:true,maxRetries:3});
}
