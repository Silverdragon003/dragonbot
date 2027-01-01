import {ArrowUpRight,AudioLines,BookHeart,Boxes,Brain,ChartNoAxesColumn,ChevronRight,Clapperboard,Cloud,KeyRound,MessageCircle,MessagesSquare,Phone,Settings2,Smartphone,Sparkles,Video} from 'lucide-react';
import {hostLabel,labels,type Provider} from './api';
import {Badge,Card,fmt,Heading,LinkRow,useBoard,whale,type Tab} from './shared';

function Sky({sea}:{sea:boolean}){
  const star='M0 -57C4 -15 15 -5 54 0 15 5 4 15 0 57 -4 15 -15 5 -54 0 -15 -5 -4 -15 0 -57Z';
  return <svg className="sky" viewBox="0 0 480 240" fill="none" aria-hidden>
    <defs>
      <radialGradient id="glow"><stop stopColor="white"/><stop offset="1" stopColor="white" stopOpacity="0"/></radialGradient>
      <linearGradient id="jewel" x1=".1" y1="0" x2=".7" y2="1"><stop stopColor="currentColor" stopOpacity=".53"/><stop offset="1" stopColor="currentColor"/></linearGradient>
    </defs>
    <circle cx="285" cy="118" r="174" fill="url(#glow)" />
    <g transform="translate(280 119) rotate(-16)">
      <circle r="96" stroke="white" strokeOpacity=".85"/>
      <circle r="106" stroke="currentColor" strokeOpacity=".28" strokeDasharray="1 5"/>
      <circle r="137" stroke="white" strokeOpacity=".6"/>
      <ellipse rx="193" ry="54" stroke="currentColor" strokeOpacity=".38"/>
      <ellipse rx="202" ry="39" stroke="white"/>
      <ellipse rx="161" ry="65" stroke="currentColor" strokeOpacity=".24" transform="rotate(41)"/>
      <circle cx="-143" cy="-36" r="5" fill="currentColor" opacity=".64"/>
      <circle cx="128" cy="-40" r="3" fill="white"/>
      <circle cx="92" cy="47" r="4.5" fill="white"/>
      <g transform="rotate(16)">
        {sea?<g fill="url(#jewel)">
          <path d="M-64 -2Q-43 -27 -14 -15Q25 5 46 -8Q41 -29 61 -34L60 -22Q74 -29 83 -22Q76 -5 57 -3C38 61 -63 42 -64 -2Z"/>
          <path d="M-29 -25Q-45 -47 -59 -36Q-61 -28 -29 -25M-24 -28Q-25 -50 -11 -50Q-3 -43 -24 -28"/>
          <circle cx="-46" cy="-1" r="3.5" fill="white"/></g>:
        <><path d={star} fill="url(#jewel)"/><path d="M0 -57Q-4 -5 -54 0L0 0ZM0 57Q4 5 54 0H0Z" fill="white" fillOpacity=".23"/></>}
      </g>
    </g>
    {[[142,68,.26],[406,80,.17],[352,181,.28],[102,190,.14],[220,46,.12],[381,37,.13]].map(([x,y,k],i)=>
      <path key={i} d={star} transform={'translate('+x+' '+y+') scale('+k+')'} fill={i%2?'white':'currentColor'} opacity=".78"/>)}
  </svg>;
}
export function Home(){
  const {current:c,me,navigate,can,call,roster}=useBoard();
  const s=c.state.stats,sea=whale(c),busy=['ready','opening','connecting','active'].includes(c.state.call.phase);
  const setup=c.state.issue==='noKey',ready=c.state.running&&s.callAvailable&&!c.state.offline;
  const stats:[string,unknown,typeof BookHeart,Tab][]=[
    ['长期记忆',s.notes,BookHeart,'memory'],['近期对话',s.turns,MessagesSquare,'memory'],['本次模型请求',s.calls,Cloud,'usage'],
    ['累计输入',s.allInput,ChartNoAxesColumn,'usage']
  ];
  const source=(provider?:Provider|'')=>provider?labels[provider]:'跟随设置';
  const action=(to:Tab)=>()=>navigate(to);
  return <>
    <section className="welcome">
      <Sky sea={sea}/>
      <div className="welcome-content">
        <div className="presence"><Badge c={c}/></div>
        <h1>{c.name}</h1>
        <p>{c.greeting||(sea?'我饿了~要吃白饭~':c.id==='astra'?'靠窗的位置，给你留着呢。':'今天想一起做点什么？')}</p>
        <div className="btn-row">
          {busy&&can('call')?<button className="primary" onClick={action('call')}><Phone/>查看通话</button>:
           ready&&can('call')&&!me.remote?<><button className="primary" onClick={()=>call('desktop-voice')}><Phone/>语音通话</button>
            <button onClick={()=>call('desktop-video')}><Video/>视频通话</button></>:
           ready&&can('call')?<button className="primary" onClick={()=>call('new')}><Phone/>手机通话</button>:
           <>{can('edit')&&<button className="primary" onClick={action('profile')}>{setup?<KeyRound/>:<Settings2/>}{setup?'配置模型与密钥':'管理伙伴'}</button>}
           {can('call')&&<button onClick={action('call')}><Phone/>通话中心</button>}</>}
        </div>
      </div>
    </section>
    {roster.offline&&!me.remote&&<p className="info-line"><Cloud/>离线模式可编辑资料和记忆。要连接模型或 QQ，请在启动后台时加 <code>--online</code>。</p>}
    <div className="stats">{stats.map(([title,n,Icon,page])=>{
      const enabled=page!=='memory'||can('memory');
      return <button disabled={!enabled} className="stat" key={title} onClick={action(page)}>
        <span className="tile"><Icon/></span><span><small>{title}</small><strong>{s.calls==null?'—':fmt(n)}</strong>{title==='累计输入'&&<em>tokens</em>}</span>
      </button>;
    })}</div>
    {!me.remote?<div className="columns">
      <Card title="模型与服务" action={<button className="plain" onClick={action('profile')}>管理<ChevronRight/></button>}>
        <LinkRow icon={Brain} title="聊天" desc={String(s.chatModel||source(c.chatSource))} extra={<span className="tag">{source(c.chatSource)}</span>}/>
        <LinkRow icon={AudioLines} title="通话" desc={c.localAsr?'本地语音识别与配音':c.callSource==='subscription'?'GPT-Live 订阅':'GPT-Live'} extra={<span className="tag">{source(c.callSource)}</span>}/>
        <LinkRow icon={Sparkles} title="通话辅助" desc="画面理解、字幕与表情" extra={<span className="tag">{source(c.auxSource||(c.callSource==='api'?c.chatSource:c.callSource))}</span>}/>
      </Card>
      <Card title="连接与组件">
        <LinkRow icon={MessageCircle} title="QQ 私聊" desc={c.qqBound?(c.qqPaused?'已暂停':s.qqState==='online'?'已在线':'已绑定'):'可选，未绑定也可以通话'} onClick={action('qq')}/>
        {roster.plugins?.includes('bilibili')&&<LinkRow icon={Clapperboard} title="B 站" desc={s.biliEnabled==null?'未加载插件':s.biliEnabled?'已开启浏览':'已关闭浏览'} onClick={action('bili')}/>}
        <LinkRow icon={Boxes} title="本地组件" desc={hostLabel(roster.capabilities)+' · 检查语音、记忆与设备要求'} onClick={action('components')}/>
      </Card>
    </div>:<Card title="我的权限">
      <LinkRow icon={Smartphone} title={c.name} desc={me.grants[c.id].map(g=>({read:'查看状态',edit:'编辑设置',memory:'管理记忆',call:'手机通话'})[g]).join(' · ')}/>
    </Card>}
  </>;
}
export function Usage(){
  const {current}=useBoard(),stats=current.state.stats;
  const value=(field:string)=>Number(stats[field]||0);
  const rate=(n:string,d:string)=>value(d)?(value(n)/value(d)*100).toFixed(1)+'%':'—';
  const table=(rows:string[][])=><dl className="facts">{rows.map(([desc,key])=>
    <div key={desc}><dt>{desc}</dt><dd>{key.startsWith('#')?key.slice(1):stats[key]===undefined?'—':fmt(stats[key])}</dd></div>)}</dl>;
  return <>
    <Heading title="用量统计" caption={'本次连接 · '+current.name+' 的聊天与后台任务'}/>
    <Card extra="numbers" title="累计输入" action={<ArrowUpRight/>}>
      <div className="big-number">{fmt(stats.allInput)}<small> tokens</small></div>
      <div className="token-bar"><progress aria-label="缓存命中" max={Math.max(1,value('allInput'))} value={value('allCached')}/></div>
      <div className="spread"><span>缓存输入 {fmt(stats.allCached)} tokens</span><b>命中 {rate('allCached','allInput')}</b></div>
    </Card>
    <div className="columns">
      <Card title="使用明细">{table([['模型请求','calls'],['输入 tokens','allInput'],['缓存写入','allWritten'],['收到消息','handled'],['发出消息','bubbles'],['联网搜索','searches']])}</Card>
      <Card title="上次请求">{table([['输入 tokens','lastInput'],['缓存输入','lastCached'],['缓存命中率','#'+rate('lastCached','lastInput')],['缓存写入','lastWritten'],['带入的对话轮数','lastTurns'],['模型窗口','contextWindow']])}</Card>
    </div><p className="hint">重新加载伙伴会重新计数。实时语音和视频按各自服务的计费规则另计。</p>
  </>;
}
