// The Bilibili transport never sees QQ/OpenAI credentials. Only known routes
// on the official API may receive the dedicated account's session.
import {spawn} from 'node:child_process';
import {isAbsolute} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {looksSecret} from '../../core/memory/memory.mjs';

export class BiliError extends Error{
  constructor(kind='unavailable',code=0){super('Bilibili '+kind);this.kind=kind;this.code=Number(code)||0;}
}
const fail=(kind,code)=>{throw new BiliError(kind,code);};
// Some injected adapters cannot stop a request already in progress. Don't
// block the next account on them, or let a late result resume the old job.
export async function cancellable(signal,run){
  if(!signal)return run();
  if(signal.aborted)fail('cancelled');
  const stopped=Promise.withResolvers();
  const cancel=()=>stopped.resolve();
  signal.addEventListener('abort',cancel,{once:true});
  let value;
  try{
    value=await Promise.race([run(),stopped.promise]);
  }catch(e){
    if(!signal.aborted)throw e;
  }finally{signal.removeEventListener('abort',cancel);}
  if(signal.aborted)fail('cancelled');
  return value;
}
const bvpat=/^BV[0-9A-Za-z]{10}$/;
export const validBV=b=>typeof b==='string'&&bvpat.test(b);
export const numeric=x=>(typeof x==='string'||typeof x==='number')&&/^[1-9]\d{0,15}$/.test(String(x))&&Number.isSafeInteger(Number(x))?String(x):'';
const shortDomain=new Set(['b23.tv','bili2233.cn']);
const sites=new Set(['bilibili.com','www.bilibili.com','m.bilibili.com']);
export const linkOf=v=>'https://www.bilibili.com/video/'+v.bvid+'/'+(v.page>1?'?p='+v.page:'');
export const tidy=(s,n=120)=>Array.from(String(s??'').replace(/<[^>]{0,100}>/g,'').replace(/&amp;/g,'&').replace(/&quot;/g,'"')
  .replace(/[\s\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]+/gu,' ').trim()).slice(0,n).join('');
export function publicText(v,n){
  const text=tidy(v,n);
  return looksSecret(text)||/SESSDATA|bili_jct|access_token|qrcode_key/i.test(text)?'':text.replace(/(?:https?:\/\/|www\.)\S+/gi,'[链接]').replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g,'[号码]');
}
export function parseVideoLink(source){
  try{
    const url=new URL(source);const h=url.hostname;
    if(!['https:','http:'].includes(url.protocol)||url.username||url.password||url.port||source.includes('\\'))return null;
    if(shortDomain.has(h)&&/^\/[A-Za-z0-9_-]{3,24}\/?$/.test(url.pathname))
      return {short:'https://'+h+url.pathname};
    if(!sites.has(h))return null;
    const id=/^\/(?:zh-(?:Hans|Hant)\/)?video\/(BV[a-z0-9]{10}|av[1-9]\d{0,15})\/?$/i.exec(url.pathname)?.[1];
    if(!id)return null;
    const page=Number(url.searchParams.get('p')||1);
    if(!Number.isInteger(page)||page<1||page>2000)return null;
    const t=Number(url.searchParams.get('t'));
    return {...(/^bv/i.test(id)?{bvid:'BV'+id.slice(2)}:{aid:numeric(id.slice(2))}),page,
      ...(t>0&&t<=86400?{at:Math.floor(t)}:{})};
  }catch{return null;}
}
export function videoRef(text){
  const urls=String(text).match(/https?:\/\/[^\s<>"'，。？！：；、）》】）)]+/gi)??[];
  for(const url of urls){
    const ref=parseVideoLink(url.replace(/[,.!?;]+$/,''));
    if(ref)return ref;
  }
  const plain=urls.reduce((s,u)=>s.replace(u,' '),String(text));
  const bare=/(?:^|[\s【（(])((?:(?:www|m)\.)?bilibili\.com\/video\/[a-z0-9]+\/?(?:\?p=\d+)?|b23\.tv\/[a-z0-9_-]+)(?![a-z0-9_-])/i.exec(plain);
  if(bare)return parseVideoLink('https://'+bare[1]);
  const b=/(?<![A-Za-z0-9_./-])bv([A-Za-z0-9]{10})(?![A-Za-z0-9_])/i.exec(plain);
  if(b)return {bvid:'BV'+b[1],page:1};
  return null;
}
const api='https://api.bilibili.com',passport='https://passport.bilibili.com';
const baseHeaders={'User-Agent':'AstraQQ/1.0 (personal video reader)','Accept':'application/json'};
const routes=new Set(['/x/web-interface/popular','/x/web-interface/ranking/v2','/x/web-interface/view','/x/v2/reply','/x/player/videoshot','/x/player/v2','/x/web-interface/nav','/x/msgfeed/reply','/x/msgfeed/at','/x/v2/reply/add','/x/v2/reply/detail']);
const privateRoutes=new Set(['/x/player/v2','/x/web-interface/nav','/x/msgfeed/reply','/x/msgfeed/at','/x/v2/reply/add']);
const accountFields=['SESSDATA','bili_jct','DedeUserID','DedeUserID__ckMd5','sid'];
export function sessionCookies(headers,url){
  const fields={};
  for(const entry of headers.getSetCookie?.()??[]){
    const m=/^([^=;]+)=([^;]*)/.exec(entry);
    if(m&&accountFields.includes(m[1])&&m[2])fields[m[1]]=m[2];
  }
  // Some versions of the scan service return the same fields on their
  // Bilibili handoff URL. Never follow it or write it to a log.
  if(url)try{
    const u=new URL(url);
    if(u.protocol==='https:'&&!u.username&&!u.password&&!u.port&&['passport.bilibili.com','www.bilibili.com','account.bilibili.com','passport.biligame.com'].includes(u.hostname))
      for(const k of accountFields)if(!fields[k]&&u.searchParams.get(k))fields[k]=encodeURIComponent(u.searchParams.get(k));
  }catch{}
  if(!validLogin(fields))fail('login');
  return fields;
}
export function validLogin(a){
  return !!(a&&numeric(a.DedeUserID)&&typeof a.SESSDATA==='string'&&a.SESSDATA.length>=8&&/^[A-Za-z0-9]{16,64}$/.test(a.bili_jct)&&
    accountFields.every(k=>!a[k]||/^[!-:<-~]{1,2048}$/.test(a[k])));
}
function cdn(raw,type){
  try{
    const u=new URL(raw.startsWith('//')?'https:'+raw:raw);
    const allowed=type==='image'?/^(?:i\d+|bimp|archive)\.hdslb\.com$/:/^(?:aisubtitle|i\d+|subtitle|aisubtitle\d+)\.hdslb\.com$/;
    if(!allowed.test(u.hostname)||u.username||u.password||u.port||!['https:','http:'].includes(u.protocol))return null;
    u.protocol='https:';return u;
  }catch{return null;}
}
async function bytes(res,limit){
  if(!res.ok||!res.body||Number(res.headers.get('content-length'))>limit){
    await res.body?.cancel().catch(()=>{});
    fail([403,412,429].includes(res.status)?'limited':'unavailable',res.status);
  }
  const parts=[];let n=0;
  for await(const p of res.body){
    n+=p.length;if(n>limit)fail('size');parts.push(p);
  }
  return Buffer.concat(parts,n);
}
async function json(res,limit=1800000){
  const raw=await bytes(res,limit);
  try{return JSON.parse(raw.toString('utf8'));}catch{fail('unavailable');}
}
export function createTransport({request=globalThis.fetch,now=Date.now,interval=420}={}){
  const backoff=new Map();
  let next=0;
  async function send(url,{headers={},method='GET',body,timeout=9000,signal,onDispatch},read){
    if(signal?.aborted)fail('cancelled');
    const deadline=AbortSignal.timeout(timeout);
    const abort=signal?AbortSignal.any([signal,deadline]):deadline;
    try{
      return await cancellable(abort,async()=>{
        const options={headers:{...baseHeaders,...headers},method,body,redirect:'manual',signal:abort,
          credentials:'omit',referrerPolicy:'no-referrer'};
        // Let the host distinguish aborting the throttle wait from losing
        // a response. No await between this mark and the actual request.
        if(method==='POST')onDispatch?.();
        return read(await request(url,options));
      });
    }catch(e){
      // Once dispatched, an abort or an unreadable response cannot tell us
      // whether the platform accepted a post. Never report it as unsent.
      if(method==='POST'&&e?.kind!=='limited')fail('uncertain');
      if(signal?.aborted)fail('cancelled');
      if(deadline.aborted||e?.name==='TimeoutError')fail('timeout');
      if(e instanceof BiliError)throw e;
      fail('network');
    }
  }
  async function call(path,params={},account=null,write=false,live=()=>true,signal,onDispatch){
    if(!routes.has(path)||write!==(path==='/x/v2/reply/add')||
      (account&&(!privateRoutes.has(path)||!validLogin(account)))||
      (!account&&privateRoutes.has(path)&&path!=='/x/player/v2'))fail('denied');
    if(signal?.aborted||!live())fail('cancelled');
    const group=path.startsWith('/x/msgfeed/')?'inbox':path;
    if(now()<(backoff.get(group)??0))fail('limited');
    const start=now(),slot=Math.max(next,start),delay=slot-start;
    if(delay>5000)fail('busy');
    next=slot+interval;
    if(delay>0)try{await sleep(delay,undefined,{signal});}
    catch(e){
      if(next===slot+interval)next=slot;
      if(signal?.aborted)fail('cancelled');
      throw e;
    }
    if(now()<(backoff.get(group)??0))fail('limited');
    const headers={};
    if(account){
      headers.Cookie=accountFields.filter(k=>account[k]).map(k=>k+'='+account[k]).join('; ');
      headers.Referer='https://www.bilibili.com/';
    }
    const query=new URLSearchParams(params);
    if(write){
      headers.Origin='https://www.bilibili.com';
      headers['Content-Type']='application/x-www-form-urlencoded';
      query.set('csrf',account.bili_jct);
    }
    try{
      if(write){
        const hasRoot=query.has('root'),hasParent=query.has('parent');
        if(!numeric(query.get('oid'))||query.get('type')!=='1'||!query.get('message')||
          hasRoot!==hasParent||hasRoot&&(!numeric(query.get('root'))||!numeric(query.get('parent'))))fail('denied');
      }
      if(signal?.aborted||!live())fail('cancelled');
      const result=await send(api+path+(write?'':'?'+query),{headers,method:write?'POST':'GET',body:write?query.toString():undefined,signal,onDispatch},
        res=>json(res,write?200000:2200000));
      if(!write&&(signal?.aborted||!live()))fail('cancelled');
      if(write&&!Number.isInteger(result?.code))fail('uncertain');
      if(result?.code!==0){
        const code=Number(result?.code);
        if([-101,-111].includes(code))fail('login',code);
        if([-352,-412,-509,-403,12015,12025,12035,12051].includes(code))fail('limited',code);
        fail(code===-404||code===62002?'missing':'unavailable',code);
      }
      if(result.data==null)fail(write?'uncertain':'empty');return result.data;
    }catch(e){
      if(e.kind==='limited')backoff.set(group,now()+30*60000);
      throw e;
    }
  }
  async function qr(key,signal){
    if(key&&!/^[0-9A-Za-z_-]{16,128}$/.test(key))fail('login');
    const [obj,headers]=await send(passport+'/x/passport-login/web/qrcode/'+(key?'poll?qrcode_key='+encodeURIComponent(key):'generate'),
      {signal},async res=>[await json(res,64000),res.headers]);
    const d=obj?.data;
    if(obj?.code!==0||!d)fail('login');
    if(!key){
      const u=new URL(d.url);
      if(u.username||u.password||!((u.origin===passport&&u.pathname==='/h5-app/passport/login/scan')||
          (u.origin==='https://account.bilibili.com'&&u.pathname==='/h5/account-h5/auth/scan-web'))||
          u.searchParams.get('qrcode_key')!==d.qrcode_key||!/^[A-Za-z0-9_-]{16,128}$/.test(d.qrcode_key))fail('login');
      return {key:d.qrcode_key,url:u.href};
    }
    if(d.code===0)return {credentials:sessionCookies(headers,d.url)};
    if(![86038,86090,86101].includes(d.code))fail('login');
    return {phase:d.code===86038?'expired':d.code===86090?'scanned':'qr'};
  }
  async function resolve(ref,signal){
    if(signal?.aborted)fail('cancelled');
    for(let i=0;i<3&&ref?.short;i++){
      const checked=parseVideoLink(ref.short);
      if(!checked?.short||checked.short!==ref.short)fail('link');
      const r=await send(checked.short,{timeout:6500,signal},async res=>{await res.body?.cancel();return res;});
      if(![301,302,303,307,308].includes(r.status))fail('link');
      ref=parseVideoLink(r.headers.get('location'));
    }
    if(!ref||(!validBV(ref.bvid)&&!numeric(ref.aid)))fail('link');return ref;
  }
  async function asset(raw,kind='image',signal){
    const u=cdn(raw,kind);if(!u)fail('host');
    return send(u,{timeout:8000,signal,headers:{Accept:kind==='image'?'image/jpeg,image/webp':'application/json'}},
      res=>kind==='caption'?json(res,1100000):bytes(res,4300000));
  }
  return {call,resolve,asset,qr,supportsDispatch:true};
}

// The seek bar's preview sheets contain regular grids of JPEG tiles. Decode
// only the chosen tiles, in a pipe, with no network access or temp files.
function jpegSize(buf){
  if(!Buffer.isBuffer(buf)||buf.length<16||buf.readUInt16BE(0)!==0xffd8)return null;
  let i=2;
  while(i+9<buf.length&&i<262144){
    if(buf[i++]!==255)return null;
    while(buf[i]===255)i++;
    const marker=buf[i++];
    if(i+8>buf.length||marker===0xda||marker===0xd9)return null;
    const len=buf.readUInt16BE(i);
    if(len<2||i+len>buf.length)return null;
    if([0xc0,0xc1,0xc2].includes(marker)){
      const w=buf.readUInt16BE(i+5),h=buf.readUInt16BE(i+3);
      return w*h>0&&w*h<=22000000&&Math.max(w,h)<=8200?{w,h}:null;
    }
    i+=len;
  }
  return null;
}
function cutTile(exe,buf,w,h,x,y,signal){
  if(!exe||!isAbsolute(exe)||signal?.aborted)return null;
  return new Promise(resolve=>{
    const proc=spawn(exe,['-hide_banner','-nostdin','-loglevel','error','-protocol_whitelist','pipe',
      '-threads','1','-f','mjpeg','-i','pipe:0','-vf','crop='+[w,h,x,y].join(':')+',scale=min(512\\,iw):-2',
      '-frames:v','1','-threads','1','-c:v','mjpeg','-q:v','3','-f','image2pipe','pipe:1'],
      {stdio:['pipe','pipe','ignore'],windowsHide:true,timeout:3800,signal,env:{SystemRoot:process.env.SystemRoot}});
    const out=[];let size=0;
    proc.stdin.on('error',()=>{});proc.on('error',()=>resolve(null));
    proc.stdout.on('data',b=>{size+=b.length;if(size>260000)proc.kill();else out.push(b);});
    proc.on('close',code=>resolve(code===0&&size>180&&size<=260000?Buffer.concat(out):null));
    proc.stdin.end(buf);
  });
}
export function shotPlan(info,count,at=0){
  const {img_x_len:cols,img_y_len:rows,img_x_size:w,img_y_size:h,image,index}=info??{};
  if(![cols,rows,w,h].every(n=>Number.isSafeInteger(n)&&n>0)||cols*rows>400||w>1024||h>1024||
     !Array.isArray(index)||!Array.isArray(image)||index.length<2)return [];
  const times=index.slice(1,Math.min(10001,image.length*cols*rows+1));
  if(!times.every(t=>Number.isFinite(t)&&t>=0&&t<172800))return [];
  const n=Math.min(count,times.length);
  const indices=Array.from({length:n},(_,i)=>Math.round(i*(times.length-1)/Math.max(n-1,1)));
  if(at>0&&times.length>count){
    let nearest=0;
    for(let i=1;i<times.length;i++)if(Math.abs(times[i]-at)<Math.abs(times[nearest]-at))nearest=i;
    indices.splice(1,3,Math.max(0,nearest-1),nearest,Math.min(nearest+1,times.length-1));
  }
  const boards=new Set(),shots=[];
  for(const i of [...new Set(indices)].sort((a,b)=>a-b)){
    const board=Math.floor(i/(cols*rows)),url=image[board];
    if(typeof url!=='string'||(!boards.has(board)&&boards.size===3))continue;
    boards.add(board);
    shots.push({url,time:times[i],w,h,x:i%cols*w,y:Math.floor(i/cols)%rows*h});
  }
  return shots;
}
const dataURL=buf=>'data:image/jpeg;base64,'+buf.toString('base64');
async function pictures(io,info,take,at,exe,live,signal){
  const results=[];let url='',buf,size;
  for(const p of shotPlan(info,take,at)){
    if(!live())break;
    if(url!==p.url){
      url=p.url;
      buf=await cancellable(signal,()=>io.asset(url,'image',signal));
      if(!live())fail('cancelled');
      size=jpegSize(buf);
    }
    if(!size||p.x+p.w>size.w||p.y+p.h>size.h)continue;
    const image=await cutTile(exe,buf,p.w,p.h,p.x,p.y,signal);
    if(!live())fail('cancelled');
    if(image)results.push({time:p.time,image:dataURL(image)});
  }
  return results;
}
function captionText(obj,at){
  const list=Array.isArray(obj?.body)?obj.body.slice(0,5000):[];
  const parts=list.filter(s=>s&&typeof s.content==='string'&&Number.isFinite(s.from)&&s.from>=0)
    .map(s=>({at:Math.floor(s.from),text:publicText(s.content,180)})).filter(s=>s.text);
  const total=parts.reduce((n,p)=>n+p.text.length+9,0);
  if(total<=3800)return parts.map(p=>p.at+'s '+p.text).join('\n');
  const indices=new Set();
  // Include continuous passages instead of isolated words from long talks.
  const centers=Array.from({length:6},(_,i)=>Math.round(i*(parts.length-1)/5));
  if(at)centers.splice(1,0,Math.max(0,parts.findIndex(p=>p.at>=at)));
  for(const k of centers){
    let chars=0;
    for(let i=Math.max(k-3,0);i<parts.length&&chars<460;i++){
      indices.add(i);chars+=parts[i].text.length+9;
    }
  }
  return [...indices].sort((a,b)=>a-b).map(i=>parts[i].at+'s '+parts[i].text).join('\n').slice(0,3850);
}
function subtitleUrl(rows){
  const list=Array.isArray(rows)?rows.filter(t=>t?.subtitle_url):[];
  const sub=list.find(t=>/^zh/i.test(t.lan))||list.find(t=>/zh/i.test(t.lan))||list[0];
  return sub?.subtitle_url;
}
function trimComments(data){
  const all=[...(Array.isArray(data?.hots)?data.hots:[]),...(Array.isArray(data?.replies)?data.replies:[])];
  return [...new Set(all.map(t=>publicText(t?.content?.message,130)).filter(t=>t&&t.length>1&&!t.includes('[链接]')))].slice(0,5);
}
export function card(item){
  if(!validBV(item?.bvid)||!numeric(item.aid)||typeof item.title!=='string')return null;
  const title=publicText(item.title,100);
  if(!title)return null;
  return {title,bvid:item.bvid,aid:numeric(item.aid),channel:tidy(item.tname||item.tname_v2,24),
    up:publicText(item.owner?.name,40),about:publicText(item.desc,360),duration:Math.floor(Number(item.duration)||0)};
}
export async function readVideo(io,input,{account=null,ffmpeg=process.env.ASTRA_FFMPEG,live=()=>true,signal,quick=false}={}){
  const alive=()=>!signal?.aborted&&live();
  async function read(fn){
    if(!alive())fail('cancelled');
    const value=await cancellable(signal,fn);
    if(!alive())fail('cancelled');
    return value;
  }
  const call=(path,params,session=null)=>read(()=>io.call(path,params,session,false,alive,signal));
  const ref=await read(()=>io.resolve(input,signal)),p=ref.page??1;
  const v=await call('/x/web-interface/view',ref.bvid?{bvid:ref.bvid}:{aid:ref.aid});
  const info=card(v);
  if(!info||(ref.bvid&&ref.bvid!==v.bvid)||(ref.aid&&numeric(ref.aid)!==info.aid)||v.state<0)fail('missing');
  if(!Number.isInteger(p)||p<1||p>2000)fail('part');
  const page=v.pages?.[p-1];if(!page&&p!==1)fail('part');
  const cid=numeric(page?.cid||v.cid);
  const data={...info,page:p,part:publicText(page?.part,100),duration:Number(page?.duration)||info.duration,
    caption:'',comments:[],shots:[],cover:'',restricted:!!(v.is_upower_exclusive||v.is_upower_preview||v.rights?.pay||v.rights?.ugcpay||v.rights?.ugc_pay)};
  let viable=true;
  async function optional(fn){
    if(!alive())fail('cancelled');
    try{await fn();}catch(e){
      if(!alive()||e?.kind==='cancelled')fail('cancelled');
      if(e?.kind==='limited')viable=false;
    }
  }
  if(cid&&!data.restricted){
    await optional(async()=>{
      const grid=await call('/x/player/videoshot',{bvid:v.bvid,cid,index:1});
      if(ffmpeg)data.shots=await pictures(io,grid,quick?5:9,ref.at,ffmpeg,alive,signal);
    });
    if(viable)await optional(async()=>{
      let raw=p===1&&subtitleUrl(v.subtitle?.list);
      if(!raw){
        const player=await call('/x/player/v2',{bvid:v.bvid,cid},account);
        raw=subtitleUrl(player?.subtitle?.subtitles);
      }
      if(raw)data.caption=captionText(await read(()=>io.asset(raw,'caption',signal)),ref.at);
    });
  }
  if(!data.shots.length&&v.pic&&viable)await optional(async()=>{
    const b=await read(()=>io.asset(v.pic,'image',signal));
    const sz=jpegSize(b);if(sz&&sz.w*sz.h<=5000000&&b.length<1600000)data.cover=dataURL(b);
  });
  if(viable&&!data.restricted)await optional(async()=>{
    data.comments=trimComments(await call('/x/v2/reply',{type:1,oid:info.aid,pn:1,ps:8,sort:2}));
  });
  if(!alive())fail('cancelled');
  return data;
}
