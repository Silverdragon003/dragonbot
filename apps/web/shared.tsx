import {createContext,useContext,useEffect,useRef,useState,type ReactNode} from 'react';
import {AlertCircle,Check,ChevronRight,LoaderCircle,RefreshCw,X,type LucideIcon} from 'lucide-react';
import {api,message,type Companion,type Grant,type Session,type Roster} from './api';

export type Tab='home'|'profile'|'memory'|'usage'|'preferences'|'call'|'bili'|'devices'|'components'|'qq'|'desktop';
export type Dashboard={me:Session,current:Companion,roster:Roster,tab:Tab,navigate:(to:Tab)=>void,
  can:(grant:Grant)=>boolean,change:(id:string,tab?:Tab)=>void,refresh:()=>Promise<void>,
  dirty:(key:string,on:boolean)=>void,flash:(text:string,error?:boolean)=>void,call:(action:string)=>void};
export const Board=createContext<Dashboard|null>(null);
export function useBoard(){return useContext(Board)!;}
export function useDirty(key:string,on:boolean){
  const {dirty}=useBoard();
  useEffect(()=>{dirty(key,on);return ()=>dirty(key,false);},[key,on,dirty]);
}
export function useFetch<T>(path:string|null,watch='',poll=0){
  const [item,setItem]=useState<T>(),[error,setError]=useState(''),[counter,setCounter]=useState(0);
  useEffect(()=>{
    let disposed=false,timer:number;
    async function load(){
      if(!path)return;
      try{const result=await api<T>(path);if(!disposed){setItem(result);setError('');}}
      catch(e){if(!disposed)setError(message(e));}
      if(!disposed&&poll)timer=window.setTimeout(load,poll);
    }
    void load();
    return ()=>{disposed=true;clearTimeout(timer);};
  },[path,watch,poll,counter]);
  return {item,error,setItem,reload:()=>setCounter(n=>n+1)};
}
export function useWork(){
  const {flash}=useBoard();
  const [busy,setBusy]=useState(false);
  const working=useRef(false);
  async function perform(fn:()=>Promise<unknown>,success?:string){
    if(working.current)return;
    working.current=true;setBusy(true);
    try{await fn();if(success)flash(success);}
    catch(e){flash(message(e),true);}
    finally{working.current=false;setBusy(false);}
  }
  return {busy,perform};
}
export function Mark(){
  return <svg className="brand-symbol" width="34" height="34" viewBox="0 0 40 40" fill="currentColor" aria-hidden>
    <path d="M15 2C16.7 13 19 17 30 19 19 21 17 24 15 36 13 24 10 21 0 19 10 17 13 13 15 2Z"/>
    <path opacity=".68" d="M31 0q.8 8 8 9-7 1-8 8-1-7-8-8 7-1 8-9M30 24q1 6 7 7-6 1-7 7-1-6-7-7 6-1 7-7"/>
  </svg>;
}
export function whale(c:Companion){return c.preset==='whale'||c.avatar==='whale';}
export function Avatar({c}:{c:Companion}){
  return <span className={'avatar '+(whale(c)?'whale':'')} aria-hidden>
    {whale(c)?<svg width="30" height="30" viewBox="0 0 48 48" fill="currentColor">
      <path d="M7 23C4 31 12 39 24 38Q39 37 41 19Q39 14 32 15Q32 21 37 23Q33 26 29 23Q19 12 7 23Z"/>
      <path d="M40 22Q40 13 47 12Q47 20 40 22M17 13Q15 5 9 7Q8 11 17 13M19 13Q20 4 26 5Q29 9 19 13"/>
      <circle cx="13" cy="26" r="1.8" fill="white"/></svg>:c.id==='astra'||c.avatar==='silver'?<Mark/>:c.name.slice(0,1)}
  </span>;
}
export const fmt=(value:unknown)=>Number(value??0).toLocaleString('zh-CN');
export function status(c:Companion){
  const s=c.state;
  if(!c.enabled)return '已停用';
  if(s.phase!=='running')return ({starting:'正在启动',stopped:'已停止',error:'启动失败',retry:'正在重连',paused:'重试已暂停'} as Record<string,string>)[s.phase]||'准备中';
  if(s.issue==='noKey')return '待配置密钥';
  if(s.apply==='error')return '应用失败';
  if(s.apply)return '等待应用';
  if(s.offline)return '离线模式';
  if(s.call.phase==='active')return '通话中';
  if(s.stats.qqState==='online')return 'QQ 在线';
  if(c.qqBound&&!c.qqPaused&&s.stats.qqState!=='unbound')return 'QQ 连接中';
  return '已就绪';
}
export function Badge({c}:{c:Companion}){
  return <span className={'badge '+(c.state.phase!=='running'||c.state.offline||c.state.issue?'muted':'')}><i/>{status(c)}</span>;
}
export function Spinner(){return <LoaderCircle className="spin" size={17}/>;}
export function Load({error,retry}:{error?:string,retry?:()=>void}){
  return <div className="loading">{error?<><AlertCircle/>{error}{retry&&<button onClick={retry}><RefreshCw/>重试</button>}</>:<><Spinner/>正在加载</>}</div>;
}
export function Heading({title,caption,children}:{title:string,caption?:string,children?:ReactNode}){
  return <div className="heading"><div><h1>{title}</h1>{caption&&<p>{caption}</p>}</div>{children}</div>;
}
export function Card({title,action,children,extra=''}:{title?:ReactNode,action?:ReactNode,children:ReactNode,extra?:string}){
  return <section className={'card '+extra}>{(title||action)&&<div className="card-heading"><h2>{title}</h2>{action}</div>}{children}</section>;
}
export function Switch({checked,label,onChange,disabled=false}:{checked:boolean,label:string,onChange:(on:boolean)=>void,disabled?:boolean}){
  return <button type="button" className="switch" role="switch" aria-checked={checked} disabled={disabled} aria-label={label} onClick={()=>onChange(!checked)}><i/></button>;
}
export function LinkRow({icon:Icon,title,desc,onClick,extra}:{icon:LucideIcon,title:string,desc?:ReactNode,onClick?:()=>void,extra?:ReactNode}){
  const inner=<><span className="tile"><Icon/></span><span className="row-info"><b>{title}</b>{desc&&<small>{desc}</small>}</span>{extra}{onClick&&<ChevronRight className="chev"/>}</>;
  return onClick?<button className="link-row" onClick={onClick}>{inner}</button>:<div className="link-row">{inner}</div>;
}
export function Modal({title,children,close,wide=false,busy}:{title:string,children:ReactNode,close:()=>void,wide?:boolean,busy?:boolean}){
  const dialog=useRef<HTMLDialogElement>(null);
  useEffect(()=>{const el=dialog.current!;el.showModal();return ()=>el.close();},[]);
  return <dialog className={wide?'wide':''} ref={dialog} onCancel={e=>{e.preventDefault();if(!busy)close();}} aria-label={title} aria-busy={busy}>
    <div className="dialog-head"><h2>{title}</h2><button className="icon" aria-label="关闭" disabled={busy} onClick={close}><X/></button></div>
    {busy===undefined?children:<fieldset className="form-fields" disabled={busy}>{children}</fieldset>}
  </dialog>;
}
export function QR({matrix}:{matrix:string[]}){
  const d=matrix.flatMap((line,y)=>Array.from(line,(v,x)=>v==='1'?'M'+x+' '+y+'h1v1h-1z':'')).join('');
  return <svg className="qr" viewBox={'-4 -4 '+(matrix.length+8)+' '+(matrix.length+8)} shapeRendering="crispEdges" role="img" aria-label="二维码"><path d={d}/></svg>;
}
export function SaveBar({busy,reset,save,text='保存并应用'}:{busy:boolean,reset:()=>void,save:()=>void,text?:string}){
  return <div className="btn-row save"><button disabled={busy} onClick={reset}>放弃修改</button><button className="primary" disabled={busy} onClick={save}>{busy?<Spinner/>:<Check/>}{text}</button></div>;
}
