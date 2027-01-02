import {labels} from '../../sdk/model-routes.mjs';
export type Grant='read'|'edit'|'memory'|'call';
export type Session={protocol:number,id:string,remote:boolean,csrf:string,pending:boolean,expiresAt:number,grants:Record<string,Grant[]>};
export type Provider=keyof typeof labels;
export type Values=Record<string,string|boolean|number>;
export type Profile=Values & {
  id:string,name:string,revision:string,avatar:string,preset:string,greeting:string,enabled:boolean,
  chatSource:Provider,callSource:Provider,auxSource:Provider|'',localAsr:boolean,personality:string,voiceStyle:string
};
export type Call={phase:string,desktop?:boolean,video?:boolean,pet?:boolean,wake?:boolean,expiresAt?:number,localUrl?:string,phoneUrl?:string,owned?:boolean,matrix?:string[]};
export type State={phase:string,run?:string,offline:boolean,running:boolean,issue?:string,apply?:string,stats:Values,call:Call};
export type Companion={id:string,name:string,greeting:string,avatar:string,preset:string,revision:string,enabled:boolean,
  qqBound:boolean,qqPaused:boolean,chatSource?:Provider,callSource?:Provider,auxSource?:Provider|'',
  hasOpenAI?:boolean,hasDeepSeek?:boolean,hasCustom?:boolean,localAsr?:boolean,state:State,connection?:string};
export type Capabilities={system:'win32'|'darwin'|'linux'|'other',container:boolean,
  desktop:'separate'|'preview'|'unverified',login:'desktop'|'unavailable',devices:'receiver',gpu:'untested'};
export type TrashedCompanion={id:string,name:string,deletedAt:number,revision:string,enabled:boolean,qqBound:boolean,purging?:boolean};
export type Roster={companions:Companion[],trash?:TrashedCompanion[],offline:boolean,platform:string,plugins:string[],capabilities?:Capabilities};
export const hostLabel=(cap?:Capabilities)=>cap?
  ({win32:'Windows',darwin:'macOS',linux:'Linux',other:'其他系统'}[cap.system]+(cap.container?' 容器':' 后台')):'后台';
export type Detail=Companion & {profile:Profile,avatars?:{id:string,label:string,kind:string}[]};
export type Entry={id:string,text?:string,pinned?:boolean,user?:string,assistant?:string,at?:number};
export type Page={result:string,section:string,items:Entry[],revision:string,total:number,filtered:number,page:number,pages:number};
export type Choice={id:string,name:string,hint?:string,group?:string,disabled?:boolean,hasSample?:boolean};
export type Voice=Choice & {language:string,ttsModels:Record<string,string>,refText?:string,voiceStyles?:Record<string,unknown>};
export type Settings={
  components?:Partial<Record<'sensevoice'|'qwen'|'irodori'|'breeze'|'breeze-int4'|'voxcpm'|'memory',
    'unknown'|'missing'|'detected'|'pending'|'keyword'|'vector'>>,
  revision:string,preferences:Values,choices:Record<string,Choice[]>,ranges:Record<string,{min:number,max:number,unit?:string,decimals?:number}>,
  voices:Voice[],voiceRevision:string,engines:{models:Record<string,boolean>,ja:boolean,zh:boolean,asr:boolean,qwenAsr:boolean},
  captionModels:Choice[],native:{choices:Choice[],tuning:Values},call:Call,phone?:Values,bili?:{phase:string,matrix?:string[],name?:string,signed?:boolean,paused?:boolean}
};
export type Message={phase:string,session?:string,matrix?:string[],apps?:string[],issue?:string,appId?:string,pin?:string};
export type Device={id:string,name:string,pending:boolean,expiresAt:number,grants:Session['grants']};
export type Devices={enabled:boolean,origin?:string,listener?:string,devices:Device[]};
export type Operation<T>={id:string,status:'running'|'done'|'attention'|'failed',target:string,result?:T,error?:string};

export {labels};
const tips:Record<string,string>={
  busy:'有操作还在进行，请稍后再试。',calling:'通话还在进行，请先挂断。',invalid:'请检查填写的内容。',revision:'请重新加载后再保存。',
  unauthorized:'登录已失效，请从这台电脑重新打开管理页。',forbidden:'当前设备没有这项权限。',unavailable:'这项功能目前不可用，请检查服务和组件。',
  conflict:'内容已在别处更改。你的草稿还在，请对照最新版本后再保存。',missing:'找不到这条记录，请刷新。',expired:'这次请求已过期，请重新发起。',
  nameConflict:'已有同名伙伴。请先修改现有伙伴的名字，再重试。',primary:'主伙伴的档案保存在根目录，不能单独删除。可在角色资料中停用。',
  duplicate:'已经有相同的内容了。',duplicateBot:'这个 QQ 机器人已经绑定给另一位伙伴。',offline:'伙伴已停止，请先启动。',review:'她还在整理刚才的通话，请稍后再改。',
  disabled:'请先启用这位伙伴。',memoryError:'无法读取记忆，请检查原档案。',noKey:'请先配置所选服务的密钥。',locked:'无法读取受保护的档案。',
  timeout:'等待超时，请检查最新状态。',endpoint:'请先保存有效的接口地址。',credential:'请先保存这个服务的密钥。',auth:'请检查密钥或登录状态。',
  oversize:'文件太大。',file:'文件无法读取，请检查格式。',format:'文件格式不支持。',noteTooLong:'有一条记忆过长，请缩短后再试。',
  stale:'当前操作已过期，请刷新。',pauseRequired:'请先点「暂停 QQ」，再点「确认绑定」。',badScan:'扫码失败或已过期，请重新扫码。',
  badLogin:'QQ 登录失败。请检查网络或重新扫码。',
  storage:'保存失败，请检查剩余空间。',empty:'所选范围没有可以导出的记录。',network:'暂时连不上后台，请检查电脑上的 DragonBot。'
};
export class ApiError extends Error{
  constructor(public code:string){super(tips[code]||'这次操作没有完成。请检查设置后重试。');}
}
export const message=(e:unknown)=>e instanceof ApiError?e.message:'这次操作没有完成，请稍后再试。';
export const pathFor=(id:string,suffix='')=>'/v1/companions/'+id+suffix;
export const sleep=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
let csrf='';
export async function api<T>(path:string,method='GET',body?:unknown,revision?:string):Promise<T>{
  const headers:Record<string,string>={};
  if(body!==undefined)headers['Content-Type']='application/json';
  if(csrf&&method!=='GET')headers['X-CSRF-Token']=csrf;
  if(revision)headers['If-Match']='"'+revision+'"';
  let response,value;
  try{
    response=await fetch(path,{method,headers,credentials:'same-origin',redirect:'error',cache:'no-store',
      body:body===undefined?undefined:JSON.stringify(body)});
    value=await response.json();
  }catch{throw new ApiError('network');}
  if(!response.ok){
    if(response.status===401&&csrf)window.dispatchEvent(new Event('session-expired'));
    throw new ApiError(value.error||'failed');
  }
  if(path==='/v1/session')csrf=value.csrf||'';
  return value;
}
export async function command<T=Values>(id:string,action:string,params:unknown={}):Promise<T>{
  const body={requestId:crypto.randomUUID(),action,params};
  const send=()=>api<Operation<T>>(pathFor(id,'/commands'),'POST',body);
  let op=await send().catch(e=>{if(e.code==='network')return send();throw e;});
  const begin=Date.now();
  while(op.status==='running'){
    if(Date.now()-begin>185000)throw new ApiError('timeout');
    await sleep(Date.now()-begin<1000?90:400);
    op=await api<Operation<T>>('/v1/operations/'+op.id);
  }
  if(op.status!=='done')throw new ApiError(op.error||'failed');
  return op.result as T;
}
export function localLink(url:string|undefined){
  if(!url)return;
  try{
    const dest=new URL(url);
    if(dest.protocol==='http:'&&dest.hostname==='127.0.0.1'&&dest.port&&!dest.username&&!dest.password&&dest.hash)
      return dest.href;
  }catch{}
}
// The desktop panel can open isolated loopback windows only. Leave the QR
// on screen there instead of offering a link the shell would silently drop.
export function invitationLink(call?:Call){
  const local=localLink(call?.localUrl);
  if(local)return local;
  if(!window.dragonDesktop&&call?.phoneUrl?.startsWith('https://'))return call.phoneUrl;
}
export function download(filename:string,payload:string){
  const raw=atob(payload),bytes=Uint8Array.from(raw,c=>c.charCodeAt(0));
  const link=document.createElement('a');
  link.href=URL.createObjectURL(new Blob([bytes],{type:'application/json'}));
  link.download=filename;
  link.click();
  setTimeout(()=>URL.revokeObjectURL(link.href),30000);
}
export function readFile(file:File,limit:number){
  if(file.size>limit*1024*1024)throw new ApiError('oversize');
  return new Promise<string>((resolve,reject)=>{
    const reader=new FileReader();
    reader.onload=()=>resolve(String(reader.result).split(',')[1]);
    reader.onerror=()=>reject(new ApiError('file'));
    reader.readAsDataURL(file);
  });
}
