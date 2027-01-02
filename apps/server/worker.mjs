import {spawn} from 'node:child_process';
import {commandLimit,eventLimit,isResult,matchesResult,resultFor,validEvent,workerVersion} from '../../sdk/worker.mjs';
import {join,isAbsolute} from 'node:path';
import {existsSync} from 'node:fs';
import {projectRoot,localRoot as defaultLocal} from '../../platform/paths.mjs';

export const fault=code=>Object.assign(new Error(code),{code});
const startupErrors=new Set(['noKey','badVault','memoryError','invalidProfile','failed']);

export function childEnvironment({root,localRoot=defaultLocal,env=process.env}){
  if(!isAbsolute(root)||!isAbsolute(localRoot))throw fault('invalid');
  const result=Object.fromEntries(Object.entries(env).filter(([k])=>
    !/^(?:(?:OPENAI|DEEPSEEK|CODEX)_API_KEY|DRAGONBOT_.*|NODE_OPTIONS|NODE_DEBUG|NODE_INSPECT_RESUME_ON_START|ELECTRON_.*)$/i.test(k)));
  result.DRAGONBOT_MANAGED_ROOT=root;
  result.ASTRA_QQ_LOCAL=localRoot;
  const ffmpeg=join(localRoot,'bin',process.platform==='win32'?'ffmpeg.exe':'ffmpeg');
  if(existsSync(ffmpeg))result.ASTRA_FFMPEG=ffmpeg;
  if(process.versions.electron)result.ELECTRON_RUN_AS_NODE='1';
  return result;
}

function child(name,opts){
  const cwd=join(projectRoot,'apps','server');
  return spawn(process.execPath,[join(cwd,name)],{cwd,env:childEnvironment(opts),
    stdio:['pipe','pipe','ignore'],windowsHide:true});
}
function attach(proc){
  const done=Promise.withResolvers();
  proc.once('error',()=>{if(!proc.pid)done.resolve({unexpected:true});});
  proc.stdin.on('error',()=>{});
  proc.stdout.on('error',()=>{});
  proc.once('close',(code,signal)=>done.resolve({code,signal}));
  // Only a child created by this instance is ever terminated.
  function end(){
    proc.stdin.end();
    const timer=setTimeout(()=>{if(proc.exitCode===null&&proc.signalCode===null)proc.kill();},5000);
    timer.unref();
    return done.promise.finally(()=>clearTimeout(timer));
  }
  return {exit:done.promise,end};
}
export function launchSpeech(options,secret){
  const proc=child('speech-host.mjs',options);
  const lifecycle=attach(proc);
  proc.stdout.resume();
  proc.stdin.write(secret+'\n');
  return lifecycle;
}

// All privileged inputs and replies travel on inherited stdio. Never echo
// the initial packet, an unknown response or a child's exception message.
export function launchBridge(options,config,observe){
  const proc=child('bridge.mjs',options);
  const {exit,end}=attach(proc);
  const pending=new Map(),startup=Promise.withResolvers();
  let online=false,tail='',seq=0,closed=false;
  const deadline=setTimeout(()=>fail('startupTimeout'),options.startupTimeout??60000);
  const ready=startup.promise.finally(()=>clearTimeout(deadline));
  function fail(reason){
    if(closed)return;
    closed=true;
    startup.reject(fault(reason));
    void end();
  }
  function onPacket(packet){
    if(!validEvent(packet))return fail('protocol');
    if(!online&&startupErrors.has(packet.type))return fail(packet.type);
    if(packet.type==='workerReady'||config.scanOnly&&packet.type==='qr'){
      online=true;
      startup.resolve();
    }
    if(isResult(packet.type)){
      const op=pending.get(packet.request);
      if(!op)return; // A timed-out result belongs to its original request only.
      if(!matchesResult(op.expected,packet))return fail('protocol');
      pending.delete(packet.request);op.resolve(packet);
      return;
    }
    observe(packet);
  }
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data',chunk=>{
    if(closed)return;
    tail+=chunk;
    try{
      for(let i;(i=tail.indexOf('\n'))!==-1;){
        if(i>eventLimit)return fail('protocol');
        const row=tail.slice(0,i);tail=tail.slice(i+1);
        onPacket(JSON.parse(row));
        if(closed)return;
      }
      if(tail.length>eventLimit)fail('protocol');
    }catch{fail('protocol');}
  });
  exit.then(()=>{
    closed=true;
    startup.reject(fault('workerExit'));
    for(const it of pending.values())it.reject(fault('workerExit'));
    pending.clear();
  });
  function write(item){
    if(closed||!proc.stdin.writable)throw fault('offline');
    const line=JSON.stringify({...item,v:workerVersion});
    if(line.length>commandLimit||proc.stdin.writableLength>1e6)throw fault('oversize');
    proc.stdin.write(line+'\n');
  }
  async function request(item,timeout=12000,signal){
    if(!online||closed)throw fault('offline');
    if(pending.size>=32)throw fault('busy');
    const expected=resultFor(item?.type);
    if(!expected)throw fault('invalid');
    const request=++seq,op=Promise.withResolvers();
    const audition=item.type==='audition';
    if(audition&&signal?.aborted)throw fault('cancelled');
    function stop(reason){
      if(!pending.delete(request))return;
      // Only this child and this sequence may be interrupted. A cancellation
      // is a notification, never a new request competing with the original.
      if(audition)try{write({type:'audition',target:request,cancel:true});}catch{}
      op.reject(fault(reason));
    }
    const abort=()=>stop('cancelled');
    const timer=setTimeout(()=>stop('timeout'),timeout);
    pending.set(request,{...op,expected});
    if(audition)signal?.addEventListener('abort',abort,{once:true});
    try{
      write({...item,request});
      return await op.promise;
    }finally{
      pending.delete(request);clearTimeout(timer);
      if(audition)signal?.removeEventListener('abort',abort);
    }
  }
  try{write(config);}catch{fail('invalid');}
  return {pid:proc.pid,ready,exit,request,notify:write,end:()=>{closed=true;return end();}};
}
