import {createHmac,randomBytes} from 'node:crypto';
import {isAbsolute} from 'node:path';
import {normalizeProxy,defaultServices,resolveProxy} from '../../providers/subscription/proxy.mjs';
import {readProxy,saveProxy} from '../../providers/subscription/proxy-settings.mjs';
import {lookupModels,modelConnection} from './catalog.mjs';
import {requireHttp} from './auth.mjs';
import {childEnvironment} from './worker.mjs';

const sources=new Set(['system','env','manual','direct','off','unsupported','ssh']);
const errors=new Set(['connection','timeout','login','auth','unsupported','missing','invalid','limit','access','quota',
  'storage','service','permission','model','failed']);
const sourceOf=value=>sources.has(value)?value:'unsupported';
const key=randomBytes(32);
const revision=proxy=>createHmac('sha256',key).update(JSON.stringify(proxy)).digest('hex');
const full=p=>({...p,services:{...defaultServices,...p.services}});
function read(host){
  requireHttp(isAbsolute(host.root??'')&&isAbsolute(host.localRoot??''),'unavailable',409);
  try{return full(readProxy(host.root));}catch{requireHttp(false,'storage',409);}
}

// Only the explicit local editor may see a saved manual address. The model
// status summary never receives it, nor does either endpoint expose env vars.
export function createProxyEditor(host,probe=lookupModels){
  let pending;
  const stop=new AbortController();
  async function view(proxy){
    const {source}=await resolveProxy(proxy,childEnvironment(host));
    return {proxy,revision:revision(proxy),source:sourceOf(source),subscription:modelConnection(host).subscription};
  }
  async function request({method,path,session,query,match,body,signal}){
    requireHttp(!session.remote,'forbidden',403);
    requireHttp(!query.size);
    const test=path==='/v1/proxy/test';
    requireHttp(test?method==='POST':['GET','PUT'].includes(method),'method',405);
    const current=read(host);
    if(method==='GET')return view(current);
    requireHttp(match,'revision',428);
    requireHttp(match===revision(current),'conflict',412);
    requireHttp(body?.confirm===true,'confirm',403);
    requireHttp(body.proxy&&Object.keys(body).every(k=>k==='proxy'||k==='confirm'||test&&k==='target'));
    let proxy;
    try{proxy=full(normalizeProxy(body.proxy));}catch{requireHttp(false,'invalid');}
    if(!test){
      // Do not await anything between the compare and the atomic write.
      try{saveProxy(proxy,host.root);}catch{requireHttp(false,'storage',409);}
      return view(proxy);
    }
    requireHttp(!host.offline,'offline',409);
    requireHttp(!pending,'busy',409);
    requireHttp(['api','subscription'].includes(body.target));
    const abort=signal?AbortSignal.any([signal,stop.signal]):stop.signal;
    try{
      pending=probe(host,{action:'proxyTest',target:body.target,proxy},abort);
      const result=await pending;
      const source=sourceOf(result?.source);
      if(result?.ok===true&&Number.isSafeInteger(result.ms)&&result.ms>=0)return {ok:true,source,ms:result.ms};
      return {ok:false,source,reason:errors.has(result?.reason)?result.reason:'failed'};
    }catch{return {ok:false,reason:'failed'};}
    finally{pending=undefined;}
  }
  return {request,busy:()=>!!pending,async close(){stop.abort();await Promise.allSettled([pending]);}};
}
