import {randomBytes,timingSafeEqual} from 'node:crypto';

const minute=60000;
const ticketLifetime=2*minute,approvalLifetime=5*minute,lifetime=12*60*minute;
const secret=()=>randomBytes(32).toString('base64url');
const tokenPattern=/^[A-Za-z0-9_-]{43}$/;
const rights=['read','edit','memory','call'];
export const profileId=id=>typeof id==='string'&&/^(?:astra|[a-f0-9]{32})$/.test(id);
export function requireHttp(ok,code='invalid',status=400){
  if(!ok)throw Object.assign(Error(code),{code,status});
}
function permissions(grants={}){
  requireHttp(grants&&typeof grants==='object'&&!Array.isArray(grants));
  const result={};
  for(const [id,wants] of Object.entries(grants)){
    requireHttp(profileId(id)&&Array.isArray(wants)&&wants.every(r=>rights.includes(r)));
    result[id]=Object.freeze(rights.filter(r=>r==='read'||wants.includes(r)));
  }
  return Object.freeze(result);
}
function describe({id,name,pending,grants,expiresAt}){
  return {id,name,pending,grants,expiresAt};
}
// A local listener and a paired-phone listener never share a ticket store,
// cookie name, session, expiry queue or event history. None persists to disk.
export function createSessions({remote,now}){
  const name=(remote?'__Host-':'')+'dragonbot-'+randomBytes(9).toString('hex');
  const attributes=(remote?'Path=/; Secure':'Path=/v1')+'; HttpOnly; SameSite=Strict';
  const tickets=new Map(),sessions=new Map();
  let timer,closed=false;
  function drop(session){
    if(!session||!sessions.delete(session.key))return false;
    session.controller.abort();
    session.history.length=0;
    return true;
  }
  function sweep(){
    clearTimeout(timer);
    const at=now();
    let next=Infinity;
    for(const [token,row] of tickets){
      if(row.expiresAt<=at)tickets.delete(token);
      else next=Math.min(next,row.expiresAt);
    }
    for(const row of sessions.values()){
      if(row.expiresAt<=at)drop(row);
      else next=Math.min(next,row.expiresAt);
    }
    if(Number.isFinite(next))timer=setTimeout(sweep,Math.max(1,next-at)).unref();
  }
  function issue(origin,phone){
    requireHttp(!closed&&origin&&phone===remote,'unavailable',403);
    sweep();
    requireHttp(tickets.size<32,'busy',429);
    const token=secret(),id=randomBytes(16).toString('hex'),expiresAt=now()+ticketLifetime;
    tickets.set(token,{id,expiresAt});
    sweep();
    return {id,url:origin+'/#'+token,expiresAt};
  }
  function lookup(cookie){
    sweep();
    const fields=(cookie??'').split(';').map(v=>v.trim()).filter(v=>v.startsWith(name+'='));
    if(fields.length===1)return sessions.get(fields[0].slice(name.length+1));
  }
  function claim(token,prior){
    sweep();
    const ticket=typeof token==='string'&&tokenPattern.test(token)&&tickets.get(token);
    requireHttp(ticket&&!closed,'unauthorized',401);
    tickets.delete(token);
    if(!remote&&prior&&sessions.has(prior.key))return prior; // Another tab in the same browser.
    drop(prior);
    requireHttp(sessions.size<32,'busy',429);
    const row={id:ticket.id,key:secret(),name:'',csrf:secret(),pending:remote,grants:permissions(),
      expiresAt:now()+(remote?approvalLifetime:lifetime),controller:new AbortController(),seq:0,history:[],streams:new Set()};
    sessions.set(row.key,row);
    sweep();
    return row;
  }
  function cookie(row){
    const seconds=row?Math.max(1,Math.ceil((row.expiresAt-now())/1000)):0;
    return name+'='+(row?.key??'')+'; '+attributes+'; Max-Age='+seconds;
  }
  function verifyCsrf(row,value){
    requireHttp(typeof value==='string'&&tokenPattern.test(value)&&
      timingSafeEqual(Buffer.from(row.csrf),Buffer.from(value)),'csrf',403);
  }
  function devices(){
    sweep();
    return remote?[...sessions.values()].map(describe):[];
  }
  function approve(id,{name='手机',grants}={}){
    sweep();
    const row=remote&&[...sessions.values()].find(s=>s.id===id&&s.pending);
    requireHttp(row,'missing',404);
    requireHttp(typeof name==='string'&&name.trim()&&name.length<=64&&name.isWellFormed()&&
      !/[\p{Cc}\p{Cf}]/u.test(name));
    Object.assign(row,{name:name.trim(),grants:permissions(grants),pending:false,
      csrf:secret(),expiresAt:now()+lifetime});
    sweep();
    return describe(row);
  }
  function revoke(id){
    return remote&&cancel(id);
  }
  function cancel(id){
    sweep();
    for(const [token,row] of tickets)if(row.id===id)return tickets.delete(token);
    return drop([...sessions.values()].find(s=>s.id===id));
  }
  function active(){
    sweep();
    return [...sessions.values()].filter(s=>!s.pending);
  }
  function close(){
    closed=true;
    clearTimeout(timer);
    tickets.clear();
    for(const row of sessions.values())drop(row);
  }
  return {issue,claim,lookup,drop,verifyCsrf,cookie,devices,approve,revoke,active,close,cancel};
}
