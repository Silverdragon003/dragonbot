import {BlockList,isIP} from 'node:net';
import {Agent,ProxyAgent} from 'undici';
import {HttpsProxyAgent} from 'https-proxy-agent';
import WebSocket from 'ws';
import {readProxy} from './proxy-settings.mjs';
import {resolveProxy} from './proxy.mjs';

// Only return fixed categories to chat, the call page and the desktop. A
// fetch failure often wraps the actual DNS, CONNECT or TLS error in cause.
export function networkFailure(error){
  let result;
  for(let e=error,i=0;e&&i<5;e=e.cause,i++){
    if(e.network==='timeout'||e.subscription==='timeout'||e.name==='TimeoutError'||
       [408,504].includes(e.http)||/^(?:ETIMEDOUT|ESOCKETTIMEDOUT|UND_ERR_\w+_TIMEOUT)$/.test(e.code)||
       /^Proxy response \((?:408|504)\) /.test(e.message)||
       /^(?:Opening handshake has timed out|Unexpected server response: (?:408|504)|timeout)$/i.test(e.message))return 'timeout';
    if(e.network==='connection'||e.subscription==='connection'||e.message==='fetch failed'||
       /^(?:ECONN\w+|ENOTFOUND|EAI_AGAIN|EPIPE|EHOSTUNREACH|ENETUNREACH|UND_ERR_(?:SOCKET|.*PROXY.*)|ERR_TLS_\w+)$/.test(e.code)||
       e.http===407)result='connection';
  }
  return result;
}
export function networkError(reason='connection'){
  return Object.assign(Error('model '+reason),{network:reason,code:reason==='timeout'?'ETIMEDOUT':'ECONNRESET'});
}

const unbracket=value=>value.replace(/^\[|\]$/g,'');
const loopback=new BlockList();
loopback.addSubnet('127.0.0.0',8);
loopback.addAddress('::1','ipv6');
function bypass(host,port,entries){
  const ip=isIP(host);
  for(const entry of entries.toLowerCase().split(/[,\s]+/)){
    if(!entry)continue;
    if(entry==='*')return true;
    if(entry.includes('/')){
      const [addr,bits]=entry.split('/');
      if(ip&&ip===isIP(addr)&&/^\d+$/.test(bits)&&+bits<=(ip===4?32:128)){
        const list=new BlockList(),type=ip===4?'ipv4':'ipv6';
        list.addSubnet(addr,+bits,type);
        if(list.check(host,type))return true;
      }
      continue;
    }
    const parts=/^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(entry);
    if(parts&&parts[2]!==port)continue;
    const rule=unbracket(parts?parts[1]:entry).replace(/^\*?\./,'').replace(/\.$/,'');
    if(host===rule||(!ip&&host.endsWith('.'+rule)))return true;
  }
  return false;
}

// Give every model request an explicit dispatcher, including direct requests.
// Never mutate the environment or the routes used by QQ, Bilibili or WebRTC.
const direct=new Agent(),pools=new Map();
function dispatcher(uri,token){
  if(!uri)return direct;
  const key=uri+'\n'+token;
  let agent=pools.get(key);
  if(!agent){
    agent=new ProxyAgent({uri,token});
    if(pools.size>=4){
      const [old,previous]=pools.entries().next().value;
      pools.delete(old);
      void previous.close().catch(()=>{});
    }
    pools.set(key,agent);
  }
  return agent;
}
function transport(source,uri,token){
  return {
    source,
    async fetch(url,options){
      options.signal?.throwIfAborted();
      try{return await fetch(url,{...options,dispatcher:dispatcher(uri,token)});}
      catch(error){
        options.signal?.throwIfAborted();
        const reason=networkFailure(error);
        if(reason)throw networkError(reason);
        throw error;
      }
    },
    socket(url,options){
      if(!uri)return new WebSocket(url,{...options,agent:false});
      // ws's own handshake timeout may not start until the agent has
      // finished CONNECT. Bound that wait too and release it on cancellation.
      const pending=new AbortController();
      const agent=new HttpsProxyAgent(uri,{signal:pending.signal,headers:token?{'Proxy-Authorization':token}:{}});
      const ws=new WebSocket(url,{...options,agent});
      const timer=setTimeout(()=>pending.abort(networkError('timeout')),options.handshakeTimeout);
      ws.once('open',()=>clearTimeout(timer));
      ws.once('close',()=>{clearTimeout(timer);pending.abort();});
      return ws;
    }
  };
}

export async function apiRoute(service,url,{proxy,env=process.env,system}={}){
  const target=new URL(url),host=unbracket(target.hostname).replace(/\.$/,'');
  const ip=isIP(host);
  if(host==='localhost'||host.endsWith('.localhost')||ip&&loopback.check(host,ip===4?'ipv4':'ipv6'))
    return transport('direct');
  const vars={};
  for(const [name,value] of Object.entries(env))if(/^(?:https?|all|no)_proxy$/i.test(name))vars[name]=value;
  const route=await resolveProxy(proxy??readProxy(),vars,system,service);
  const {HTTPS_PROXY,ALL_PROXY,HTTP_PROXY,NO_PROXY}=route.env;
  if(route.source==='off'||route.source==='unsupported')return transport(route.source);
  const secure=target.protocol!=='http:';
  const raw=secure?HTTPS_PROXY||ALL_PROXY||(route.source==='env'&&HTTP_PROXY):HTTP_PROXY||ALL_PROXY;
  if(!raw||bypass(host,target.port||(secure?'443':'80'),NO_PROXY))return transport('direct');
  try{
    const p=new URL(raw.includes('://')?raw:'http://'+raw);
    if(!['http:','https:'].includes(p.protocol)||p.pathname!=='/'||p.search||p.hash)throw Error();
    // Only inherited proxy variables may contain credentials. Keep them
    // out of URLs, agent diagnostics, the UI and destination headers.
    const auth=p.username||p.password?'Basic '+Buffer.from(
      decodeURIComponent(p.username)+':'+decodeURIComponent(p.password)).toString('base64'):undefined;
    return transport(route.source,p.origin,auth);
  }catch{throw networkError();}
}
export async function apiFetch(service,url,options){
  return (await apiRoute(service,url)).fetch(url,options);
}
