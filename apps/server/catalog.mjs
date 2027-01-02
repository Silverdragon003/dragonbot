import {execFile} from 'node:child_process';
import {isAbsolute,join} from 'node:path';
import {projectRoot} from '../../platform/paths.mjs';
import {modelId,endpointOf} from '../../providers/profile.mjs';
import {validWindow,subscriptionEfforts} from '../../providers/subscription/options.mjs';
import {codexHost} from '../../providers/subscription/codex.mjs';
import {defaultServices} from '../../providers/subscription/proxy.mjs';
import {readProxy} from '../../providers/subscription/proxy-settings.mjs';
import {looksSecret} from '../../core/memory/guards.mjs';
import {childEnvironment,fault} from './worker.mjs';

// Describe the next connection, never a login or reachability test. The
// management process need not share the worker's data root or environment.
// Keep destinations, proxy addresses and raw settings out of the response.
export function modelConnection(host){
  let subscription='invalid',proxy={mode:'invalid',services:[]};
  if(!isAbsolute(host.root??'')||!isAbsolute(host.localRoot??''))return {subscription,proxy};
  const env=childEnvironment(host);
  // A Windows child receives the first case-insensitive match in key order.
  if(process.platform==='win32'){
    const key=Object.keys(env).sort().find(k=>/^ASTRA_CODEX_ROUTE$/i.test(k));
    if(key)env.ASTRA_CODEX_ROUTE=env[key];
  }
  try{subscription=codexHost(env.ASTRA_QQ_LOCAL,env)?'ssh':'local';}catch{}
  try{
    const {mode,services=defaultServices}=readProxy(env.DRAGONBOT_MANAGED_ROOT);
    // Remote Codex runs on the selected SSH host, without local proxy settings.
    proxy={mode,services:mode==='off'?[]:Object.keys(defaultServices).filter(key=>
      services[key]&&(key!=='subscription'||subscription==='local'))};
  }catch{}
  return {subscription,proxy};
}

// Reuse the 2.x catalogue helper so CLI discovery, model filtering, per-host
// proxy selection, redirect policy and the network timeouts stay identical.
// Only the selected provider credential crosses a private stdin pipe.
export function lookupModels(options,request,signal){
  return new Promise((resolve,reject)=>{
    const cwd=join(projectRoot,'apps','server');
    const proc=execFile(process.execPath,[join(cwd,'companion-tools.mjs')],{
      cwd,env:childEnvironment(options),signal,windowsHide:true,timeout:25000,maxBuffer:2*1024*1024,encoding:'utf8'
    },(error,stdout)=>{
      if(error)return reject(fault('failed'));
      try{resolve(JSON.parse(stdout));}
      catch{reject(fault('format'));}
    });
    proc.stdin.on('error',()=>{});
    proc.stdin.end(JSON.stringify(request)+'\n');
  });
}

const reasons=new Set(['timeout','connection','auth','quota','permission','missing','limit','server','http',
  'endpoint','credential','empty','unsupported','size','format','login','model','failed']);
function projection(source,value,key){
  if(!value||value.error||value.ok===false){
    const reason=value?.error||value?.reason;
    throw fault(reasons.has(reason)?reason:'failed');
  }
  const entries=value.models??value.ids;
  if(!Array.isArray(entries))throw fault('format');
  const safe=v=>modelId(v)&&(!key||!v.includes(key));
  const models=[];
  // The OpenAI helper already sorts general chat models first. Count only
  // entries that actually pass the projection, without exposing raw metadata.
  const grouped=source==='api'&&Number.isSafeInteger(value.chatCount)&&value.chatCount>=0&&value.chatCount<=entries.length;
  let chatCount=0;
  for(const [index,entry] of entries.entries()){
    const id=typeof entry==='string'?entry:entry?.id;
    if(!safe(id))continue;
    const label=entry?.label;
    const item={id,label:typeof label==='string'&&/^[\p{L}\p{N} ._+()/-]{1,80}$/u.test(label)&&
      !looksSecret(label)&&(!key||!label.includes(key))?label:id};
    for(const f of ['isDefault','images'])if(typeof entry[f]==='boolean')item[f]=entry[f];
    for(const f of ['window','maxWindow'])if(validWindow(entry[f]))item[f]=entry[f];
    if(Array.isArray(entry.efforts))item.efforts=subscriptionEfforts.filter(e=>entry.efforts.includes(e));
    if(grouped&&index<value.chatCount)chatCount++;
    models.push(item);
  }
  if(!models.length)throw fault('empty');
  return {source,models,...(grouped?{chatCount}:{}),...(source==='subscription'?{
    realtime:value.realtime===true,defaultModel:safe(value.defaultModel)?value.defaultModel:''
  }:{})};
}

export async function catalog(host,id,params,lookup,signal){
  const {source,revision}=params;
  if(!['api','subscription','deepseek','custom'].includes(source)||
     Object.keys(params).some(k=>k!=='source'&&k!=='revision'))throw fault('invalid');
  const {profiles,root,localRoot,env}=host;
  const row=profiles.get(id);
  if(revision!==undefined&&row.revision!==revision)throw fault('conflict');
  let request;
  if(source==='subscription')request={action:'subscription'};
  else{
    // Never apply a saved key to an unsaved URL from a browser tab.
    const protocol=source==='api'?'openai':source==='custom'?row.customProtocol:'deepseek';
    let endpoint;
    try{endpoint=endpointOf(protocol,row.endpoint);}catch{throw fault('endpoint');}
    const credential=profiles.credentialsFor(id,source==='api'?'openai':source);
    if(!credential&&source!=='custom')throw fault('credential');
    request={action:'models',protocol,endpoint,credential};
  }
  let response;
  try{response=await lookup({root,localRoot,env},request,signal);}
  catch{throw fault('failed');}
  if(signal.aborted)throw fault('closed');
  if(profiles.get(id).revision!==row.revision)throw fault('conflict');
  return projection(source,response,request.credential);
}
