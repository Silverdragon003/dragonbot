import {useCallback,useEffect,useRef,useState} from 'react';
import {createRoot} from 'react-dom/client';
import {createPortal} from 'react-dom';
import {AudioLines,BookHeart,Cat,ChartNoAxesColumn,ChevronDown,Check,CircleAlert,CloudOff,Component,Ellipsis,House,
  LogOut,Menu,MessageCircle,Monitor,Phone,Plus,Power,Settings2,Smartphone,TvMinimal,UsersRound,Video,X,type LucideIcon} from 'lucide-react';
import {api,ApiError,command,invitationLink,message,type Call,type Grant,type Roster,type Session} from './api';
import {Avatar,Board,Load,Mark,Modal,QR,Spinner,type Tab} from './shared';
import {Home,Usage} from './home';
import {ProfilePanel} from './profile';
import {MemoryPanel} from './memory';
import {DevicesPanel,QQPanel} from './connections';
import {SettingsPanel} from './settings';
import {DesktopPanel} from './desktop';
import './app.css';

const sections:Record<Tab,[string,LucideIcon]>={
  home:['概览',House],profile:['伙伴管理',UsersRound],memory:['记忆',BookHeart],usage:['用量统计',ChartNoAxesColumn],
  preferences:['偏好设置',Settings2],call:['通话中心',Phone],qq:['QQ',MessageCircle],bili:['B 站',TvMinimal],
  components:['本地组件',Component],devices:['已配对设备',Smartphone],desktop:['桌宠',Cat]
};
let token=location.hash.slice(1);
if(token||location.search)history.replaceState(null,'','/');
const active=['ready','opening','connecting','active'];
function Login(){
  const [me,setMe]=useState<Session>(),[error,setError]=useState(''),[retry,setRetry]=useState(false);
  useEffect(()=>{
    let disposed=false,timer:number;
    async function connect(secret?:string){
      try{
        const s=await api<Session>('/v1/session',secret?'POST':'GET',secret?{token:secret}:undefined);
        if(disposed)return;
        if(s.protocol!==1){setError('后台和管理页版本不匹配。请更新为同一版本，再重新打开。');return;}
        setMe(s);setError('');
        if(s.pending)timer=window.setTimeout(connect,1500);
      }catch(e){if(!disposed){setRetry(e instanceof ApiError&&e.code==='network');setError(message(e));}}
    }
    function expire(){clearTimeout(timer);disposed=true;setMe(undefined);setRetry(false);setError('会话已结束。');}
    window.addEventListener('session-expired',expire);
    void connect(token);token='';
    return ()=>{disposed=true;clearTimeout(timer);window.removeEventListener('session-expired',expire);};
  },[]);
  if(me&&!me.pending&&!error)return <Dashboard me={me}/>;
  return <div className="login-wrap"><section className="login">
    <div className="wordmark"><Mark/>DragonBot</div>
    {error?<><h1>{retry?'暂时无法连接':'请重新登录'}</h1><p>{error}</p>
      {retry?<button className="primary" onClick={()=>location.reload()}>重新连接</button>:
        window.dragonDesktop?<><p>关闭这个窗口，再从系统托盘打开 DragonBot。后台和桌宠会继续运行。</p>
          <button className="primary" onClick={()=>window.close()}>关闭面板</button></>:
          <p>{location.protocol==='https:'?'在电脑的已配对设备中重新生成配对码。':'用电脑后台的 web 命令获取新的登录链接。'}</p>}</>:
      me?.pending?<><h1>等待电脑确认</h1><p>请对照设备编号，在电脑上选择要共享的伙伴和权限。</p>
        <strong className="code">{me.id.slice(-8).toUpperCase()}</strong></>:<Load/>}
  </section></div>;
}

function Dashboard({me}:{me:Session}){
  const [roster,setRoster]=useState<Roster>(),[tab,setTab]=useState<Tab>('home'),[selected,setSelected]=useState('');
  const [error,setError]=useState(''),[toast,setToast]=useState<{text:string,error?:boolean}>(),[drawer,setDrawer]=useState(false);
  const [dialog,setDialog]=useState<'choose'|'new'|'more'|''>(''),[name,setName]=useState(''),[preset,setPreset]=useState('');
  const [pending,setPending]=useState(false),[connection,setConnection]=useState<(Call & {id:string})>();
  const invitation=useRef(0);
  const toastTimer=useRef<number>(undefined),version=useRef(0),edits=useRef(new Set<string>());
  const dirty=useCallback((key:string,on:boolean)=>{if(on)edits.current.add(key);else edits.current.delete(key);},[]);
  const flash=useCallback((text:string,error=false)=>{
    clearTimeout(toastTimer.current);setToast({text,error});
    toastTimer.current=window.setTimeout(()=>setToast(undefined),error?6500:3100);
  },[]);
  const refresh=useCallback(async()=>{
    const n=++version.current;
    try{
      const next=await api<Roster>('/v1/companions');
      if(n===version.current){setRoster(next);setError('');}
    }catch(e){if(n===version.current)setError(message(e));}
  },[]);
  useEffect(()=>{
    let timer:number|undefined;
    void refresh();
    const source=new EventSource('/v1/events');
    function changed(){
      if(!timer)timer=window.setTimeout(()=>{timer=undefined;void refresh();},150);
    }
    source.onmessage=e=>{
      if(JSON.parse(e.data).type==='expired'){source.close();window.dispatchEvent(new Event('session-expired'));return;}
      changed();
    };
    source.onopen=changed;
    source.onerror=()=>{void api('/v1/session').catch(()=>{});changed();};
    function unsaved(e:BeforeUnloadEvent){if(edits.current.size)e.preventDefault();}
    window.addEventListener('beforeunload',unsaved);
    return ()=>{source.close();clearTimeout(timer);clearTimeout(toastTimer.current);window.removeEventListener('beforeunload',unsaved);};
  },[refresh]);
  const current=roster?.companions.find(c=>c.id===selected)??roster?.companions[0];
  useEffect(()=>{
    if(!connection||connection.phase!=='ready')return;
    const phase=roster?.companions.find(c=>c.id===connection.id)?.state.call.phase;
    if(phase&&['expired','ended','failed','active','connecting'].includes(phase)){setConnection(undefined);return;}
    if(!connection.expiresAt)return;
    const timer=window.setTimeout(()=>{setConnection(undefined);void refresh();},Math.max(0,connection.expiresAt-Date.now()));
    return ()=>clearTimeout(timer);
  },[connection,roster,refresh]);
  const leave=()=>!edits.current.size||confirm('还有未保存的修改，要放弃并离开吗？');
  function logout(){
    if(!leave())return;
    void api('/v1/session','DELETE',{}).then(()=>window.dispatchEvent(new Event('session-expired'))).catch(e=>flash(message(e),true));
  }
  if(!roster)return <Load error={error} retry={refresh}/>;
  if(!current)return <div className="login-wrap"><div className="login"><Mark/><h1>还没有可管理的伙伴</h1>
    <p>请在电脑上确认这个设备的访问范围。</p><button onClick={logout}>退出登录</button></div></div>;
  const can=(grant:Grant)=>!me.remote||me.grants[current.id]?.includes(grant)===true;
  const allowed:Tab[]=['home',...(can('edit')?['profile' as const]:[]),...(can('memory')?['memory' as const]:[]),'usage',
    ...(can('edit')?['preferences' as const]:[]),...(can('call')||can('edit')?['call' as const]:[]),
    ...(!me.remote&&window.dragonDesktop?['desktop' as const]:[])];
  const tools:Tab[]=me.remote?[]:['qq',...(roster.plugins?.includes('bilibili')?['bili' as const]:[]),'components','devices'];
  function change(id:string,to:Tab='home'){
    if(!leave())return;
    setDrawer(false);setDialog('');setTab(to);setSelected(id);setToast(undefined);
    document.querySelector('main')?.scrollTo(0,0);
  }
  const navigate=(to:Tab)=>change(current.id,to);
  async function add(){
    if(!name.trim()||pending||!leave())return;
    setPending(true);
    try{
      const result=await api<{id:string}>('/v1/companions','POST',{name,preset});
      await refresh();setSelected(result.id);setTab('profile');setDialog('');setName('');setPreset('');
    }catch(e){flash(message(e),true);}finally{setPending(false);}
  }
  async function control(action:'start'|'stop'|'reload'){
    if(pending)return;
    const id=current!.id;
    setDialog('');setPending(true);
    try{await command(id,action);await refresh();flash(action==='stop'?'已停止这位伙伴':'伙伴已启动');}
    catch(e){flash(message(e),true);}finally{setPending(false);}
  }
  async function call(action:string){
    // A slow phone invitation can complete after the user dismissed it and
    // started a different one. It must not close or replace the new dialog.
    const id=current!.id,sequence=++invitation.current;
    if(action!=='end')setConnection({id,phase:'opening',desktop:action.startsWith('desktop-'),video:action==='desktop-video'});
    try{
      const result=await command<Call>(id,'call',{action});
      await refresh();
      if(sequence!==invitation.current)return;
      setConnection(prev=>prev?.id===id&&action!=='end'&&result.phase==='ready'?{id,...result}:undefined);
    }catch(e){
      if(sequence===invitation.current){setConnection(undefined);flash(message(e),true);}
      await refresh();
    }
  }
  const link=invitationLink(connection);
  const s=current.state;
  const pages={home:<Home/>,profile:<ProfilePanel/>,memory:<MemoryPanel/>,usage:<Usage/>,
    preferences:<SettingsPanel view="preferences"/>,
    call:<SettingsPanel view="call" dialing={connection?.id===current.id&&connection.phase==='opening'}/>,components:<SettingsPanel view="components"/>,bili:<SettingsPanel view="bili"/>,
    qq:!me.remote&&<><QQPanel/><SettingsPanel view="qq"/></>,devices:<DevicesPanel/>,desktop:<DesktopPanel/>};
  const nav=(items:Tab[])=>items.map(item=>{
    const [label,Icon]=sections[item];
    return <button className={'navitem '+(item===tab?'active':'')} aria-current={item===tab?'page':undefined} key={item} onClick={()=>navigate(item)}>
      <Icon/>{label}{item==='call'&&active.includes(s.call.phase)&&<i className="live-dot"/>}</button>;
  });
  return <Board.Provider value={{current,roster,me,tab,can,change,navigate,refresh,dirty,flash,call}}>
    <div className={'layout '+(drawer?'drawer':'')+(current.preset==='whale'?' ocean':'')}>
      {drawer&&<button className="shade" onClick={()=>setDrawer(false)} aria-label="收起导航"/>}
      <aside>
        <div className="wordmark"><Mark/>DragonBot<small>3.0</small><button className="icon mobile" onClick={()=>setDrawer(false)} aria-label="收起"><X/></button></div>
        <button className="picker" aria-label="切换伙伴" onClick={()=>{setDrawer(false);setDialog('choose');}}>
          <Avatar c={current}/><span><b>{current.name}</b><small>当前伙伴</small></span><ChevronDown/>
        </button>
        <nav>{nav(allowed)}{tools.length>0&&<><h3>连接与服务</h3>{nav(tools)}</>}</nav>
        <button className="logout" onClick={logout}><LogOut/>退出登录</button>
      </aside>
      <main>
        <header>
          <button className="icon mobile" onClick={()=>setDrawer(true)} aria-label="菜单"><Menu/></button>
          <div className="crumb"><span>{current.name}</span><span>/</span><b>{sections[tab][0]}</b></div>
          <div className="connection">{me.remote?<Smartphone/>:roster.offline?<CloudOff/>:<Monitor/>}
            {me.remote?'已配对':roster.offline?'本机离线模式':'本机后台'}<i className={'live-dot '+(error?'bad':'')}/></div>
          {!me.remote&&<button className="icon" aria-label="伙伴操作" onClick={()=>setDialog('more')}><Ellipsis/></button>}
        </header>
        <div className="content" key={current.id}>
          {(error||s.apply)&&<div className="notice"><CircleAlert/>{error|| (s.apply==='error'?'配置已保存，加载失败。请检查设置并重新启动伙伴。':'配置已保存，空闲后应用。当前通话保持原有设置。')}</div>}
          {!s.running&&tab==='home'&&!me.remote&&<div className="notice">
            {current.enabled?'这位伙伴暂未启动。':'这位伙伴已停用。'}
            <button onClick={()=>current.enabled?control('start'):navigate('profile')}>{current.enabled?'启动':'管理伙伴'}</button></div>}
          {pages[tab]}
        </div>
      </main>
      {dialog==='more'&&<Modal title={'管理 '+current.name} close={()=>setDialog('')}>
        <div className="stack">
          <button onClick={()=>navigate('profile')}><UsersRound/>编辑伙伴</button>
          <button disabled={pending||!current.enabled} onClick={()=>control(s.running?'reload':'start')}><Power/>{s.running?'重新加载':'启动伙伴'}</button>
          {s.running&&<button className="danger" disabled={pending} onClick={()=>control('stop')}>停止这位伙伴</button>}
          <p>只影响这位伙伴。关掉管理页后，后台会继续运行。</p>
        </div></Modal>}
      {dialog==='choose'&&<Modal title="切换伙伴" close={()=>setDialog('')}>
        <div className="stack">
          {roster.companions.map(c=><button className="pick" key={c.id} onClick={()=>change(c.id)}><Avatar c={c}/>{c.name}{c.id===current.id&&<Check/>}</button>)}
          {!me.remote&&<button className="subtle" onClick={()=>setDialog('new')}><Plus/>添加伙伴</button>}
        </div></Modal>}
      {dialog==='new'&&<Modal title="添加伙伴" busy={pending} close={()=>setDialog('')}>
        <div className="stack"><label>名字<input maxLength={24} autoFocus value={name} onChange={e=>setName(e.target.value)}/></label>
          <label>起始设定<select value={preset} onChange={e=>setPreset(e.target.value)}><option value="">自定义</option><option value="whale">蓝鲸女仆</option></select></label>
          <button className="primary" disabled={pending||!name.trim()} onClick={add}>添加并继续设置</button></div></Modal>}
      {connection&&<Modal title={connection.desktop?(connection.video?'视频通话':'语音通话'):'手机接听'} close={()=>setConnection(undefined)}>
        <div className="stack center">
          {connection.phase==='opening'?<><Spinner/><p>正在准备接听页…</p></>:<>
            {connection.matrix&&!me.remote&&<QR matrix={connection.matrix}/>}
            {link&&<a className="button primary" href={link} rel="noopener noreferrer" target="_blank" onClick={()=>setConnection(undefined)}>
              {connection.video?<Video/>:<AudioLines/>}打开接听页</a>}
            <p>{connection.desktop?(roster.capabilities?.container?
              '请在容器宿主机上打开。仅转发管理页时，接听页无法连接。':'请在运行后台的电脑上打开。麦克风和镜头由接听设备授权。'):
              window.dragonDesktop?'请用手机扫码接听。二维码仅供本次通话，请勿转发。':'邀请仅供本次接听，请勿转发。'}</p></>}
          <button className="plain danger" onClick={()=>call('end')}>取消邀请</button></div></Modal>}
      {toast&&createPortal(<div className={'toast '+(toast.error?'err':'')} role="status">{toast.error?<CircleAlert/>:<Check/>}{toast.text}
        <button aria-label="关闭提示" className="icon" onClick={()=>setToast(undefined)}><X/></button></div>,document.querySelector('dialog[open]')??document.querySelector('.layout')??document.body)}
    </div>
  </Board.Provider>;
}
createRoot(document.getElementById('root')!).render(<Login/>);
