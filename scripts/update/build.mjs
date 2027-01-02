import {cpSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {contained,run} from '../setup/files.mjs';
import {installDeps,npmRunner,prepareEmbedding,ready} from '../setup/npm.mjs';
import {electronReady,installElectron,webReady} from '../setup/desktop.mjs';
import {inspect} from './archive.mjs';

// A version-only bump can reuse a healthy installation. Comparing both
// directions also catches dependencies removed from the new lockfile.
function unchangedLock(dir,pin){
  function dependencies({lockfileVersion,packages}){
    const {version,...pkg}=packages[''];
    return {lockfileVersion,packages:{...packages,'':pkg}};
  }
  try{
    const old=JSON.parse(readFileSync(join(dir,'package-lock.json'),'utf8'));
    return isDeepStrictEqual(dependencies(old),dependencies(pin));
  }catch{return false;}
}

// Build beside the application. Even a failed Electron download or esbuild
// process must leave the current UI, Node modules and source usable.
export async function prepareBuild(root,files,work,{install=installDeps,build=run,npm=npmRunner,log=console.log}={}){
  const local=join(root,'local'),app=join(work.stage,'build'),cache=join(work.stage,'cache');
  const deps=[];
  function swap(name){
    inspect(root,name,true);
    deps.push({name,dir:true,incoming:contained(app,name),backup:contained(join(work.stage,'old-build'),name)});
  }
  for(const [name,data] of files){
    if(!/^(?:apps\/web\/|sdk\/|assets\/astra\.ico$|(?:(?:apps\/desktop|providers\/embedding)\/)?package(?:-lock)?\.json$)/.test(name))continue;
    const file=contained(app,name);
    mkdirSync(dirname(file),{recursive:true});
    writeFileSync(file,data,{flag:'wx'});
  }
  for(const dir of ['','apps/web/','apps/desktop/','providers/embedding/']){
    const modules=dir+'node_modules',present=inspect(root,modules,true);
    const memory=dir==='providers/embedding/',desktop=dir==='apps/desktop/';
    if(memory&&!present)continue;
    const target=join(app,dir),existing=join(root,dir);
    const pin=JSON.parse(readFileSync(join(target,'package-lock.json'),'utf8'));
    const meta=JSON.parse(readFileSync(join(target,'package.json'),'utf8'));
    if(!pin.packages?.['']||pin.packages[''].name!==meta.name)throw Error('依赖清单不完整 '+dir);
    if(present&&unchangedLock(existing,pin)&&ready(existing,pin)&&(!desktop||electronReady(existing)&&
      meta.devDependencies.electron===JSON.parse(readFileSync(join(existing,'package.json'),'utf8')).devDependencies.electron)){
      // The new build script must resolve packages from its own directory.
      if(dir==='apps/web/')cpSync(present,join(target,'node_modules'),{recursive:true});
      continue;
    }
    log('准备依赖 · '+(desktop?'Electron':memory?'向量记忆':dir?'Web 管理页':'后台'));
    await install(target,npm(local),cache,true,desktop?stage=>installElectron(stage,local):memory?prepareEmbedding:undefined);
    if(!ready(target,pin)||desktop&&!electronReady(target))throw Error('更新后的依赖不完整 '+dir);
    swap(modules);
  }
  log('正在重新构建 Web 管理页…');
  const web=join(app,'apps/web');
  build(process.execPath,[join(web,'build.mjs')],{cwd:web,label:'构建 Web 管理页'});
  if(!webReady(web))throw Error('Web 管理页不完整，已保留原版本。');
  swap('apps/web/dist');
  return deps;
}
