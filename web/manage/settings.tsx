import {useState} from 'react';
import {AudioLines,Box,Check,ExternalLink,Mic,Phone,RefreshCw,ScanFace,SlidersHorizontal,Smartphone,Video} from 'lucide-react';
import {ApiError,command,localLink,pathFor,type Call,type Settings,type Values} from './api';
import {Badge,Card,Heading,LinkRow,Load,Modal,QR,Spinner,Switch,useBoard,useDirty,useFetch,useWork} from './shared';
import {VoiceEditor} from './voices';

const labels:Record<string,string>={
  multiReply:'分多条回复',proactive:'主动找我聊天',browsePreference:'主动浏览公开话题',webMode:'联网搜索',searchEngine:'搜索服务',
  qqVoice:'私聊语音回复',qqVoiceCaption:'另发中文文字',qqVoiceLanguage:'回复语言',qqVoiceResident:'让模型保持加载',qqTtsZh:'中文声线',qqTtsJa:'日语声线',
  callSound:'默认声音',ttsZh:'中文声线',ttsJa:'日语声线',voiceChoice:'原生声线',captionModel:'字幕翻译',rvcModel:'变声模型',rvcIndex:'声线索引',
  rvcPitch:'变调',rvcIndexRate:'索引强度',topicsEnabled:'主动搭话',topicIdeas:'奇思妙想',topicQuiet:'双方安静多久后搭话',topicInterval:'判断间隔',
  topicCooldown:'说完后的冷却',sightActive:'说话时的看图间隔',sightIdle:'安静时的看图间隔',sightCameraEdge:'摄像头最长边',sightScreenEdge:'屏幕共享最长边',
  asrModel:'本地语音识别',senseLanguage:'识别语言',asrPauseMs:'断句等待',callTiming:'性能计时',audioStreaming:'语音流式播放',modelStreaming:'模型流式回复',
  inviteMinutes:'邀请有效期',callMinutes:'最长通话',cameraMode:'手机摄像头',autoRecord:'自动录制',
  biliEnabled:'浏览视频',biliSharing:'分享给我',biliReplies:'自动回复提及和评论',biliComments:'主动发布新评论'
};
const hints:Record<string,string>={
  proactive:'按原来的时段和频率，用 QQ 主动联系你。',qqVoiceResident:'下次回复更快，也会持续占用显存。',
  topicIdeas:'允许她偶尔聊起你们没谈过的新点子。',topicsEnabled:'无论有没有画面，她都可以接着对话和回忆聊。',audioStreaming:'只对支持流式播放的语音合成器生效。',
  biliReplies:'回复会公开显示在视频下。',biliComments:'使用已登录的账号公开发言。',autoRecord:'录音录像单独设置，与保留通话记忆无关。'
};
const unit=(name:string)=>name.endsWith('Minutes')?'分钟':name==='rvcPitch'?'半音':'秒';
const speaking=['opening','ready','connecting','active'];
type Props={view:'call'|'preferences'|'components'|'bili'};
function NumberField({value,name,range,save,disabled}:{value:number,name:string,range:Settings['ranges'][string],save:(n:number)=>void,disabled:boolean}){
  const [raw,set]=useState(String(value));
  const commit=(input:HTMLInputElement)=>{
    if(!input.reportValidity()){set(String(value));return;}
    const v=Number(input.value);
    if(v!==value)save(v);
  };
  return <div className="number">
    <input required type="number" min={range.min} max={range.max} step={range.decimals?Math.pow(10,-range.decimals):1}
      disabled={disabled} aria-label={labels[name]} value={raw} onChange={e=>set(e.target.value)}
      onBlur={e=>commit(e.currentTarget)} onKeyDown={e=>{if(e.key==='Enter')e.currentTarget.blur();}}/>
    <small>{range.unit||unit(name)}</small>
  </div>;
}
type LocalForm={initial:Values,revision:string,close:()=>void};
function useLocalForm(kind:'phoneTunnel'|'nativeVoice',{initial,revision,close}:LocalForm){
  const {current}=useBoard(),{perform,busy}=useWork();
  // A refresh behind an open dialog must not give an old draft a new revision.
  const [base]=useState({initial,revision});
  const [draft,update]=useState(initial),[conflict,setConflict]=useState(false);
  const set=(k:string,v:Values[string])=>update(s=>({...s,[k]:v}));
  useDirty(kind,Object.keys(draft).some(k=>draft[k]!==base.initial[k]));
  const stale=conflict||revision!==base.revision;
  const submit=(params:Record<string,unknown>,success:string)=>perform(async()=>{
    try{
      await command(current.id,kind,params.action==='test'?params:{...params,revision:base.revision});
      close();
    }catch(e){
      if(e instanceof ApiError&&e.code==='conflict')setConflict(true);
      throw e;
    }
  },success);
  return {draft,set,submit,current:base.initial,busy,disabled:busy||stale,
    warning:stale&&<p className="notice" role="alert">设置已变更，当前草稿没有保存。关闭后重新打开可查看最新设置。</p>};
}
function Route(props:LocalForm){
  const {current,draft:state,set,submit,busy,disabled,warning}=useLocalForm('phoneTunnel',props);
  function send(action:string){
    const {mode,hostname,external,port,token=''}=state;
    return submit(action==='save'?{action,mode,hostname,port,external,token}:{action},
      action==='test'?'连接正常。':'手机通话设置已更新。');
  }
  return <Modal title="手机通话连接" close={props.close}>
    <div className="stack">
      {warning}
      <label>连接方式<select value={String(state.mode)} onChange={e=>set('mode',e.target.value)}>
        <option value="quick">Cloudflare 临时隧道</option><option value="fixed">Cloudflare 固定隧道</option>
      </select></label>
      {state.mode==='fixed'?<>
        <label>通话域名<input placeholder="call.example.com" value={String(state.hostname||'')} onChange={e=>set('hostname',e.target.value)}/></label>
        <label>本机端口<input type="number" min={1024} max={65535} value={Number(state.port)} onChange={e=>set('port',Number(e.target.value))}/></label>
        <div className="spread"><span>由外部服务运行连接器</span><Switch checked={!!state.external} onChange={v=>set('external',v)} label="外部连接器"/></div>
        {!state.external&&<label>隧道令牌<input type="password" autoComplete="off" value={String(state.token||'')} placeholder={current.hasToken?'留空沿用已保存的令牌':''} onChange={e=>set('token',e.target.value)}/></label>}
      </>:<p>邀请时自动申请临时地址，通话结束后关闭。电脑通话不需要隧道。</p>}
      <p className="hint">这里只用于接听电话。手机管理请使用独立的 HTTPS 入口。</p>
      <div className="btn-row">
        {current.mode==='fixed'&&<><button disabled={disabled} onClick={()=>send('test')}>测试已保存的连接</button><button disabled={disabled} className="danger plain" onClick={()=>confirm('清除固定隧道及令牌？')&&send('clear')}>清除</button></>}
        <button disabled={disabled} className="primary" onClick={()=>send('save')}>{busy&&<Spinner/>}保存</button>
      </div>
    </div></Modal>;
}
function Tuning(props:LocalForm){
  const {draft:tuning,set:update,submit,disabled,warning}=useLocalForm('nativeVoice',props);
  return <Modal title="原生声音微调" close={props.close}><div className="stack">
    {warning}
    {Object.entries({gain:'增益（dB）',pace:'语速',pitch:'音高'}).map(([k,name])=>
      <label key={k}>{name}<input type="number" min={k==='gain'?-12:-2} max={k==='gain'?12:2} value={Number(tuning[k])} onChange={e=>update(k,Number(e.target.value))}/></label>)}
    {Object.entries({eagerness:['响应倾向',{low:'低',medium:'中',high:'高'}],tone:['语气',{auto:'自然',soft:'轻声',bright:'明快',calm:'沉稳',clear:'清晰',warm:'温暖'}]} as const)
      .map(([key,[label,groups]])=><label key={key}>{label}<select value={String(tuning[key])} onChange={e=>update(key,e.target.value)}>
        {Object.entries(groups).map(([k,name])=><option key={k} value={k}>{name}</option>)}
      </select></label>)}
    <label>补充说明<textarea value={String(tuning.style)} maxLength={480} rows={3} onChange={e=>update('style',e.target.value)}/></label>
    <button className="primary" disabled={disabled} onClick={()=>submit({action:'save',tuning},'声音设置已保存。')}>保存</button>
  </div></Modal>;
}

export function SettingsPanel({view}:Props){
  const {current:c,can,me,call,navigate,refresh,flash}=useBoard(),{busy,perform}=useWork();
  const {item,error,reload,setItem}=useFetch<Settings>(pathFor(c.id,'/settings'),[view,c.state.run,c.state.phase,c.state.call.phase,c.revision].join('-'),view==='bili'?2100:0);
  const [editor,show]=useState<'voices'|'phone'|'native'|''>(''),[studio,setStudio]=useState('');
  const [reset,redraw]=useState(0);
  if(!item)return <Load error={error} retry={reload}/>;
  const {preferences:p={},choices={},ranges={},engines,revision,call:invite={phase:'idle'} as Call}=item;
  const isLive=speaking.includes(invite.phase);
  const close=()=>{show('');reload();};
  const save=(name:string,value:Values[string])=>perform(async()=>{
    if(value===true&&['biliComments','biliReplies'].includes(name)&&!confirm('确认允许这位伙伴在 B 站公开发言？'))return;
    try{
      const updated=await command<Settings>(c.id,'preference',{name,value,revision});
      setItem({...item,...updated});await refresh();
      if(isLive)flash('已保存，下次通话生效。');
    }finally{redraw(n=>n+1);reload();}
  });
  const group=(label:string,fields:string[],desc?:string)=>{
    const available=fields.filter(k=>Object.hasOwn(p,k));
    if(!available.length)return null;
    return <Card title={label}>{desc&&<p className="hint">{desc}</p>}
      {available.map(k=>{
        const selected=choices[k]?.find(row=>row.id===p[k]);
        const hint=hints[k]||selected?.hint;
        return <div className="setting" key={k}><div><b>{labels[k]||k}</b>{hint&&<small>{hint}</small>}</div>
          {typeof p[k]==='boolean'?<Switch label={labels[k]} checked={!!p[k]} disabled={busy} onChange={v=>save(k,v)}/>:
            ranges[k]?<NumberField key={String(p[k])+reset} value={Number(p[k])} name={k} range={ranges[k]} disabled={busy} save={v=>save(k,v)}/>:
            <select aria-label={labels[k]} value={String(p[k])} onChange={e=>save(k,e.target.value)} disabled={busy||!choices[k]?.length}>
              {!selected&&<option value={String(p[k])}>{String(p[k])||'未选择'}</option>}
              {choices[k]?.map(opt=><option disabled={opt.disabled} key={opt.id} value={opt.id}>{opt.name}</option>)}
            </select>}
        </div>;
      })}
    </Card>;
  };
  const retry=<button className="icon" title="刷新" aria-label="刷新" onClick={reload}><RefreshCw/></button>;
  if(view==='preferences')return <>
    <Heading title="偏好设置" caption={'仅对 '+c.name+' 生效，修改后自动保存。'}>{retry}</Heading>
    {!c.state.running?<Card><p>请先启动伙伴。</p></Card>:<>
      {group('聊天与主动联系',['multiReply','proactive','browsePreference'])}
      {group('联网搜索',['webMode','searchEngine'])}
      {group('QQ 语音',['qqVoice','qqVoiceLanguage','qqTtsZh','qqTtsJa','qqVoiceResident','qqVoiceCaption'])}
      <Card><LinkRow title="通话偏好" desc="声音、主动搭话、画面与录制" icon={Phone} onClick={()=>navigate('call')}/></Card></>}
  </>;
  if(view==='bili')return <>
    <Heading title="B 站" caption="浏览、分享和公开回复分别控制。">{retry}</Heading>
    <Card title="账号">
      {p.biliEnabled===undefined?<p>当前没有加载 B 站插件。请确认伙伴已联网、服务已配置，且启动时没有禁用 B 站。</p>:<>
        <div className="spread"><span>{item.bili?.signed?(item.bili.name||'已登录'):'游客模式'}</span>
          <div className="btn-row">{(item.bili?.signed?['logout']:item.bili?.matrix?['cancel']:['login']).concat(item.bili?.paused?['resume']:[]).map(action=>
            <button key={action} disabled={busy} onClick={()=>perform(async()=>{
              if(action==='logout'&&!confirm('确认退出这位伙伴的 B 站账号？'))return;
              await command(c.id,'bili',{action});reload();
            })}>{({login:'扫码登录',cancel:'取消',logout:'退出登录',resume:'继续浏览'} as Record<string,string>)[action]}</button>)}</div></div>
        {item.bili?.matrix&&<div className="stack center"><QR matrix={item.bili.matrix}/><p>用 B 站专用账号扫码。</p></div>}
      </>}
    </Card>
    {group('浏览与互动',['biliEnabled','biliSharing','biliReplies','biliComments'])}
  </>;
  if(view==='components'){
    const list:Record<string,boolean>={'SenseVoice':engines.asr,'Qwen3-ASR':engines.qwenAsr,'Irodori TTS':engines.models.irodori,
      'Breeze TTS 2 INT4':engines.models['breeze-int4'],'Breeze TTS 2 原版':engines.models.breeze,
      ...(engines.models.voxcpm?{'VoxCPM 2':true}:{}),'向量记忆':c.state.stats.retrieval==='本地向量 + 关键词'};
    return <><Heading title="本地组件" caption="显示运行后台的电脑上可用的组件。">{retry}</Heading>
      <Card title="语音与记忆">{Object.entries(list).map(([k,ready])=><LinkRow key={k} icon={k==='向量记忆'?Box:k.includes('Voice')||k.includes('ASR')?Mic:AudioLines}
        title={k} extra={<span className={'tag '+(ready?'positive':'')}>{ready?<><Check/>可用</>:'未加载'}</span>}/>)}</Card>
      <Card title="通话形象"><LinkRow icon={ScanFace} title="Live2D" desc="前往通话中心管理动态形象。" onClick={()=>navigate('call')}/></Card>
    </>;
  }
  const url=localLink(invite.localUrl)??(invite.phoneUrl?.startsWith('https://')?invite.phoneUrl:undefined);
  const ok=c.state.running&&!c.state.offline&&can('call')&&c.state.stats.callAvailable;
  return <>
    <Heading title="通话中心" caption="接听、声音和画面设置">{retry}</Heading>
    <Card extra="call-card">
      <div className="spread"><div className="btn-row"><span className="tile"><Phone/></span><h2>{c.name}</h2></div><Badge c={c}/></div>
      {isLive?<div className="stack section-pad">
        <b>{{opening:'正在准备…',ready:'等待接听',connecting:'正在连接…',active:'通话中'}[invite.phase]}</b>
        {invite.matrix&&!me.remote&&<QR matrix={invite.matrix}/>}
        <div className="btn-row">{url&&<a href={url} target="_blank" rel="noopener noreferrer" className="button primary">打开接听页<ExternalLink/></a>}
          {invite.pet||invite.wake?<p>请在桌宠或托盘里控制这通电话。</p>:(!me.remote||invite.owned)&&<button className="danger" onClick={()=>call('end')}>{invite.phase==='active'?'挂断电话':'取消邀请'}</button>}</div>
      </div>:<>
        <div className="btn-row section-pad">
          {!me.remote&&<><button disabled={!ok} className="primary" onClick={()=>call('desktop-voice')}><Phone/>语音通话</button>
            <button disabled={!ok} onClick={()=>call('desktop-video')}><Video/>视频通话</button></>}
          {can('call')&&<button className={me.remote?'primary':''} disabled={!ok} onClick={()=>call('new')}><Smartphone/>手机接听</button>}
        </div>
        {!ok&&<p className="hint">{!can('call')?'这台设备没有发起通话的权限。':c.state.issue==='noKey'?'请先配置模型与密钥。':!c.state.running?'请先启动伙伴。':'请确认后台已联网，并配置了通话模型。'}</p>}
      </>}
    </Card>
    {can('edit')&&<>
      {!me.remote&&<Card title="声音与形象">
        <LinkRow icon={AudioLines} title="编辑声线" desc="导入、试听和调整所有伙伴共用的声线" onClick={()=>show('voices')}/>
        {!c.state.offline&&<LinkRow icon={ScanFace} title="Live2D 形象" desc="预览和编辑表情与动作" onClick={()=>perform(async()=>{
          const result=await command<{localUrl:string}>(c.id,'avatarStudio');
          setStudio(localLink(result.localUrl)||'');
        })}/>}
        {studio&&<a className="button subtle" href={studio} target="_blank" rel="noopener noreferrer">打开形象工作室<ExternalLink/></a>}
        {item.native?.tuning&&!c.state.offline&&!c.localAsr&&c.callSource==='api'&&<LinkRow icon={SlidersHorizontal} title="原生声音微调" onClick={()=>show('native')}/>}
      </Card>}
      {group('通话声音',['callSound','ttsZh','ttsJa','voiceChoice','captionModel'],isLive?'修改将在下次通话生效。':'不同伙伴可以单独选择声线。')}
      {group('主动搭话',['topicsEnabled','topicIdeas','topicQuiet','topicInterval','topicCooldown'])}
      {group('变声',['rvcModel','rvcIndex','rvcIndexRate','rvcPitch'])}
      {group('语音识别',['asrModel','senseLanguage','asrPauseMs'])}
      {group('画面理解',['sightActive','sightIdle','sightCameraEdge','sightScreenEdge'],'只影响辅助模型抽帧。画面保持原比例，最长边越大，通常用量越高。')}
      {group('时长、摄像头和录制',['callMinutes','inviteMinutes','cameraMode','autoRecord'])}
      {group('播放与性能',['modelStreaming','audioStreaming','callTiming'])}
      {!me.remote&&item.phone&&!c.state.offline&&<Card><LinkRow icon={Smartphone} title="手机通话连接" desc={item.phone.mode==='fixed'?'固定隧道':'临时隧道'} onClick={()=>show('phone')}/></Card>}
    </>}
    {editor==='voices'&&<VoiceEditor settings={item} reload={reload} close={close}/>}
    {editor==='phone'&&<Route initial={item.phone!} revision={revision} close={close}/>}
    {editor==='native'&&<Tuning initial={item.native.tuning} revision={revision} close={close}/>}
    {busy&&<div className="working"><Spinner/>正在处理</div>}
  </>;
}
