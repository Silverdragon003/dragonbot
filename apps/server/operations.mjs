import {createHash,randomUUID} from 'node:crypto';
import {requireHttp} from './auth.mjs';

const stable=value=>{
  if(value===null||typeof value!=='object')return value;
  if(Array.isArray(value))return value.map(stable);
  return Object.fromEntries(Object.keys(value).sort().map(key=>[key,stable(value[key])]));
};
const hash=value=>createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');
const safeErrors=new Set(('invalid duplicateBot unavailable expired pauseRequired badLogin badScan forbidden locked offline '+
  'timeout connection auth quota permission missing limit server http endpoint credential empty unsupported size format '+
  'login model busy calling conflict review stale confirm duplicate hidden failed oversize storage empty noteTooLong '+
  'name sameName language transcript style library full wav secret connector cancelled token port route offline tooLarge disabled file noKey noVoice noModel closed startupTimeout workerExit protocol').split(' '));
const codeOf=error=>safeErrors.has(error?.code)?error.code:'failed';
const attention=new Set(['busy','calling','conflict','review','stale','pauseRequired','confirm']);
const identity=value=>typeof value==='string'&&/^[a-zA-Z0-9_-]{8,96}$/.test(value);
const ttl=10*60*1000;

// Store only an opaque digest of the request. Authorization is checked by
// the router both when starting and when retrieving a result. No operations,
// invites, user text or authentication material go to the SSE feed.
export function createOperations({now=Date.now}={}){
  const byId=new Map(),index=new Map(),active=new Set();
  let size=0;
  const maxBytes=24*1024*1024;
  function trim(){
    // Keep the idempotency key even after evicting a large media response.
    for(const entry of byId.values()){
      if(size<=maxBytes)break;
      if(!entry.bytes)continue;
      size-=entry.bytes;entry.bytes=0;entry.result=undefined;
      entry.status='attention';entry.error='expired';
    }
  }
  function prune(){
    for(const [id,row] of byId)if(row.status!=='running'&&row.updated+ttl<now()){
      size-=row.bytes??0;byId.delete(id);index.delete(row.key);
    }
  }
  const cleanup=setInterval(prune,30000).unref();
  function expose(row){
    const {id,target,action,status,result,error}=row;
    return {id,target,action,status,...(error?{error}:{}),...(result===undefined?{}:{result})};
  }
  function get(session,id){
    prune();
    const row=byId.get(id);
    requireHttp(row&&row.session===session.id,'missing',404);
    return expose(row);
  }
  function start(session,target,{requestId,action,params={}},execute){
    requireHttp(identity(requestId));
    prune();
    const key=JSON.stringify([session.id,target,action,requestId]);
    const digest=hash(params);
    let row=index.get(key);
    if(row){
      requireHttp(row.digest===digest,'conflict',409);
      return expose(row);
    }
    requireHttp(byId.size<1500&&active.size<48,'busy',429);
    row={key,digest,id:randomUUID(),session:session.id,target,action,status:'running',updated:now()};
    byId.set(row.id,row);
    index.set(key,row);
    const task=Promise.resolve().then(execute).then(result=>{
      row.status='done';row.result=result;
      row.bytes=Buffer.byteLength(JSON.stringify(result)??'');size+=row.bytes;trim();
    },error=>{
      row.error=codeOf(error);
      row.status=attention.has(row.error)?'attention':'failed';
    }).finally(()=>{
      active.delete(task);row.updated=now();
    });
    active.add(task);
    return expose(row);
  }
  async function close(){
    clearInterval(cleanup);
    await Promise.allSettled([...active]);
    byId.clear();index.clear();
  }
  function busy(target){
    if(target===undefined)return active.size>0;
    for(const row of byId.values())if(row.target===target&&row.status==='running')return true;
    return false;
  }
  // Discard cached operation results (including memory exports) when the
  // companion leaves the roster. The caller first waits for an idle worker.
  function forget(target){
    for(const [id,row] of byId)if(row.target===target){
      size-=row.bytes??0;byId.delete(id);index.delete(row.key);
    }
  }
  return {start,get,close,busy,forget};
}
