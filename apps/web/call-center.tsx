import {useCallback,useEffect,useRef,useState,type ReactNode} from 'react';
import {RefreshCw,ScanFace,UserRound} from 'lucide-react';
import {api,pathFor,type Settings,type Values} from './api';
import {Badge,Spinner,useBoard} from './shared';
import {CallSound} from './call-sound';
import './call-center.css';

type Props={
  children:ReactNode,settings:Settings,save:(name:string,value:Values[string])=>void,
  disabled:boolean,active:boolean,revision:number,onEdit?:()=>void,onTune?:()=>void
};
type Status='loading'|'empty'|'failed'|'ready';
type Shot='bust'|'full';

export function CallCenter({children,settings,save,disabled,active,revision,onEdit,onTune}:Props){
  const {current:c,can,navigate}=useBoard(),frame=useRef<HTMLIFrameElement>(null);
  const [status,setStatus]=useState<Status>('loading'),[src,setSrc]=useState('');
  const [shot,setShot]=useState<Shot>('bust'),[retry,refresh]=useState(0);
  const origin=useRef(''),mouth=useRef(0);
  const onMouth=useCallback((level:number)=>{
    mouth.current=level;
    if(origin.current)frame.current?.contentWindow?.postMessage({type:'portrait-mouth',level},origin.current);
  },[]);
  function changeView(view:Shot){
    if(!origin.current)return;
    frame.current?.contentWindow?.postMessage({type:'portrait-view',view},origin.current);
    setShot(view);
  }
  useEffect(()=>{
    setSrc('');setStatus('loading');
    if(active)return;
    let closed=false;
    function fail(){
      if(closed)return;
      closed=true;origin.current='';setStatus('failed');setSrc('');
    }
    const timer=window.setTimeout(fail,20000);
    function receive(event:MessageEvent){
      if(closed||!origin.current||event.origin!==origin.current||event.source!==frame.current?.contentWindow)return;
      if(event.data?.type==='portrait-failed'){fail();return;}
      if(event.data?.type!=='portrait-ready')return;
      window.clearTimeout(timer);
      setStatus('ready');setShot(event.data.view==='full'?'full':'bust');
      onMouth(mouth.current);
    }
    window.addEventListener('message',receive);
    void api<{url:string|null}>(pathFor(c.id,'/portrait'),'POST',{}).then(({url})=>{
      if(closed)return;
      if(!url){window.clearTimeout(timer);setStatus('empty');return;}
      if(!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/portrait#[a-f0-9]{48}$/.test(url)){fail();return;}
      origin.current=new URL(url).origin;setSrc(url);
    }).catch(fail);
    return ()=>{
      closed=true;origin.current='';window.clearTimeout(timer);
      window.removeEventListener('message',receive);
    };
  },[c.id,c.avatar,active,revision,retry,onMouth]);
  return <div className="center-wrap">
    <div className="card call-center">
      <section className="center-stage" aria-label="形象预览">
        <div className="stage-orbit" aria-hidden="true"/>
        {src&&!active&&<iframe title={c.name+' 的 Live2D 形象'} ref={frame} src={src}
          sandbox="allow-scripts allow-same-origin" referrerPolicy="no-referrer" tabIndex={-1}/>}
        {active||status!=='ready'?<div className="stage-state" role="status">
          {active?<><UserRound/>已在通话中</>:status==='loading'?<><Spinner/>正在加载形象…</>:
            status==='empty'?<><ScanFace/>尚未安装当前形象
              {can('edit')&&<button onClick={()=>navigate('components')}>查看本地组件</button>}</>:
              <><ScanFace/>暂时无法显示形象
                <button onClick={()=>refresh(n=>n+1)}><RefreshCw/>重新加载</button></>}
        </div>:<div className="stage-views" role="group" aria-label="预览范围">
          <button aria-pressed={shot==='bust'} onClick={()=>changeView('bust')}>半身</button>
          <button aria-pressed={shot==='full'} onClick={()=>changeView('full')}>全身</button>
        </div>}
      </section>
      <div className="center-console">
        <div className="spread"><h2>{c.name}</h2><Badge c={c}/></div>
        <CallSound settings={settings} save={save} disabled={disabled} onMouth={onMouth} onEdit={onEdit} onTune={onTune}/>
        <div className="center-actions">{children}</div>
      </div>
    </div>
  </div>;
}
