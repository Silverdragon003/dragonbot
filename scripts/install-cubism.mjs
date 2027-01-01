// Local, opt-in build of the official SDK. No model or vendor code is part
// of the Astra source distribution. Never run scripts from the SDK archive.
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {existsSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {join,resolve,dirname} from 'node:path';
import {tmpdir} from 'node:os';
import {unzipSync} from 'fflate';
import {cubismVersion,coreHash,frameworkHash} from '../apps/call/cubism-runtime.mjs';

const [archive,compiler,root,...rest]=process.argv.slice(2);
if(!root||rest.length)throw Error('请依次指定官方 CubismSdkForWeb-5-r.6.zip、esbuild 程序及本机的 local 目录。');
const sha=b=>createHash('sha256').update(b).digest('hex');
const bytes=readFileSync(archive);
if(sha(bytes)!=='7c7dbc17041369793f410a95026256ee2396fbf1590474d07e6e2142d7190ac5')
  throw Error('请使用 Live2D 官方原始 Cubism SDK for Web 5 R6 压缩包。');
const exe=resolve(compiler);
if(execFileSync(exe,['--version'],{windowsHide:true,encoding:'utf8'}).trim()!=='0.28.2')throw Error('需要 esbuild 0.28.2');
const prefix='CubismSdkForWeb-5-r.6/';
const files=unzipSync(bytes,{filter:({name})=>name.startsWith(prefix)&&!name.includes('/Samples/')&&!name.endsWith('/')});
const build=mkdtempSync(join(tmpdir(),'astra-sdk-'));
try{
  const shaders={};
  for(const [name,data] of Object.entries(files)){
    const path=name.slice(prefix.length);
    if(/^Framework\/src\/[a-zA-Z0-9_/]+\.ts$/.test(path)){
      const dest=join(build,path);
      mkdirSync(dirname(dest),{recursive:true});
      writeFileSync(dest,data);
    }else if(/^Framework\/Shaders\/WebGL\/\w+\.(frag|vert)$/.test(path)){
      shaders[path.split('/').at(-1)]=Buffer.from(data).toString('utf8');
    }
  }
  // Resolve the SDK's shader fetches from this module. No external URLs.
  const pool=JSON.stringify(Object.fromEntries(Object.keys(shaders).sort().map(k=>[k,shaders[k]])));
  const banner='const shaders='+pool+';\nconst fetch=async name=>{if(!Object.hasOwn(shaders,name))throw Error("shader");return {text:async()=>shaders[name]}};';
  writeFileSync(join(build,'entry.js'),[
    "export {CubismFramework} from './Framework/src/live2dcubismframework';",
    "export {CubismUserModel} from './Framework/src/model/cubismusermodel';",
    "export {CubismMatrix44} from './Framework/src/math/cubismmatrix44';",
    "export {CubismWebGLOffscreenManager} from './Framework/src/rendering/cubismoffscreenmanager';",
    "export {CubismShaderManager_WebGL} from './Framework/src/rendering/cubismshader_webgl';"
  ].join('\n'));
  execFileSync(exe,['entry.js','--bundle','--platform=browser','--target=es2021','--format=esm','--charset=utf8',
    '--legal-comments=inline','--minify','--log-level=warning','--outfile=framework.js'],{cwd:build,windowsHide:true});
  const code=Buffer.concat([Buffer.from('/* Live2D Cubism SDK for Web R6 · https://www.live2d.com/eula/live2d-open-software-license-agreement_en.html */\n'+banner+'\n'),readFileSync(join(build,'framework.js'))]);
  const core=files[prefix+'Core/live2dcubismcore.min.js'];
  if(sha(core)!==coreHash||sha(code)!==frameworkHash)throw Error('组件校验失败 '+sha(core)+' '+sha(code));
  const dest=join(resolve(root),'avatar',cubismVersion);
  for(const path of [dirname(dest),dest]){
    if(existsSync(path)&&!lstatSync(path).isDirectory())throw Error('组件目录不能是链接或文件。');
  }
  if(existsSync(dest)){
    if(sha(readFileSync(join(dest,'core.js')))!==coreHash||sha(readFileSync(join(dest,'framework.js')))!==frameworkHash)
      throw Error('已有不同文件，未覆盖。请先检查组件目录。');
    console.log('已安装相同版本的 Cubism，原有形象保持不变。');
  }else{
    mkdirSync(dirname(dest),{recursive:true});
    const target=mkdtempSync(join(dirname(dest),'.cubism-'));
    try{
      writeFileSync(join(target,'core.js'),core);
      writeFileSync(join(target,'framework.js'),code);
      for(const name of ['LICENSE.md','NOTICE.md','Core/LICENSE.md','Core/RedistributableFiles.txt','Framework/LICENSE.md'])
        writeFileSync(join(target,name.replace('/','-')),files[prefix+name]);
      renameSync(target,dest);
      console.log('已安装 Cubism 5 Web R6，未复制示例模型。');
    }catch(error){rmSync(target,{recursive:true,force:true});throw error;}
  }
}finally{rmSync(build,{recursive:true,force:true});}
