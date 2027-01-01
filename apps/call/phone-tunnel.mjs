import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {openPrivateJson} from '../../platform/storage/vault.mjs';

export const phonePort=5201;
export const desktopPort=5200;
const reserved=/(?:^|\.)(?:localhost|local|lan|internal|intranet|home|home\.arpa|invalid|onion|test|trycloudflare\.com)$/;
const dns=/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/;

// Accept a DNS name or its HTTPS origin. Do not parse paths, credentials,
// IP literals, user-controlled ports or redirects as a public call site.
export function phoneOrigin(value){
  if(typeof value!=='string'||value.length>270||/[^\x20-\x7e]/.test(value))return '';
  const host=value.trim().toLowerCase().replace(/^https:\/\//,'').replace(/\/$/,'');
  if(host.length>253||!dns.test(host)||reserved.test(host))return '';
  try{
    const origin='https://'+host;
    return new URL(origin).origin===origin?origin:'';
  }catch{return '';}
}
function validPort(port){
  return Number.isInteger(port)&&port>=1024&&port<=65535&&port!==desktopPort;
}
// The dashboard's connector token is a standard base64 JSON envelope.
// Reject pasted installation commands and unrelated provider credentials.
export function validTunnelToken(token){
  if(typeof token!=='string'||token.length>4096||!token.length||token.length%4!==0||
      !/^[a-zA-Z0-9+/]+={0,2}$/.test(token))return false;
  try{
    const {a,s,t}=JSON.parse(Buffer.from(token,'base64').toString('utf8'));
    return typeof a==='string'&&!!a&&typeof s==='string'&&/^[a-zA-Z0-9+/]+={0,2}$/.test(s)&&
      typeof t==='string'&&/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(t);
  }catch{return false;}
}
export function validFixedRoute(fixed){
  return !!fixed?.origin&&phoneOrigin(fixed.origin)===fixed.origin&&validPort(fixed.port)&&
    (fixed.external===true||fixed.external===false&&validTunnelToken(fixed.token));
}

const empty=()=>({version:1,mode:'quick',fixed:null});
function validSettings(data){
  return data?.version===1&&['quick','fixed'].includes(data.mode)&&
    (data.fixed===null?data.mode==='quick':validFixedRoute(data.fixed));
}
export function openPhoneSettings(folder,key,app){
  if(!app)throw Error('phone identity');
  const id=createHash('sha256').update(JSON.stringify(['phone-tunnel-v1',String(app)])).digest();
  const file=join(folder,'phone-tunnel-'+id.toString('hex')+'.enc');
  const vault=openPrivateJson(file,key,id,validSettings);
  const load=()=>vault.load()??empty();
  // This projection alone is sent to the local settings window. The
  // connector credential never returns through stdout, even on errors.
  function menu(){
    try{
      const {mode,fixed}=load();
      return {mode,hostname:fixed?.origin.slice(8)??'',port:fixed?.port??phonePort,
        external:!!fixed?.external,hasToken:!!fixed?.token};
    }catch{return {mode:'unavailable',port:phonePort};}
  }
  function route(){
    const {mode,fixed}=load();
    if(mode==='quick')return null;
    const {origin,port,external,token}=fixed;
    return {origin,port,external,...(external?{}:{token})};
  }
  function save(input){
    try{
      if(input.action==='clear'){vault.save(empty());return 'ok';}
      if(input.action!=='save'||!['quick','fixed'].includes(input.mode))return 'invalid';
      const state=load();
      if(input.mode==='fixed'){
        const origin=phoneOrigin(input.hostname);
        if(!origin)return 'hostname';
        if(!validPort(input.port))return 'port';
        if(typeof input.external!=='boolean'||typeof input.token!=='string')return 'invalid';
        const token=(!input.external&&input.token.trim())||state.fixed?.token||'';
        if(!input.external&&!validTunnelToken(token))return 'token';
        state.fixed={origin,port:input.port,external:input.external,token};
      }
      state.mode=input.mode;
      vault.save(state);
      return 'ok';
    }catch{return 'storage';}
  }
  return {menu,route,save};
}

// The panel owns a separate command channel for this setting. No profile
// fields, not even the hostname, need to enter the chat or general status.
export function phoneControl({settings,probe,busy,notify}){
  let checking;
  const send=result=>notify({result,...settings.menu()});
  function cancel(){checking?.abort();}
  function route(){
    if(checking)throw Object.assign(Error('checking'),{code:'testing'});
    return settings.route();
  }
  async function handle(item){
    if(item.action==='cancel'){cancel();return;}
    if(checking)return;
    if(item.action==='read')return send('ready');
    if(item.action!=='test'){
      const result=settings.save(item);
      return send(result==='ok'?(item.action==='clear'?'cleared':'saved'):result);
    }
    if(busy())return send('busy');
    let fixed;
    try{fixed=settings.route();}catch{return send('storage');}
    if(!fixed)return send('invalid');
    const controller=checking=new AbortController();
    send('connecting');
    try{
      const result=await probe(fixed,controller.signal,{progress:()=>send('verifying')});
      send(controller.signal.aborted?'cancelled':result);
    }catch{send('connector');}
    finally{checking=null;}
  }
  return {route,handle,cancel};
}
