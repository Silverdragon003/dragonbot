import {existsSync,readFileSync} from 'node:fs';
import {join,relative} from 'node:path';
import {contained,download,ensureDir,regular,run,save,unpack} from './files.mjs';
import {installDeps} from './npm.mjs';

export function supportedNode(version=process.versions.node){
  const [major,minor]=version.split('.').map(Number);
  return major>22||major===22&&minor>=13;
}

export function webReady(web){
  return ['index.html','app.js','app.css','icon.ico'].every(name=>regular(join(web,'dist',name)));
}

const metadata=dir=>JSON.parse(readFileSync(join(dir,'package.json'),'utf8'));
// Requiring electron can trigger a download. Check the files directly, even
// in a half-installed tree or when invoked only for diagnostics.
export function electronReady(desktop,platform='win32'){
  try{
    const home=join(desktop,'node_modules','electron'),version=metadata(desktop).devDependencies.electron;
    const exe={win32:'electron.exe',linux:'electron',darwin:'Electron.app/Contents/MacOS/Electron'}[platform];
    const files=platform==='win32'?[exe,'icudtl.dat','resources.pak','ffmpeg.dll']:[exe];
    return !!exe&&metadata(home).version===version&&readFileSync(join(home,'path.txt'),'utf8')===exe&&
      readFileSync(join(home,'dist','version'),'utf8').replace(/^v/,'')===version&&
      files.every(file=>regular(join(home,'dist',file)));
  }catch{return false;}
}

// Use the checksum shipped in the locked npm package. Going through the
// regular downloader also keeps offline and official-only installs isolated.
export async function installElectron(stage,local){
  const home=join(stage,'node_modules','electron'),version=metadata(home).version;
  if(!/^\d+\.\d+\.\d+$/.test(version)||version!==metadata(stage).devDependencies.electron)
    throw Error('Electron 版本与桌面端清单不符。');
  const name='electron-v'+version+'-win32-x64.zip';
  const hash=JSON.parse(readFileSync(join(home,'checksums.json'),'utf8'))[name];
  const zip=await download({file:join(local,'downloads',name),hash,
    url:'https://github.com/electron/electron/releases/download/v'+version+'/'+name});
  const dist=join(home,'dist');
  ensureDir(dist);
  const tar=process.env.SystemRoot&&join(process.env.SystemRoot,'System32','tar.exe');
  // Some Windows tar builds convert argument paths to the system code page.
  // Pass the Unicode working directory via CreateProcess and only ASCII to tar.
  const archive=relative(dist,zip);
  if(tar&&existsSync(tar)&&/^[\x20-\x7e]+$/.test(archive))
    run(tar,['-xf',archive],{cwd:dist,label:'解压 Electron'});
  else await unpack(zip,file=>contained(dist,file));
  save(join(home,'path.txt'),'electron.exe');
  if(!electronReady(stage))throw Error('Electron 解压不完整，已保留原环境。');
}

export async function installBase(root,npm,local,repair=false){
  const web=join(root,'apps','web'),desktop=join(root,'apps','desktop');
  for(const dir of [root,web,desktop]){
    for(const name of ['package.json','package-lock.json']){
      if(!regular(join(dir,name)))throw Error('请完整解压源码，缺少 '+join(dir,name));
    }
  }
  console.log('  安装后台依赖');
  await installDeps(root,npm,local,repair);
  console.log('  构建 Web 管理页');
  await installDeps(web,npm,local,repair);
  run(process.execPath,[join(web,'build.mjs')],{cwd:web,label:'构建 Web 管理页'});
  if(!webReady(web))throw Error('管理页构建结果不完整，请检查 apps/web/dist。');
  console.log('  安装 Electron 桌面端');
  await installDeps(desktop,npm,local,repair||!electronReady(desktop),stage=>installElectron(stage,local));
}
