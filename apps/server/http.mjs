import {createServer} from 'node:http';
import {createSessions,profileId,requireHttp} from './auth.mjs';

const methods=new Set(['GET','POST','PATCH','PUT','DELETE']);
const phases=new Set(['starting','running','retry','paused','error','stopped']);
const limits={ticket:1024,body:8*1024*1024,voice:44*1024*1024,phone:256*1024,history:128};
const etagPattern=/^[a-zA-Z0-9_.:@/+=-]{1,256}$/;
const policy=["default-src 'none'","script-src 'self'","style-src 'self'","img-src 'self' data:",
  "media-src blob:","font-src 'self'","connect-src 'self'","frame-ancestors 'none'","base-uri 'none'","form-action 'none'"].join('; ');
const headers={
  'Cache-Control':'no-store','Content-Security-Policy':policy,'X-Content-Type-Options':'nosniff',
  'X-Frame-Options':'DENY','Cross-Origin-Opener-Policy':'same-origin','Cross-Origin-Resource-Policy':'same-origin',
  'Referrer-Policy':'no-referrer','Permissions-Policy':'camera=(), microphone=(), display-capture=(), geolocation=()'
};
function remoteSite(remote){
  if(remote==null)return null;
  let site;
  try{site=new URL(remote.origin);}catch{requireHttp(false,'origin');}
  requireHttp(site.protocol==='https:'&&[site.origin,site.origin+'/'].includes(remote.origin),'origin');
  return site;
}
function route(req,site,remote){
  const {headers:h,headersDistinct:all,method,url}=req;
  requireHttp(req.socket.remoteAddress==='127.0.0.1'&&h.host===site.host,'host',403);
  for(const key of ['host','origin','x-forwarded-proto','x-forwarded-host','x-csrf-token',
    'if-match','last-event-id','content-type','sec-fetch-site'])requireHttp(!all[key]||all[key].length===1);
  // Fixed TLS proxy contract: preserve the external Host and replace
  // X-Forwarded-Proto. Never derive the accepted origin from client headers.
  if(remote){
    requireHttp(h['x-forwarded-proto']==='https'&&h.forwarded===undefined&&
      (h['x-forwarded-host']===undefined||h['x-forwarded-host']===site.host),'proxy',403);
  }else requireHttp(!Object.keys(h).some(key=>key==='forwarded'||key.startsWith('x-forwarded-')),'proxy',403);
  requireHttp(methods.has(method),'method',405);
  requireHttp(h.origin===site.origin||method==='GET'&&h.origin===undefined,'origin',403);
  const cut=url.indexOf('?'),path=cut<0?url:url.slice(0,cut);
  requireHttp(/^\/[a-zA-Z0-9_./~-]*$/.test(path)&&!path.includes('//')&&!path.split('/').some(s=>s==='.'||s==='..'));
  const query=new URLSearchParams(cut<0?'':url.slice(cut+1));
  requireHttp(!query.has('token'));
  if(path.startsWith('/v1/'))requireHttp(!h['sec-fetch-site']||['same-origin','none'].includes(h['sec-fetch-site']),'origin',403);
  if(method==='GET')requireHttp(h['transfer-encoding']===undefined&&!Number(h['content-length']));
  return {path,query};
}
async function jsonBody(req,max){
  const h=req.headers;
  requireHttp(Number(h['content-length']??0)<=max,'oversize',413);
  if(!Number(h['content-length'])&&!h['transfer-encoding'])return {};
  requireHttp(!h['content-encoding']&&/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(h['content-type']??''),
    'contentType',415);
  const chunks=[];
  let size=0;
  for await(const chunk of req.iterator({destroyOnReturn:false})){
    size+=chunk.length;
    requireHttp(size<=max,'oversize',413);
    chunks.push(chunk);
  }
  let body;
  try{body=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));}
  catch{requireHttp(false,'invalid');}
  requireHttp(body&&typeof body==='object'&&!Array.isArray(body));
  return body;
}
function json(res,data,status=200,etag){
  if(res.destroyed||res.writableEnded)return;
  if(etag!==undefined){
    requireHttp(typeof etag==='string'&&etagPattern.test(etag),'internal',500);
    res.setHeader('ETag','"'+etag+'"');
  }
  res.setHeader('Content-Type','application/json; charset=utf-8');
  res.statusCode=status;
  res.end(status===204?undefined:JSON.stringify(data??null));
}
function fail(req,res,error){
  if(res.destroyed||res.writableEnded)return;
  if(res.headersSent){res.end();return;}
  if(!req.complete){res.setHeader('Connection','close');req.resume();}
  const status=Number.isInteger(error?.status)&&error.status>=400&&error.status<=599?error.status:500;
  const code=typeof error?.code==='string'&&/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(error.code)?error.code:'internal';
  json(res,{error:code},status);
}
function frame(seq,data){
  return 'id: '+seq+'\ndata: '+JSON.stringify(data)+'\n\n';
}
function send(stream,text){
  if(!stream.destroyed&&!stream.writableEnded&&!stream.write(text))stream.end();
}
// Each session has its own cursor. A phone cannot infer the existence or
// activity of an unshared companion from gaps in a global sequence.
function publish(auth,remote,event){
  if(!['state','profile'].includes(event?.type)||!profileId(event.id))return;
  const {type,id,phase,run}=event;
  const clean={type,id};
  if(phases.has(phase))clean.phase=phase;
  if(typeof run==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(run))clean.run=run;
  for(const row of auth.active()){
    if(remote&&!row.grants[id]?.includes('read'))continue;
    const text=frame(++row.seq,clean);
    row.history.push({seq:row.seq,text});
    if(row.history.length>limits.history)row.history.shift();
    for(const stream of row.streams)send(stream,text);
  }
}
function subscribe(req,res,row){
  requireHttp(row.streams.size<4,'busy',429);
  const last=req.headers['last-event-id'];
  requireHttp(last===undefined||/^\d{1,16}$/.test(last));
  const cursor=Number(last);
  res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','X-Accel-Buffering':'no'});
  row.streams.add(res);
  const stop=()=>{if(!res.writableEnded&&!res.destroyed)res.end(frame(row.seq,{type:'expired'}));};
  row.controller.signal.addEventListener('abort',stop,{once:true});
  res.once('close',()=>{
    row.controller.signal.removeEventListener('abort',stop);
    row.streams.delete(res);
  });
  send(res,': connected\n\n');
  if(last===undefined)return;
  if(cursor>row.seq||cursor<row.seq-row.history.length)send(res,frame(row.seq,{type:'reset'}));
  else for(const item of row.history)if(item.seq>cursor)send(res,item.text);
}

export function createManagementHttp({request,assets=new Map(),events,remote,portrait,now=Date.now}){
  let site=remoteSite(remote),address,closed=false,starting,unsubscribe,heartbeat,closing;
  const phone=!!site,auth=createSessions({remote:phone,now});
  // A preview serves only the current model, on a short-lived, separate origin.
  // Tie its lifetime to the authenticated local panel, including slow opens.
  const previews=new WeakMap();
  async function showPortrait(row,id,signal){
    previews.get(row)?.();
    let stage,ended=false;
    const close=()=>{
      ended=true;
      stage?.close();
      row.controller.signal.removeEventListener('abort',close);
      if(previews.get(row)===close)previews.delete(row);
    };
    previews.set(row,close);
    row.controller.signal.addEventListener('abort',close,{once:true});
    try{
      stage=await portrait(id,site.origin);
      if(!stage||ended||signal.aborted){close();return null;}
      return stage.url;
    }catch(error){close();throw error;}
  }
  async function handle(req,res){
    for(const [name,value] of Object.entries(headers))res.setHeader(name,value);
    requireHttp(!closed&&address,'unavailable',503);
    const {path,query}=route(req,site,phone),{method,headers:h}=req;
    if(!path.startsWith('/v1/')){
      const asset=method==='GET'&&assets.get(path);
      requireHttp(asset,'missing',404);
      if(path==='/'&&!phone&&portrait)res.setHeader('Content-Security-Policy',policy+'; frame-src http://127.0.0.1:*/portrait');
      res.setHeader('Content-Type',asset.type);res.end(asset.bytes);return;
    }
    if(path==='/v1/session'&&method==='POST'){
      const {token}=await jsonBody(req,limits.ticket);
      const row=auth.claim(token,auth.lookup(h.cookie));
      res.setHeader('Set-Cookie',auth.cookie(row));
      json(res,info(row));return;
    }
    const row=auth.lookup(h.cookie);
    requireHttp(row,'unauthorized',401);
    if(method!=='GET')auth.verifyCsrf(row,h['x-csrf-token']);
    if(path==='/v1/session'){
      if(method==='GET'){
        res.setHeader('Set-Cookie',auth.cookie(row));
        json(res,info(row));return;
      }
      requireHttp(method==='DELETE','method',405);
      auth.drop(row);
      res.setHeader('Set-Cookie',auth.cookie());
      json(res,{ok:true});return;
    }
    requireHttp(!row.pending,'pending',403);
    if(path==='/v1/events'){
      requireHttp(method==='GET','method',405);
      subscribe(req,res,row);return;
    }
    let match;
    if(h['if-match']!==undefined){
      const raw=h['if-match'];
      match=raw.slice(1,-1);
      requireHttp(raw==='"'+match+'"'&&etagPattern.test(match));
    }
    const controller=new AbortController(),{signal}=controller;
    const disconnect=()=>{
      row.controller.signal.removeEventListener('abort',revoke);
      if(!res.writableEnded)controller.abort();
    };
    const revoke=()=>{controller.abort();json(res,{error:'unauthorized'},401);};
    res.once('close',disconnect);
    row.controller.signal.addEventListener('abort',revoke,{once:true});
    try{
      // A 32 MiB local WAV needs room for base64 and its JSON envelope.
      // Grant that allowance only after checking both session and CSRF.
      const command=method==='POST'&&/^\/v1\/companions\/(?:astra|[a-f0-9]{32})\/commands$/.test(path);
      const limit=phone?limits.phone:command?limits.voice:limits.body;
      const body=method==='GET'?{}:await jsonBody(req,limit);
      if(signal.aborted||auth.lookup(h.cookie)!==row)return;
      const preview=/^\/v1\/companions\/([^/]+)\/portrait$/.exec(path);
      if(preview){
        requireHttp(!phone&&portrait&&profileId(preview[1]),'missing',404);
        requireHttp(method==='POST','method',405);
        requireHttp(!query.size&&!Object.keys(body).length&&!match);
        const url=await showPortrait(row,preview[1],signal);
        if(!signal.aborted&&auth.lookup(h.cookie)===row)json(res,{url});
        return;
      }
      const session={id:row.id,remote:phone,grants:row.grants};
      const result=await request({method,path,query,match,body,session,signal});
      if(signal.aborted||auth.lookup(h.cookie)!==row)return;
      json(res,result.data,result.status,result.etag);
    }finally{
      res.off('close',disconnect);
      row.controller.signal.removeEventListener('abort',revoke);
    }
  }
  function info({id,pending,csrf,grants,expiresAt}){
    return {protocol:1,id,remote:phone,pending,csrf,grants,expiresAt};
  }
  const server=createServer({headersTimeout:10000,requestTimeout:30000,maxHeaderSize:16384},
    (req,res)=>{void handle(req,res).catch(error=>fail(req,res,error));});
  server.maxConnections=128;
  server.maxHeadersCount=0; // Size is bounded above, never silently drop trailing duplicates.
  server.on('clientError',(_,socket)=>socket.destroy());
  server.on('connect',(_,socket)=>socket.destroy());
  server.on('upgrade',(_,socket)=>socket.destroy());
  async function listen({port=0}={}){
    requireHttp(!closed&&!starting&&!address,'busy',409);
    requireHttp(Number.isInteger(port)&&port>=0&&port<=65535);
    try{
      starting=new Promise((resolve,reject)=>{
        server.once('error',reject);
        server.listen({port,host:'127.0.0.1',exclusive:true},()=>{server.off('error',reject);resolve();});
      });
      await starting;
      requireHttp(!closed,'unavailable',503);
      address='http://127.0.0.1:'+server.address().port;
      if(!site)site=new URL(address);
      unsubscribe=events?.subscribe(event=>publish(auth,phone,event));
      heartbeat=setInterval(()=>{
        for(const row of auth.active())for(const stream of row.streams)send(stream,': alive\n\n');
      },15000).unref();
      return address;
    }catch(error){await close();throw error;}
    finally{starting=undefined;}
  }
  function close(){
    if(closing)return closing;
    closed=true;
    clearInterval(heartbeat);
    auth.close();
    try{unsubscribe?.();}catch{}
    // Calling close() before the async bind callback must not abandon a
    // listener or leave a promise waiting for a cancelled listening event.
    closing=Promise.resolve(starting).catch(()=>{}).then(()=>new Promise(resolve=>{
      server.close(()=>resolve());
      server.closeAllConnections();
    }));
    return closing;
  }
  return {listen,close,ticket:()=>auth.issue(address,false).url,pair:()=>auth.issue(address&&site.origin,true),
    // Panel grants are kept in the local control process, never served as HTTP routes.
    panel:()=>{requireHttp(!phone,'forbidden',403);return auth.issue(address,false);},
    panelActive:id=>!phone&&auth.active().some(s=>s.id===id),panelClose:id=>!phone&&auth.cancel(id),
    devices:auth.devices,approve:auth.approve,revoke:auth.revoke};
}
