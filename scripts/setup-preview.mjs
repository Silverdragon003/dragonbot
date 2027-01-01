// Optional desktop component. No downloaded DLLs enter the source tree.
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {readFileSync,writeFileSync,mkdirSync,existsSync,lstatSync} from 'node:fs';
import {unzipSync} from 'fflate';
import {localRoot} from '../platform/paths.mjs';
import {download} from './setup/files.mjs';

const version='1.0.4443.33';
const pack='microsoft.web.webview2';
const digest='a570cb0767db31c525040c4f889aa32cedbd71ff92d5fc2e0e98b85f9530d44b';
const files=new Map([
  ['lib/net462/Microsoft.Web.WebView2.Core.dll','Microsoft.Web.WebView2.Core.dll'],
  ['lib/net462/Microsoft.Web.WebView2.Wpf.dll','Microsoft.Web.WebView2.Wpf.dll'],
  ['runtimes/win-x64/native/WebView2Loader.dll','WebView2Loader.dll'],
  ['NOTICE.txt','NOTICE.txt'],['LICENSE.txt','LICENSE.txt']
]);
async function setup(){
  if(process.platform!=='win32'||process.arch!=='x64'||!process.env.LOCALAPPDATA)throw Error('需要 Windows x64');
  if(process.argv.length>4||process.argv.length>2&&!(process.argv[2]==='--package'&&process.argv[3]))
    throw Error('用法为 npm run setup:preview 或 npm run setup:preview -- --package 已下载的官方包.nupkg');
  const url='https://api.nuget.org/v3-flatcontainer/'+pack+'/'+version+'/'+pack+'.'+version+'.nupkg';
  let bytes;
  if(process.argv[3])bytes=readFileSync(process.argv[3]);
  else{
    console.log('准备 Microsoft WebView2 WPF '+version);
    const file=join(localRoot,'downloads',pack+'.'+version+'.nupkg');
    bytes=readFileSync(await download({url,file,hash:digest,size:9863386}));
  }
  if(createHash('sha256').update(bytes).digest('hex')!==digest)throw Error('安装包校验失败，已停止安装');
  const content=unzipSync(bytes,{filter:entry=>files.has(entry.name)});
  const dir=join(process.env.LOCALAPPDATA,'AstraQQ','components','webview2',version);
  mkdirSync(dir,{recursive:true});
  if(!lstatSync(dir).isDirectory())throw Error('组件目录无效');
  for(const [path,name] of files){
    const file=join(dir,name);
    if(existsSync(file)){
      if(!lstatSync(file).isFile()||!readFileSync(file).equals(content[path]))throw Error('已有文件校验失败，请先移走损坏的 '+name);
    }else writeFileSync(file,content[path],{flag:'wx'});
  }
  console.log('已校验并安装通话中心形象预览组件，重新打开通话中心即可。');
}
setup().catch(e=>{console.error(e.message);process.exitCode=1;});
