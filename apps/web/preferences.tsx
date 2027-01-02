import {useCallback,useEffect,useRef,useState,type ReactNode} from 'react';
import {Globe,LogOut,Mic,MonitorPlay,Search,Video,type LucideIcon} from 'lucide-react';
import {type Settings,type Values} from './api';
import {Card,Spinner,Switch,useBoard} from './shared';
import type {Login} from './desktop';
import './preferences.css';

type Props={settings:Settings,busy:boolean,save:(name:string,value:Values[string])=>void};
function Row({icon:Icon,title,hint,children}:{icon:LucideIcon,title:string,hint:string,children:ReactNode}){
  return <div className="pref-row">
    <Icon aria-hidden="true"/>
    <div className="pref-copy"><h2>{title}</h2><p>{hint}</p></div>
    {children}
  </div>;
}

export function SearchPreferences({settings,busy,save}:Props){
  const {preferences:p,choices}=settings;
  const engine=p.searchEngine||'当前引擎';
  const modeHint=p.webMode==='off'?'聊天搜索和主动联网都已暂停。':
    p.webMode==='manual'?'发「/搜索」加上问题时才使用 '+engine+'。':'需要查新消息时，用 '+engine+' 搜索公开资料。';
  const engineHint=engine==='Exa'?'只发送公开检索词和日期，想看链接可以问她。':
    '使用 OpenAI 内置搜索，回复附原文链接，可能额外计费。';
  function segments(key:'webMode'|'searchEngine',label:string){
    return <div className="segments" role="group" aria-label={label}>
      {choices[key]?.map(row=><button type="button" key={row.id} aria-pressed={row.id===p[key]}
        disabled={busy||row.disabled} onClick={()=>{if(row.id!==p[key])save(key,row.id);}}>
        {key==='webMode'&&row.id==='auto'?'按需':row.name}
      </button>)}
    </div>;
  }
  return <Card extra="pref-card">
    {p.webMode!==undefined&&<Row icon={Globe} title="联网搜索" hint={modeHint}>{segments('webMode','联网搜索')}</Row>}
    {p.searchEngine!==undefined&&<Row icon={Search} title="搜索引擎" hint={engineHint}>{segments('searchEngine','搜索引擎')}</Row>}
    {p.webMode===undefined&&p.searchEngine===undefined&&<Row icon={Globe} title="联网搜索" hint="伙伴启动后可以设置搜索方式。">{null}</Row>}
  </Card>;
}

function startupHint(entry?:Login){
  if(!entry)return '正在读取 Windows 启动设置…';
  if(entry.reason==='disabled')return 'Windows 已禁用此启动项。请在任务管理器的「启动应用」中启用，再重启后台。';
  if(entry.reason==='conflict')return '启动文件夹中有其他入口，未改动现有快捷方式。';
  if(!entry.supported)return '当前启动方式不支持修改登录启动。';
  if(entry.mode==='backend')return entry.online?'登录当前 Windows 账户后在后台运行，连接已配置的服务。':
    '登录当前 Windows 账户后在后台离线运行。';
  return '登录当前 Windows 账户后在系统托盘运行。';
}

function CallPermission({camera=false}:{camera?:boolean}){
  const desk=window.dragonDesktop!,{flash}=useBoard();
  const label=camera?'摄像头':'麦克风';
  const [allowed,setAllowed]=useState<boolean>(),[saving,setSaving]=useState(false);
  const version=useRef(0);
  useEffect(()=>{
    async function refresh(){
      const n=++version.current;
      try{
        const result=await (camera?desk.callCamera():desk.callMicrophone());
        if(n===version.current&&result.ok)setAllowed(result.value);
      }catch{/* An older desktop may not yet support saved permissions. */}
    }
    void refresh();
    window.addEventListener('focus',refresh);
    return ()=>{version.current++;window.removeEventListener('focus',refresh);};
  },[desk,camera]);
  async function forget(){
    ++version.current;setSaving(true);
    try{
      const result=await (camera?desk.forgetCallCamera():desk.forgetCallMicrophone());
      if(!result.ok||result.value)throw Error();
      setAllowed(false);
      flash('已取消'+label+'授权，下次使用时将再次询问。');
    }catch{flash('无法取消'+label+'授权，请稍后重试。',true);}
    finally{setSaving(false);}
  }
  if(allowed===undefined)return null;
  return <Row icon={camera?Video:Mic} title={label} hint={label+(allowed?'已授权':'未授权')}>
    {allowed?<button className="plain" aria-label={'取消'+label+'授权'} disabled={saving} onClick={forget}>取消授权</button>:
      <span className="tag">使用时询问</span>}
  </Row>;
}

export function ApplicationPreferences(){
  const {flash,roster}=useBoard(),desk=window.dragonDesktop!;
  const [entry,setEntry]=useState<Login>(),[working,setWorking]=useState(false),[error,setError]=useState('');
  const version=useRef(0),busy=useRef(false);
  const refresh=useCallback(async()=>{
    if(busy.current)return;
    const ticket=++version.current;
    try{
      const result=await desk.login();
      if(ticket!==version.current)return;
      if(!result.ok)throw Error();
      setEntry(result.value);setError('');
    }catch{
      if(ticket===version.current)setError('无法读取登录启动设置，请重新打开桌面面板。');
    }
  },[desk]);
  useEffect(()=>{
    void refresh();
    window.addEventListener('focus',refresh);
    return ()=>{version.current++;window.removeEventListener('focus',refresh);};
  },[refresh]);
  async function change(enabled?:boolean){
    if(busy.current)return;
    const ticket=++version.current;
    busy.current=true;setWorking(true);
    const stop=enabled===undefined;
    try{
      const result=await (stop?desk.quit():desk.startup(enabled));
      if(ticket!==version.current)return;
      if(!result.ok&&result.code!=='cancelled')throw Error();
      if(result.ok&&result.value)setEntry(result.value);
    }catch{
      if(ticket===version.current)flash(stop?'未能停止后台，请检查通话和保存状态。':'无法更改登录启动，请检查启动项是否有冲突。',true);
    }finally{
      busy.current=false;
      if(ticket===version.current){setWorking(false);void refresh();}
    }
  }
  return <Card extra="pref-card">
    {(roster.capabilities?.system==='win32'||entry?.supported)&&
      <Row icon={MonitorPlay} title="登录时启动" hint={error||startupHint(entry)}>
        {error?<button className="plain" onClick={refresh}>重试</button>:!entry?<Spinner/>:
          <Switch label="登录时启动" checked={entry.enabled} disabled={working||!entry.supported} onChange={change}/>}
      </Row>}
    <CallPermission/>
    <CallPermission camera/>
    <div className="pref-exit">
      <b>应用</b>
      <button className="plain danger" disabled={working} onClick={()=>change()}><LogOut/>停止并退出</button>
    </div>
  </Card>;
}
