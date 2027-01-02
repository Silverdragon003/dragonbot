// The desktop client is optional. Starting it never modifies 2.x shortcuts,
// registers login items or silently takes over an existing profile.
import {spawn} from 'node:child_process';
import {existsSync,readFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {projectRoot} from '../platform/paths.mjs';
import {configuredArgs,desktopArgs} from '../apps/desktop/launcher.mjs';

const dir=join(projectRoot,'apps','desktop');
export {configuredArgs} from '../apps/desktop/launcher.mjs';

export function launchDesktop(args){
  if(args.length===1&&args[0]==='--configured')args=configuredArgs();
  const options=desktopArgs(args);
  if(options.help)return console.log('node scripts/desktop.mjs [--root 绝对路径] [--app 原版目录] [--online] [--attach] [--background]');
  if(!existsSync(join(projectRoot,'apps/web/dist/index.html')))throw Error('请先构建 Web 管理页。');
  const metadata=join(dir,'node_modules/electron/package.json');
  if(!existsSync(metadata)||!existsSync(join(dir,'node_modules/electron/path.txt')))
    throw Error('请先在 apps/desktop 安装依赖并运行 npm run runtime。');
  if(JSON.parse(readFileSync(metadata)).version!==JSON.parse(readFileSync(join(dir,'package.json'))).devDependencies.electron)
    throw Error('Electron 版本不符，请在 apps/desktop 重新安装。');
  const runtime=join(dir,'node_modules/electron');
  const binary={win32:'electron.exe',linux:'electron',darwin:'Electron.app/Contents/MacOS/Electron'}[process.platform];
  // A partial installation should not trigger Electron's on-demand downloader.
  if(!binary||readFileSync(join(runtime,'path.txt'),'utf8').trim()!==binary||
    !existsSync(join(runtime,'dist',binary)))throw Error('没有找到 Electron 运行库，请重新安装基础环境。');
  const exe=join(runtime,'dist',binary);
  const env={...process.env};
  for(const key of Object.keys(env))if(/^ELECTRON_|^NODE_OPTIONS$|^NODE_DEBUG$|^NODE_INSPECT_/i.test(key))delete env[key];
  // Only explicitly parsed options are forwarded. Never pass arbitrary Chromium switches.
  const child=spawn(exe,[dir,'--dragon-node='+process.execPath,...args],{cwd:resolve(projectRoot),windowsHide:true,
    stdio:'ignore',detached:true,env});
  child.on('error',()=>{console.error('未能打开桌面预览。');process.exitCode=1;});
  child.unref();
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  try{launchDesktop(process.argv.slice(2));}
  catch(e){console.error(e.message);process.exitCode=1;}
}
