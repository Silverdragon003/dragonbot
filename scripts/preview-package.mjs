// Preview artifacts are deliberately separate from Windows source releases.
// The Docker build context is a fresh directory, never a copy of the checkout.
import {createHash} from 'node:crypto';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {unzipSync,zipSync} from 'fflate';
import {collect} from './source.mjs';
import {projectRoot} from '../platform/paths.mjs';

const version='3.0.0-dev';
const supported=new Set(['core','server','desktop','container']);
const panel=['app.js','app.css','index.html','icon.ico'];
const format=value=>Buffer.from(JSON.stringify(value,null,2)+'\n');
const digest=data=>createHash('sha256').update(data).digest('hex');
const write=(dir,file,bytes)=>{
  mkdirSync(dirname(join(dir,file)),{recursive:true});
  writeFileSync(join(dir,file),bytes,{flag:'wx',mode:0o644});
};
const shared=new Set(['LICENSE','config.example.json','scripts/dragonbot.mjs','scripts/check-headless.mjs',
  'docs/3.0-Core.md','scripts/check-core.mjs','docs/THIRD_PARTY_NOTICES.md','docs/3.0-后台与切换.md','docs/3.0-Web管理.md','docs/3.0-跨平台.md']);
const desktopFiles=new Set(['scripts/desktop.mjs','scripts/call-fixture.mjs','scripts/call-timing-fixture.mjs','scripts/check-desktop.mjs',
  'scripts/check-desktop-media.mjs','docs/3.0-桌面预览.md']);
function selected(path,kind){
  if(kind==='container'&&path.endsWith('.ps1'))return false;
  if(/^(apps\/(?:call|server)|assets|core|platform|plugins|prompts|providers|sdk|skills|src|voice)\//.test(path)||shared.has(path))return true;
  if(kind!=='container'&&path==='desktop/shortcuts.ps1')return true;
  return kind==='desktop'&&(path.startsWith('apps/desktop/')||desktopFiles.has(path));
}

function fingerprint(files,kind){
  files.set('preview.json',format({version,kind,protocol:1,files:Object.fromEntries(
    [...files].map(([path,bytes])=>[path,digest(bytes)]).sort(([a],[b])=>a<b?-1:1))}));
  return files;
}

// An independent library distribution. No management UI build, bridge,
// credential handling, platform files or inference weights.
function corePayload(source){
  const files=new Map();
  for(const [file,bytes] of source){
    if(/^core\/(?:package\.json|[\w/-]+\.(?:mjs|d\.mts))$/.test(file))files.set(file,bytes);
  }
  for(const file of ['LICENSE','scripts/check-core.mjs','sdk/example.mjs',
    'sdk/audio/index.mjs','sdk/audio/index.d.mts','sdk/audio/testing.mjs','sdk/audio/testing.d.mts']){
    files.set(file,source.get(file));
  }
  for(const file of ['core/index.mjs','core/index.d.mts','core/package.json','docs/3.0-Core.md',...files.keys()]){
    if(!source.get(file)?.length)throw Error('核心包缺少 '+file);
  }
  const meta=JSON.parse(files.get('core/package.json'));
  if(meta.version!==version||meta.name!=='@dragonbot/core'||meta.dependencies||meta.scripts)
    throw Error('请检查核心包的版本和依赖');
  files.set('README.md',Buffer.from(source.get('docs/3.0-Core.md').toString('utf8').replaceAll('](../','](')));
  return fingerprint(files,'core');
}

export function payload(kind,source,assets){
  if(!supported.has(kind))throw Error('请选择 core、server、desktop 或 container。');
  if(kind==='core')return corePayload(source);
  const files=new Map([...source].filter(([path])=>selected(path,kind)));
  for(const path of panel){
    if(!assets.get(path)?.length)throw Error('缺少管理页面文件 '+path);
    files.set('apps/web/dist/'+path,assets.get(path));
  }
  for(const file of ['scripts/dragonbot.mjs','scripts/check-headless.mjs','apps/server/bridge.mjs','core/index.mjs',
    'assets/voices/iro.wav','assets/voices/whale.wav','docs/THIRD_PARTY_NOTICES.md','docs/3.0-跨平台.md',
    ...(kind==='desktop'?['apps/desktop/main.mjs','apps/desktop/package-lock.json']:[])]){
    if(!files.has(file))throw Error('预览包缺少 '+file);
  }
  // Keep the license text intact. The Windows installer isn't in a preview,
  // so mark the four source-only references instead of emitting dead links.
  const notices='docs/THIRD_PARTY_NOTICES.md';
  files.set(notices,Buffer.from(files.get(notices).toString('utf8').replace(
    /\[([^\]]+)\]\((可选组件\.md|\.\.\/scripts\/setup\/(?:models\.json|asr-lock\.json|tts\.mjs))(?:#[^)]*)?\)/g,
    (_,label,path)=>label+'（完整源码 `'+(path.startsWith('../')?path.slice(3):'docs/'+path)+'`）'
  )));
  const meta=JSON.parse(source.get('package.json')),lock=JSON.parse(source.get('package-lock.json'));
  const identity={name:'dragonbot-'+kind,version,engines:{node:'>=22.13'}};
  Object.assign(meta,identity,{description:'DragonBot 3.0 · '+kind,scripts:{
    start:kind==='desktop'?'node scripts/desktop.mjs':'node scripts/dragonbot.mjs start',
    check:'node scripts/check-headless.mjs'
  }});
  Object.assign(lock,{name:identity.name,version});
  Object.assign(lock.packages[''],identity);
  files.set('package.json',format(meta));
  files.set('package-lock.json',format(lock));
  if(kind!=='container'){
    const steps=['# DragonBot 3.0 · '+(kind==='desktop'?'桌面预览':'后台预览'),'',
      '建议使用 Node.js 24。管理页已经构建好。在本目录执行以下命令安装依赖并用临时档案自检。','',
      '    npm ci --ignore-scripts','    node scripts/check-headless.mjs','',
      'Windows 使用当前用户加密。Linux 和 macOS 首次启动前，请先按[跨平台说明](docs/3.0-跨平台.md)配置档案外的主密钥。',''];
    if(kind==='desktop')steps.push('继续安装桌面运行库，在独立档案里打开面板。','',
      '    npm ci --prefix apps/desktop --ignore-scripts','    npm run runtime --prefix apps/desktop',
      '    node scripts/desktop.mjs','','[桌面操作](docs/3.0-桌面预览.md)','');
    if(kind==='server')steps.push('在 Windows PowerShell 中，第一次用下面两行启动后台。','',
      "    $book = Join-Path $env:LOCALAPPDATA 'DragonBot-Preview'",
      '    node scripts/dragonbot.mjs start --root $book','',
      '另开一个终端，重复设置 `$book`，执行 `node scripts/dragonbot.mjs web --root $book`。在本机打开一次性链接。','');
    steps.push('[后台说明](docs/3.0-后台与切换.md) · [Web 管理](docs/3.0-Web管理.md) · [Linux 和 macOS](docs/3.0-跨平台.md)。本包可以跳过源码构建步骤。','',
      '本预览包不含个人档案、模型权重、Electron 二进制或 2.x 安装器。原有档案的正式切换和回退请使用完整开发源码。','');
    files.set('README.md',Buffer.from(steps.join('\n')));
  }
  return fingerprint(files,kind);
}

async function compile(source){
  // Rebuild from the reviewed input files. Never trust a stale or locally
  // edited dist, a developer's private theme, or a runtime npm cache.
  const temp=mkdtempSync(join(realpathSync.native(tmpdir()),'db3-web-build-'));
  try{
    for(const [path,bytes] of source){
      if(path.startsWith('apps/web/')||path==='assets/astra.ico')write(temp,path,bytes);
    }
    const {buildManagement}=await import('../apps/web/build.mjs');
    await buildManagement(join(temp,'out'),join(temp,'apps/web'));
    return new Map(panel.map(name=>[name,readFileSync(join(temp,'out',name))]));
  }finally{rmSync(temp,{recursive:true,force:true,maxRetries:5});}
}
// Read back the produced archive. Always derive extraction paths from the
// reviewed payload, never from an archive entry or an unchecked filename.
export function checkArchive(zipped,name,files,extract){
  const seen=new Set();
  const data=unzipSync(zipped,{filter:entry=>{
    if(!entry.name.startsWith(name+'/')||seen.has(entry.name))throw Error('预览包路径异常');
    const path=entry.name.slice(name.length+1);
    if(files.get(path)?.length!==entry.originalSize)throw Error('预览包文件或体积不匹配');
    seen.add(entry.name);
    return true;
  }});
  if(seen.size!==files.size)throw Error('预览包文件不完整');
  for(const [file,source] of files){
    const bytes=data[name+'/'+file];
    if(!bytes||!Buffer.from(source).equals(bytes))throw Error('预览包回读不一致');
    if(extract)write(extract,file,bytes);
  }
}
export async function buildPreview(kind,output,{extract=false}={}){
  if(!supported.has(kind)||kind==='container'&&extract)throw Error('用法：node scripts/preview-package.mjs core|server|desktop|container [全新的输出目录] [--extract]');
  const source=collect(),files=payload(kind,source,kind==='core'?undefined:await compile(source));
  const name='DragonBot-'+version+'-'+kind;
  const dir=output?resolve(output):join(projectRoot,'dist',name);
  mkdirSync(dirname(dir),{recursive:true});
  // Never merge with a pre-existing folder or follow user-selected symlinks.
  mkdirSync(dir,{mode:0o700});
  if(kind==='container'){
    for(const [path,data] of files)write(dir,'payload/'+path,data);
    write(dir,'Dockerfile',source.get('scripts/container/Dockerfile'));
    write(dir,'.dockerignore','**\n!Dockerfile\n'+[...files.keys()].map(f=>'!payload/'+f).join('\n')+'\n');
  }else{
    const zipped=zipSync(Object.fromEntries([...files].map(([path,data])=>[name+'/'+path,data])),
      {level:6,mtime:new Date(2020,0,1)});
    write(dir,name+'.zip',zipped);
    write(dir,name+'.zip.sha256',digest(zipped)+'  '+name+'.zip\n');
    const archive=readFileSync(join(dir,name+'.zip'));
    if(digest(archive)!==digest(zipped))throw Error('预览包校验失败');
    if(extract)mkdirSync(join(dir,name),{mode:0o700});
    checkArchive(archive,name,files,extract?join(dir,name):undefined);
  }
  return {kind,dir,files:files.size};
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  const params=process.argv.slice(2);
  const extract=params.at(-1)==='--extract';
  if(extract)params.pop();
  if(params.length>2||params[1]?.startsWith('--'))throw Error('输出目录只能指定一次。');
  const result=await buildPreview(params[0],params[1],{extract});
  console.log('已准备 '+result.files+' 个文件，见 '+result.dir);
}
