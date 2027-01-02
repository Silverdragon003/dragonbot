import {useEffect,useRef,useState} from 'react';
import {ArrowUpToLine,AudioLines,Blend,Cat,Eye,Hand,Mic,Phone,PictureInPicture2,RotateCcw,Subtitles,Timer,Type} from 'lucide-react';
import {ApiError,message} from './api';
import {Card,Heading,LinkRow,Load,Switch,useBoard,useDirty} from './shared';

type Preferences={show:boolean,top:boolean,portrait:boolean,opacity:number,word:string,listen:boolean,
  size:number,captionAutoHide:boolean,captionSize:number,captionShade:number,captionLines:number};
export type Login={supported:boolean,enabled:boolean,mode?:'backend',online?:boolean,reason?:string};
export type Installation={version:string,channel:'release'|'dev',windows:boolean,checkable:boolean};
type State={revision:string,options:Preferences,busy:boolean,missing:boolean,failed:boolean,locked:boolean,
  callAvailable:boolean,asr:boolean,microphone:{phase:string,issue?:string}};
type Response<T=State>=Promise<{ok:true,value:T}|{ok:false,code:string}>;
type Desktop={read:(id:string)=>Response,save:(id:string,revision:string,patch:Partial<Preferences>)=>Response,
  reset:(id:string,revision:string)=>Response,greet:(id:string)=>Response,unlock:(id:string)=>Response,
  callMicrophone:()=>Response<boolean>,forgetCallMicrophone:()=>Response<boolean>,
  callCamera:()=>Response<boolean>,forgetCallCamera:()=>Response<boolean>,
  installation:()=>Response<Installation>,checkUpdate:()=>Response<{available:boolean,target?:string}>,
  locateUpdate:()=>Response<void>,createShortcut:()=>Response<string>,
  call:(id:string,revision:string)=>Response,login:()=>Response<Login>,startup:(on:boolean)=>Response<Login>,quit:()=>Response<void>};
declare global {interface Window {dragonDesktop?:Desktop}}

const issue=(code:string)=>({
  cancelled:'已取消。',duplicate:'另一位伙伴正在用这个唤醒词。',offline:'桌面暂时连不上后台。',
  invalid:'请使用 3 到 20 个字母、汉字或数字。',conflict:'桌宠设置已更改。请看一下当前设置，再试一次。',
  busy:'请先完成通话或等待设置保存。'
} as Record<string,string>)[code]||message(new ApiError(code));
const phases:Record<string,string>={listening:'正在听',paused:'已暂停',waking:'正在接听',starting:'正在准备',error:'暂时不可用',off:'未开启'};
const choices=(values:number[],unit:string,value:number,onChange:(v:number)=>void,label:string,disabled=false)=>
  <select aria-label={label} value={value} disabled={disabled} onChange={e=>onChange(Number(e.target.value))}>
    {[...new Set([...values,value])].sort((a,b)=>a-b).map(n=><option value={n} key={n}>{n}{unit}</option>)}</select>;

export function DesktopPanel(){
  const {current:c,flash}=useBoard(),desk=window.dragonDesktop!,id=c.id;
  const [item,set]=useState<State>(),[error,setError]=useState(''),[draft,edit]=useState<string>(),[busy,setBusy]=useState(false);
  const generation=useRef(0),originalWord=useRef(''),working=useRef(false);
  useDirty('wake-word',draft!==undefined&&draft!==item?.options.word);
  useEffect(()=>{
    let disposed=false,timer:number;
    async function read(){
      const n=generation.current;
      if(!working.current){
        try{
          const result=await desk.read(id);
          if(!disposed&&n===generation.current){
            if(result.ok){set(result.value);setError('');}
            else setError(issue(result.code));
          }
        }catch{if(!disposed)setError('请重新打开桌面管理页。');}
      }
      if(!disposed)timer=window.setTimeout(read,1600);
    }
    void read();
    return ()=>{disposed=true;generation.current++;clearTimeout(timer);};
  },[desk,id]);
  if(!item)return <Load error={error}/>;
  const state=item,{options:o,revision:r}=state;
  // Moving the pet or changing subtitles also advances the revision. Take
  // that latest revision only while the field being edited is unchanged.
  const wordConflict=draft!==undefined&&draft!==o.word&&originalWord.current!==o.word;
  async function perform(action:()=>Response,word=false){
    if(working.current)return;
    working.current=true;
    const n=++generation.current;
    setBusy(true);
    try{
      const result=await action();
      if(n!==generation.current)return;
      if(!result.ok){if(result.code!=='cancelled')flash(issue(result.code),true);return;}
      set(result.value);
      if(word)edit(undefined);
    }catch{if(n===generation.current)flash('请重新打开桌面管理页。',true);}
    finally{working.current=false;setBusy(false);}
  }
  const save=(patch:Partial<Preferences>)=>perform(()=>desk.save(id,r,patch));
  const toggle=(label:string,key:'show'|'top'|'portrait'|'listen'|'captionAutoHide',disabled=false)=>
    <Switch label={label} checked={o[key]} onChange={on=>save({[key]:on})} disabled={busy||!!error||disabled}/>;
  const listenDisabled=!o.show||!state.asr||!state.callAvailable;
  const mic=state.microphone;
  const micHelp=!o.show?'请先显示桌宠。':!state.callAvailable?'在线启动并配好通话模型后可用。':
    !state.asr?'请先安装 SenseVoice。':mic.issue?'请检查麦克风权限、设备和识别组件，然后关闭再开启。':
    '只在本机听唤醒词，命中后直接接通并使用通话额度。锁屏和通话时暂停监听。';
  return <>
    <Heading title="桌宠" caption={'让 '+c.name+' 陪在桌面上。关掉面板后，右键她或点托盘图标就能回来。'}>
      <button className="primary" disabled={busy||!!error||!o.show||!state.callAvailable||state.busy}
        onClick={()=>perform(()=>desk.call(id,r))}><Phone/>桌宠通话</button>
    </Heading>
    {error&&<div className="notice">{error}</div>}
    <div className="stack pet-settings">
      <Card title="桌面形象" action={<button className="plain" disabled={busy} onClick={()=>perform(()=>desk.reset(id,r))}><RotateCcw/>恢复默认</button>}>
        <LinkRow icon={Cat} title="显示桌宠" desc="每位伙伴单独设置，可以同时显示多位。"
          extra={toggle('显示桌宠','show',state.busy||!c.enabled&&!o.show)}/>
        {o.show&&(state.failed||state.missing)&&<div className="notice">{state.failed?'形象窗口启动失败，请关闭后重试。':'动态形象未加载，先显示星标。请检查通话形象和系统的 WebGL 2 支持。'}</div>}
        <LinkRow icon={ArrowUpToLine} title="保持置顶" extra={toggle('保持置顶','top')}/>
        <LinkRow icon={PictureInPicture2} title="半身形象" extra={toggle('半身形象','portrait')}/>
        <LinkRow icon={Eye} title="形象不透明度" desc="按住 Shift 滚动也能调节。" extra={choices([20,30,40,50,60,70,80,90,100],'%',o.opacity,
          opacity=>save({opacity}),'形象不透明度',busy)}/>
        <div className="spread pet-tools">
          <p>拖动桌宠换位置，滚轮调大小。恢复默认会重置位置、大小和不透明度。</p>
          <div className="btn-row">
            <button className="subtle" disabled={busy||!o.show||state.busy||state.missing} onClick={()=>perform(()=>desk.greet(id))}><Hand/>打个招呼</button>
            {state.locked&&<button disabled={busy} onClick={()=>perform(()=>desk.unlock(id))}>关闭鼠标穿透</button>}
          </div>
        </div>
      </Card>
      <Card title="语音唤醒" action={<span className="tag"><AudioLines/>{phases[mic.phase]}</span>}>
        <LinkRow icon={Mic} title="本地监听" desc={micHelp} extra={toggle('本地监听','listen',!o.listen&&listenDisabled)}/>
        <form className="stack" onSubmit={e=>{e.preventDefault();
          if(draft!==undefined&&draft!==o.word&&draft.trim()&&!wordConflict&&!error)
            void perform(()=>desk.save(id,r,{word:draft.trim()}),true);}}>
          <label>唤醒词<input maxLength={20} disabled={busy} value={draft??o.word} onChange={e=>{
            if(draft===undefined||draft===o.word)originalWord.current=o.word;
            edit(e.target.value);
          }}/></label>
          {wordConflict&&<p className="notice">唤醒词已改为「{o.word}」。请先取消编辑，再核对新的唤醒词。</p>}
          {draft!==undefined&&draft!==o.word&&<div className="btn-row">
            <button type="button" disabled={busy} onClick={()=>edit(undefined)}>取消</button>
            <button className="primary" disabled={busy||wordConflict||!!error||!draft.trim()}>保存唤醒词</button>
          </div>}
        </form>
      </Card>
      <Card title="悬浮字幕">
        <LinkRow icon={Subtitles} title="最多显示" desc="拖动字幕两侧可以固定宽度。" extra={choices([1,2,3,4,5,6,7,8],' 行',o.captionLines,
          captionLines=>save({captionLines}),'字幕行数',busy)}/>
        <LinkRow icon={Type} title="字号" extra={choices([14,16,18,20,22,24,26,28,30,32,34,36,38,40,42],' px',o.captionSize,
          captionSize=>save({captionSize}),'字幕字号',busy)}/>
        <LinkRow icon={Blend} title="背景不透明度" extra={choices([20,30,40,50,60,70,80,90,100],'%',o.captionShade,
          captionShade=>save({captionShade}),'字幕背景',busy)}/>
        <LinkRow icon={Timer} title="字幕自动隐藏" desc="关闭后保留最后一句，直到挂断或关闭字幕。" extra={toggle('字幕自动隐藏','captionAutoHide')}/>
      </Card>
    </div>
  </>;
}
