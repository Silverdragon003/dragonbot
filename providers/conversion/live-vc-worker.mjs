import {spawn} from 'node:child_process';
import {existsSync,lstatSync,realpathSync} from 'node:fs';
import {delimiter,dirname,join,relative} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createInterface} from 'node:readline';
import {validRvcFile,voicePaths} from '../tts/voice-paths.mjs';
import {rvcCatalog,rvcSelection} from './rvc-settings.mjs';
import {executableFile,voicePython} from '../../platform/paths.mjs';

// Use the user's existing local RVC distribution. Its WebUI and audio
// devices are independent of this call-scoped inference process.
const home=voicePaths.rvcHome||'';
const runner=fileURLToPath(new URL('../../voice/live-vc.py',import.meta.url));
const sources=['infer/rtrvc.py','infer/hubert.py','infer/rmvpe.py','tools/cuda_graph.py'];
const assets=['assets/hubert_base/config.json','assets/hubert_base/pytorch_model.bin','assets/rmvpe/rmvpe.pt'];
const required=[runner,...[...sources,...assets].map(f=>join(home,f))];

// Only the explicitly configured POSIX project can supply Python modules.
// Do not load code through redirected or shared-writable project directories.
function trustedProject(){
  if(process.platform==='win32')return true;
  try{
    const owned=st=>(st.uid===process.getuid()||st.uid===0)&&!(st.mode&0o022);
    return !relative(home,realpathSync(home))&&[home,join(home,'infer'),join(home,'tools')].every(dir=>{
      const st=lstatSync(dir);
      return st.isDirectory()&&owned(st);
    })&&sources.every(file=>{
      const st=lstatSync(join(home,file));
      return st.isFile()&&owned(st);
    });
  }catch{return false;}
}
const fallback=()=>rvcSelection(null,rvcCatalog());
function present(dir,file,ext){
  if(!validRvcFile(file,ext))return false;
  const asset=join(home,'assets',dir,file);
  try{
    const stat=lstatSync(asset);
    return stat.isFile()&&stat.nlink===1&&stat.size>0&&!relative(asset,realpathSync(asset));
  }catch{return false;}
}
function converter(selection){
  if(!home||!selection||!trustedProject()||!required.every(name=>existsSync(name)))return;
  const exe=voicePython(home,{rvc:true});
  const {weights,index,rate,pitch}=selection;
  if(Number.isInteger(pitch)&&Math.abs(pitch)<=24&&Number.isInteger(rate)&&rate>=0&&rate<=100&&
    present('weights',weights,'.pth')&&(!rate||present('indices',index,'.index'))&&executableFile(exe))return exe;
}
export function canConvert(selection=fallback()){return !!converter(selection);}

function env(exe){
  const minimal={};
  for(const [name,value] of Object.entries(process.env)){
    if(/^(localappdata|appdata|userprofile|windir|systemroot|systemdrive|homedrive|homepath|temp|tmp|comspec|processor_architecture|number_of_processors|pathext|path|programdata|programfiles(\(x86\))?|commonprogramfiles|public|os|lang|cuda_path|cuda_visible_devices)$/i.test(name))minimal[name]=value;
  }
  const pathKey=process.platform==='win32'?(Object.keys(minimal).find(k=>k.toLowerCase()==='path')||'Path'):'PATH';
  minimal[pathKey]=[dirname(exe),minimal[pathKey]].filter(Boolean).join(delimiter);
  if(process.platform!=='win32')minimal.ASTRA_RVC_PROJECT=home;
  return {...minimal,HF_HUB_OFFLINE:'1',TRANSFORMERS_OFFLINE:'1',HF_HUB_DISABLE_TELEMETRY:'1',
    TORCH_FORCE_WEIGHTS_ONLY_LOAD:'1',GRADIO_ANALYTICS_ENABLED:'False',USE_TF:'0',USE_FLAX:'0',
    OMP_NUM_THREADS:'3',MKL_NUM_THREADS:'3',OPENBLAS_NUM_THREADS:'1'};
}

// Call-scoped, pipe only. There is no listening port in Python and no credentials.
export function openConverter({signal,selection=fallback(),preview=false}={}){
  const exe=!signal?.aborted&&converter(selection);
  if(!exe)throw Error('converter missing');
  const {weights,index:indexFile,rate,pitch}=selection;
  const args=['-I','-B','-X','utf8','-u',runner,weights,String(pitch),String(rate)];
  if(rate)args.push(indexFile);
  const proc=spawn(exe,args,{cwd:home,windowsHide:true,
    env:env(exe),stdio:['pipe','pipe','ignore']});
  const lines=createInterface({input:proc.stdout,terminal:false});
  let timer,closed=false,warm=false,resolve,reject,index=0,onData,onFail,pendingBytes=0;
  const pending=new Map(),queue=[];
  let release,playUntil=0;
  // Usually five 40 ms frames arrive per RVC block. Pace bursts after
  // network jitter, and drop all unsent audio when the call is closed.
  function pump(){
    release=undefined;
    if(closed)return;
    const now=performance.now();
    playUntil=Math.max(now,playUntil);
    while(queue.length&&playUntil<now+200){
      playUntil+=40;
      const {pcm,original}=queue.shift();
      onData?.(pcm,original);
    }
    if(queue.length)release=setTimeout(pump,Math.max(1,playUntil-now-180));
  }
  function enqueue(pcm,original=false){
    if(closed)return false;
    // A bounded desktop audition is assembled before playback. Its own
    // feeder limits the number of pending frames; no real-time pacing.
    if(preview){onData?.(pcm,original);return !closed;}
    if(queue.length>=100){failure();return false}
    queue.push({pcm,original});
    if(!release)pump();
    return !closed;
  }
  const ready=new Promise((ok,fail)=>{resolve=ok;reject=fail});
  ready.catch(()=>{});
  function close(){
    if(closed)return;
    closed=true;clearTimeout(timer);clearTimeout(release);queue.length=0;signal?.removeEventListener('abort',close);
    reject(Error('converter closed'));pending.clear();onData=onFail=undefined;
    lines.close();proc.stdin.destroy();
    if(proc.exitCode===null)try{proc.kill()}catch{}
  }
  function failure(){const fn=onFail;close();fn?.()}
  function watchdog(ms){clearTimeout(timer);timer=setTimeout(failure,ms);timer.unref()}
  for(const pipe of [proc,proc.stdout,proc.stdin])pipe.once('error',failure);
  proc.once('exit',failure);
  signal?.addEventListener('abort',close,{once:true});
  watchdog(72500);
  lines.on('line',line=>{
    if(closed)return;
    if(line.length>6000)return failure();
    let m;try{m=JSON.parse(line)}catch{return failure()}
    if(!warm&&m?.type==='ready'&&m.hz===48000){
      if(m.rate!==rate||m.pitch!==pitch||!Number.isSafeInteger(m.vectors)||(rate?m.vectors<8:m.vectors!==0))return failure();
      warm=true;clearTimeout(timer);resolve({accelerated:true});return;
    }
    if(!pending.size||!warm)return failure();
    if(m?.type==='frame'&&typeof m.pcm==='string'&&m.pcm.length===5120)return enqueue(m.pcm);
    if(m?.type!=='done'||!pending.has(m.i))return failure();
    const task=pending.get(m.i);
    pendingBytes-=task.bytes;pending.delete(m.i);
    if(!pending.size)clearTimeout(timer);else watchdog(3500);
    for(const pcm of task.after??[])if(!enqueue(pcm,true))return;
  });
  return {ready,close,get closed(){return closed},
    listen(receive,lost){
      if(!warm||closed||onData)throw Error('converter unavailable');
      onData=receive;onFail=lost;
    },
    feed(bytes,reset=false,final=false,original=false){
      if(closed||!warm||!onData)return false;
      // Never build a long delayed queue if GPU work stalls.
      if(!bytes.length||bytes.length%480!==0||bytes.length>5760||pendingBytes+bytes.length>48000*3){failure();return false}
      if(original){
        // Pass the exact 24 kHz input through the same clock, without sending
        // it to Python. A pending RVC tail must play before these samples.
        if(bytes.length!==1920){failure();return false}
        const pcm=bytes.toString('base64'),task=pending.get(index);
        if(!task)return enqueue(pcm,true);
        (task.after??=[]).push(pcm);
        task.bytes+=bytes.length;pendingBytes+=bytes.length;
        return true;
      }
      const i=++index;
      if(!pending.size)watchdog(3500);
      pending.set(i,{bytes:bytes.length});pendingBytes+=bytes.length;
      try{proc.stdin.write(JSON.stringify({i,reset,final,pcm:bytes.toString('base64')})+'\n');return true}
      catch{failure();return false}
    }};
}
