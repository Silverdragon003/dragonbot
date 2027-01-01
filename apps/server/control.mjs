import {createHmac,randomBytes,timingSafeEqual} from 'node:crypto';
import {createConnection,createServer} from 'node:net';
import {chmodSync,lstatSync,readFileSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {createProtection} from '../../platform/runtime/protection.mjs';
import {fault} from './worker.mjs';

const windows=process.platform==='win32';
const address=name=>windows?'\\\\.\\pipe\\DragonBot.v3.'+name:'/tmp/dragonbot-'+name+'.sock';
const hex=()=>randomBytes(32).toString('hex');
const record=root=>join(root,'.dragonbot-control');
const tag=(key,...parts)=>createHmac('sha256',key).update(JSON.stringify(parts)).digest();
const valid=(hash,code)=>typeof code==='string'&&/^[a-f0-9]{64}$/.test(code)&&timingSafeEqual(hash,Buffer.from(code,'hex'));
const issue=e=>typeof e?.code==='string'&&/^[a-zA-Z][a-zA-Z0-9-]{0,50}$/.test(e.code)?e.code:'failed';
function publish({root,protection},name,key){
  const path=record(root),file=path+'.'+name;
  const old=lstatSync(path,{throwIfNoEntry:false});
  if(old&&(!old.isFile()||old.nlink!==1))throw fault('unsafe');
  const data=protection.seal(Buffer.from(JSON.stringify({version:1,name,key})));
  writeFileSync(file,data,{flag:'wx',flush:true,mode:0o600});
  try{renameSync(file,path);}catch(e){unlinkSync(file);throw e;}
  return ()=>{
    const st=lstatSync(path,{throwIfNoEntry:false});
    if(st?.isFile()&&st.size===data.length&&data.equals(readFileSync(path)))unlinkSync(path);
  };
}
function recover({root,protection},cache){
  try{
    const file=record(root),st=lstatSync(file);
    if(!st.isFile()||st.nlink!==1||st.size>8192||(!windows&&(st.mode&0o077)))throw fault('unsafe');
    const bytes=readFileSync(file);
    if(cache?.bytes?.equals(bytes))return cache.secret;
    const plain=protection.open(bytes);
    let secret;
    try{secret=JSON.parse(plain.toString());}finally{if(plain!==bytes)plain.fill(0);}
    if(secret.version!==1||![secret.name,secret.key].every(x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x)))throw fault('offline');
    if(cache)Object.assign(cache,{bytes,secret});
    return secret;
  }catch{
    if(cache)cache.bytes=cache.secret=undefined;
    throw fault('offline');
  }
}
// One private client request per pipe, with a fresh challenge in both
// directions. Neither the wrapping key nor the pipe secret travels on IPC.
function line(socket,limit){
  return new Promise((resolve,reject)=>{
    let buffer='';
    function detach(){
      socket.off('close',fail).off('data',part);
    }
    function fail(){
      detach();reject(fault('offline'));
    }
    function part(data){
      buffer+=data;
      if(buffer.length>limit)return fail();
      if(!buffer.includes('\n'))return;
      detach();
      try{resolve(JSON.parse(buffer));}catch{reject(fault('protocol'));}
    }
    socket.once('close',fail).on('data',part);
  });
}
export async function openControl({root,protection=createProtection({root}),dispatch}){
  const name=hex(),key=hex(),sockets=new Set();
  let remove,closing;
  const server=createServer(async socket=>{
    sockets.add(socket);
    socket.on('error',()=>socket.destroy()).once('close',()=>sockets.delete(socket));
    socket.setTimeout(5000,()=>socket.destroy()).setEncoding('utf8');
    try{
      const nonce=hex();
      socket.write(JSON.stringify({nonce})+'\n');
      const {challenge,body,proof}=await line(socket,8192);
      if(!/^[a-f0-9]{64}$/.test(challenge)||!valid(tag(key,'request',nonce,challenge,body),proof))
        return socket.destroy();
      socket.setTimeout(125000);
      let result;
      const onClosed=fn=>{if(socket.destroyed)setImmediate(fn);else socket.once('close',fn);};
      try{result={ok:true,value:await dispatch(body,onClosed)};}
      catch(error){result={ok:false,code:issue(error)};}
      socket.end(JSON.stringify({result,proof:tag(key,'response',nonce,challenge,result).toString('hex')})+'\n');
    }catch{socket.destroy();}
  });
  server.maxConnections=32;
  const close=()=>closing??=new Promise(resolve=>{
    try{remove?.();}catch{}
    server.close(resolve);
    for(const socket of sockets)socket.destroy();
  });
  try{
    const path=address(name);
    await new Promise((resolve,reject)=>{
      server.on('error',reject);
      server.listen(path,resolve);
    });
    if(!windows)chmodSync(path,0o600);
    remove=publish({root,protection},name,key);
    return {close};
  }catch(e){await close();throw e;}
}
async function exchange({name,key},body,sockets){
  const challenge=hex();
  const socket=createConnection(address(name));
  sockets?.add(socket);
  socket.on('error',()=>socket.destroy()).setTimeout(125000,()=>socket.destroy()).setEncoding('utf8');
  try{
    const {nonce}=await line(socket,1024);
    if(!/^[a-f0-9]{64}$/.test(nonce))throw fault('protocol');
    socket.write(JSON.stringify({challenge,body,proof:tag(key,'request',nonce,challenge,body).toString('hex')})+'\n');
    const {result,proof}=await line(socket,2000000);
    if(!valid(tag(key,'response',nonce,challenge,result),proof))throw fault('protocol');
    if(!result.ok)throw fault(issue(result));
    return result.value;
  }finally{sockets?.delete(socket);socket.destroy();}
}
export async function sendControl({root,env=process.env,protection=createProtection({root,env})},body){
  return exchange(recover({root,protection}),body);
}

// Desktop polling reuses only the unwrapped record for this one client.
// Check the protected bytes and file permissions on every request. A host
// restart rotates the record, and every connection still uses fresh nonces.
export function createControlClient({root,env=process.env,protection=createProtection({root,env})}){
  const cache={},sockets=new Set();
  let closed=false;
  return {
    async send(body){
      if(closed)throw fault('closed');
      return exchange(recover({root,protection},cache),body,sockets);
    },
    close(){
      closed=true;
      cache.bytes=cache.secret=undefined;
      for(const socket of sockets)socket.destroy();
    }
  };
}
