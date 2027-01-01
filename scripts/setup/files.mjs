import {spawn,spawnSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {copyFileSync,createReadStream,existsSync,lstatSync,mkdirSync,readFileSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import {basename,dirname,isAbsolute,join,relative,resolve,sep} from 'node:path';
import {projectRoot} from '../../platform/paths.mjs';
import {depot,downloadOrder,offlineHint,preferWorking,sourceMode} from './sources.mjs';
import {formatBytes,withProgress} from './progress.mjs';

function cleanEnv(env){
  const clean={};
  for(const [name,value] of Object.entries(env)){
    if(/^(?:ASTRA_(?!QQ_LOCAL$)|OPENAI_|QQ_|BILI|CLOUDFLARE_|TUNNEL_|HF_TOKEN|NODE_OPTIONS|NODE_PATH|PYTHONPATH|PYTHONHOME)|(?:API_KEY|SECRET|PASSWORD|ACCESS_TOKEN)$/i.test(name))continue;
    if(!/^(?:GH_TOKEN|GITHUB_TOKEN)$/i.test(name))clean[name]=value;
  }
  return clean;
}

// Launch directly, never via cmd.exe. In particular a pasted directory is data.
export function run(file,args,{cwd=projectRoot,env=process.env,quiet=false,label=basename(file),failurePrefix}={}){
  const stdio=quiet?'pipe':failurePrefix?['inherit','inherit','pipe']:'inherit';
  const result=spawnSync(file,args,{cwd,env:cleanEnv(env),windowsHide:true,stdio,encoding:'utf8'});
  if(result.error||result.status!==0){
    const detail=failurePrefix&&result.stderr?.split(/\r?\n/).findLast(s=>s.startsWith(failurePrefix))?.slice(failurePrefix.length);
    if(!detail&&result.stderr)console.error(result.stderr.trimEnd());
    const error=Error(detail||label+'未完成（'+(result.error?.code??result.status??'已中止')+'）');
    error.exitCode=result.status;
    throw error;
  }
  return result.stdout?.trim();
}

// Keep the console available for the progress line. Never print raw curl
// redirects (they can contain signed query parameters).
export function capture(file,args,{cwd=projectRoot}={}){
  return new Promise((resolve,reject)=>{
    const child=spawn(file,args,{cwd,env:cleanEnv(process.env),windowsHide:true,stdio:['ignore','pipe','pipe']});
    let out='',err='';
    child.stdout.setEncoding('utf8').on('data',s=>{out=(out+s).slice(-16384);});
    child.stderr.setEncoding('utf8').on('data',s=>{err=(err+s).slice(-16384);});
    child.once('error',reject);
    child.once('close',code=>resolve({code,out,err}));
  });
}

export const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
export function regular(file){
  try{const s=lstatSync(file);return s.isFile()&&s.nlink===1&&s.size>0;}catch{return false;}
}
export function ensureDir(dir){
  if(!existsSync(dir)){
    if(dirname(dir)!==dir)ensureDir(dirname(dir));
    mkdirSync(dir,{recursive:true});
  }
  if(!lstatSync(dir).isDirectory())throw Error('目录不可用或是链接，未写入 '+dir);
}
export function contained(root,name){
  const file=resolve(root,name),rel=relative(root,file);
  if(!rel||isAbsolute(rel)||rel==='..'||rel.startsWith('..'+sep)||
     name.includes('\\')||name.includes(':')||name.split('/').some(p=>!p||p==='.'||p==='..'))throw Error('文件路径无效');
  return file;
}
export function save(file,data,{replace=false}={}){
  const bytes=Buffer.from(data);
  ensureDir(dirname(file));
  if(existsSync(file)){
    // Python packages may contain deliberately empty __init__.py files.
    const stat=lstatSync(file);
    if(!stat.isFile()||stat.nlink!==1)throw Error('已有文件异常，未覆盖 '+file);
    if(readFileSync(file).equals(bytes))return false;
    if(!replace)throw Error('已有文件内容不同，请先检查并移走 '+file);
  }
  const tmp=file+'.'+randomUUID()+'.tmp';
  writeFileSync(tmp,bytes,{flag:'wx'});
  try{renameSync(tmp,file);}finally{if(existsSync(tmp))unlinkSync(tmp);}
  return true;
}
export async function matches(path,hash,size){
  if(!regular(path)||(size!==undefined&&lstatSync(path).size!==size))return false;
  const h=createHash('sha256');
  for await(const block of createReadStream(path))h.update(block);
  return h.digest('hex')===hash;
}
async function fetchPart(url,part,size,canSwitch){
  const curl=join(process.env.SystemRoot,'System32','curl.exe');
  if(!existsSync(curl))throw Error('找不到 Windows 自带的 curl.exe，请更新 Windows。');
  // Switch a slow source promptly. Keep the last route usable on slow links.
  const args=['-q','-fsSL','--proto','=https','--proto-redir','=https','--connect-timeout',canSwitch?'6':'10',
    '--speed-limit',canSwitch?'65536':'2048','--speed-time',canSwitch?'8':'20',
    '--max-time','7200','--retry',canSwitch?'0':'1',
    ...(size?['--max-filesize',String(size)]:[]),
    '-C','-','-o',part,'--write-out','%{http_code}\\n%{url_effective}',url];
  const {code,out}=await capture(curl,args);
  const [http,final]=out.trim().split(/\r?\n/);
  const host=URL.canParse(final)?new URL(final).host:'';
  const redirect=host&&host!==new URL(url).host?' → '+host:'';
  if(code!==0){
    const reason={5:'代理地址解析失败',6:'域名解析失败',7:'连接失败',18:'连接中断',22:'HTTP '+http,
      23:'文件写入失败，请检查磁盘空间和权限',28:'连接超时或传输过慢',33:'不支持续传',
      35:'TLS 连接失败',36:'无法续传',56:'接收数据失败',60:'证书校验失败',63:'文件超过预期大小'}[code];
    throw Object.assign(Error((reason||'下载失败')+'（curl '+(code??'已中断')+'）'+redirect),{exitCode:code});
  }
  return redirect;
}

// Never stream into a live file. Keep an interrupted transfer, discard a
// complete but invalid transfer, and refuse to replace unrelated local assets.
export async function download({url,file,hash,size,name=basename(file),batch},transfer=fetchPart,order=downloadOrder){
  const log=batch?()=>{}:console.log;
  if(!url.startsWith('https://')||!/^[a-f0-9]{64}$/.test(hash))throw Error('下载清单无效');
  ensureDir(dirname(file));
  if(existsSync(file)){
    if(await matches(file,hash,size)){
      if(name!==basename(file))log('  已校验缓存 · '+name);
      return file;
    }
    throw Error('已有文件校验失败，未覆盖。请移走后重试 '+file);
  }
  const part=file+'.part';
  if(existsSync(part)){
    const s=lstatSync(part);
    if(!s.isFile()||s.nlink!==1)throw Error('临时下载路径异常 '+part);
    if(await matches(part,hash,size)){renameSync(part,file);return file;}
    if(!size||s.size>=size)unlinkSync(part);
  }
  // An explicit local source (--asr-from etc.) is never sent to the network.
  const custom=transfer!==fetchPart&&order===downloadOrder;
  const offline=!custom&&sourceMode()==='offline';
  const pending=batch?undefined:setTimeout(()=>log('  正在选择下载源 · '+name+' …'),500);
  let sources;
  try{sources=offline||custom?[url]:[...await order(url)];}
  finally{clearTimeout(pending);}
  if(offline){
    const cached=join(depot,'files',hash);
    if(!regular(cached))throw Error(name+' · '+offlineHint);
    transfer=()=>copyFileSync(cached,part);
  }
  const local=offline||custom,errors=[];
  const received=()=>{try{return lstatSync(part).size;}catch{return 0;}};
  const originalCount=sources.length;
  for(const [index,address] of sources.entries()){
    const host=local?'':new URL(address).host;
    const canSwitch=!local&&index+1<sources.length;
    batch?.start(host,index);
    log('  '+(local?'读取 ':index?'换源下载 ':'下载 ')+name+(size?' · '+formatBytes(size):'')+(host?' · '+host:''));
    // A second host might not support ranges. If a partial prefix was
    // corrupt, retry that host from zero before giving up on it.
    const resume=!offline&&!custom&&regular(part);
    for(let attempt=0;attempt<2;attempt++){
      const initial=local?0:received();
      if(initial)log('  从 '+formatBytes(initial)+' 继续下载');
      if(attempt)log('  续传未成功，重新下载本文件');
      try{
        const work=()=>transfer(address,part,size,canSwitch);
        const redirect=local||batch?await work():await withProgress({total:size,initial},received,work);
        if(transfer===fetchPart&&redirect)log('  实际来源 '+host+redirect);
        if(size>100e6)log('  正在校验 '+name+' …');
        if(!await matches(part,hash,size)){
          if(regular(part))unlinkSync(part);
          throw Error('下载校验失败，已丢弃。'+(offline?offlineHint:''));
        }
      }catch(error){
        const detail=(host?host+' · ':'')+error.message;
        log('  '+detail);
        // Preserve valid prefixes across HTTP errors like 403 or 503.
        // Only reset a rejected range, or an oversized transfer.
        const badRange=resume&&[33,36].includes(error.exitCode);
        if(regular(part)&&(badRange||error.exitCode===63||size&&lstatSync(part).size>=size))unlinkSync(part);
        if(resume&&!attempt&&!regular(part))continue;
        // All mirrors may be slow, and the official host may be blocked.
        // Give one proven, slow path a final chance with relaxed limits.
        if(canSwitch&&sources.length===originalCount&&error.exitCode===28&&received()>initial)
          sources.push(address);
        batch?.failed(host,error);
        errors.push(detail);
        break;
      }
      renameSync(part,file);
      if(!offline&&!custom)preferWorking(url,address);
      return file;
    }
  }
  throw Error(name+' · '+(errors.join(' / ')||offlineHint));
}

// Extract only explicitly selected files from a verified archive.
export async function unpack(zip,pick){
  const {unzipSync}=await import('fflate');
  const content=unzipSync(readFileSync(zip),{filter:item=>!item.name.endsWith('/')&&!!pick(item.name)});
  if(!Object.keys(content).length)throw Error('安装包没有预期文件 '+basename(zip));
  for(const [source,bytes] of Object.entries(content))save(pick(source),bytes);
}
