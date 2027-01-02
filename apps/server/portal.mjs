import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import QRCode from 'qrcode-terminal/vendor/QRCode/index.js';
import levels from 'qrcode-terminal/vendor/QRCode/QRErrorCorrectLevel.js';
import {projectRoot} from '../../platform/paths.mjs';
import {requireHttp} from './auth.mjs';
import {createManagementHttp} from './http.mjs';
import {createManagement} from './management.mjs';
import {createConnections} from './connections.mjs';
import {createSettings} from './settings.mjs';
import {openAvatarPreview} from '../call/avatar-studio.mjs';
import {fault} from './worker.mjs';

function webAssets(){
  const files={'/':['index.html','text/html; charset=utf-8'],'/app.js':['app.js','text/javascript; charset=utf-8'],
    '/app.css':['app.css','text/css; charset=utf-8'],'/icon.ico':['icon.ico','image/x-icon']};
  try{
    return new Map(Object.entries(files).map(([route,[file,type]])=>[
      route,{type,bytes:readFileSync(join(projectRoot,'apps','web','dist',file))}
    ]));
  }catch{throw fault('buildRequired');}
}
function qr(url){
  const code=new QRCode(-1,levels.M);
  code.addData(url);code.make();
  return code.modules.map(row=>row.map(v=>v?'1':'0').join(''));
}

// CLI, desktop and browser share this one gateway. The remote listener has
// its own sessions and never serves local-only capabilities. No sockets are
// opened until an explicit local action requests them.
export function createPortal(host,options={}){
  let local,phone,origin,listener,opening,closing,settings,management,assets;
  const base=()=>{
    if(closing)throw fault('closed');
    assets??=options.assets??webAssets();
    settings??=options.settings??createSettings(host);
    management??=createManagement(host,{settings,connections:options.connections??createConnections(host),devices});
    return {request:management.request,assets,events:host.events};
  };
  const remoteState=()=>({enabled:!!phone,...(phone?{origin,listener,devices:phone.devices()}:{devices:[]})});
  function grantsFor(body){
    for(const id of Object.keys(body.grants??{}))host.profiles.get(id);
    return {name:body.name,grants:body.grants};
  }
  function devices({method,path,body}){
    if(method==='GET'&&path==='/v1/devices')return remoteState();
    requireHttp(phone,'unavailable',409);
    if(method==='POST'&&path==='/v1/devices/pair'){
      const {url,expiresAt,id}=phone.pair();
      return {matrix:qr(url),expiresAt,id};
    }
    const match=/^\/v1\/devices\/([a-f0-9]{32})$/.exec(path);
    requireHttp(match&&body.confirm===true,'confirm',403);
    if(method==='PATCH')return phone.approve(match[1],grantsFor(body));
    if(method==='DELETE')return {revoked:phone.revoke(match[1])};
    throw fault('invalid');
  }
  async function remoteOn({confirm,origin:site,port}){
    if(confirm!==true||!Number.isSafeInteger(port)||port<1||port>65535)throw fault('confirm');
    if(phone||opening)throw fault('busy');
    const server=createManagementHttp({...base(),remote:{origin:site}});
    const work=server.listen({port});
    opening=work;
    try{
      listener=await work;
      if(closing)throw fault('closed');
      origin=site;phone=server;
      return remoteState();
    }catch(e){await server.close();throw e;}
    finally{opening=null;}
  }
  async function dispatch(body){
    if(closing)throw fault('closed');
    switch(body?.action){
      case 'panel-active':return {active:!!local&&(await local).panelActive(body.id)};
      case 'panel-close':return {closed:!!local&&(await local).panelClose(body.id)};
      case 'panel-open':
      case 'web':{
        if(!local){
          const server=createManagementHttp({...base(),portrait:(id,parentOrigin)=>{
            const profile=host.profiles.get(id);
            return openAvatarPreview(host.localRoot,profile.avatar,{parentOrigin});
          }});
          local=server.listen().then(()=>server,error=>{local=null;throw error;});
        }
        const listener=await local;
        return body.action==='panel-open'?listener.panel():{url:listener.ticket()};
      }
      case 'web-off':{
        const old=local;local=undefined;
        if(old)await (await old).close();
        return {enabled:false};
      }
      case 'remote-on':return remoteOn(body);
      case 'remote-off':{
        if(opening)throw fault('busy');
        const old=phone;phone=null;
        await old?.close();return remoteState();
      }
      case 'devices':return remoteState();
      case 'pair':if(phone)return phone.pair();break;
      case 'approve':if(phone&&body.confirm===true)return phone.approve(body.id,grantsFor(body));break;
      case 'revoke':if(phone)return {revoked:phone.revoke(body.id)};break;
      default:throw fault('invalid');
    }
    throw fault('unavailable');
  }
  async function shutdown(){
    if(opening)await opening.catch(()=>{});
    await Promise.allSettled([local?.then(server=>server.close()),phone?.close()]);
    await management?.close();
    await settings?.close?.();
  }
  return {dispatch,busy:()=>!!(opening||management?.busy()),close:()=>closing??=shutdown()};
}
