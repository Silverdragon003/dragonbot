import {useState} from 'react';
import {AudioLines,Box,Check,Cpu,ExternalLink,Link2,Mic,Monitor,Phone,RefreshCw,ScanFace,SlidersHorizontal,Smartphone,Video} from 'lucide-react';
import {ApiError,command,hostLabel,invitationLink,localLink,pathFor,type Call,type Settings,type Values} from './api';
import {Badge,Card,Heading,LinkRow,Load,Modal,QR,Spinner,Switch,useBoard,useDirty,useFetch,useWork} from './shared';
import {VoiceEditor} from './voices';
import {CallCenter} from './call-center';
import {soundSelection} from './call-sound';
import {ProxyEditor} from './proxy';
import {ApplicationPreferences,SearchPreferences} from './preferences';

const labels:Record<string,string>={
  multiReply:'自然连发',proactive:'主动聊天',browsePreference:'主动联网',
  qqVoice:'QQ 语音回复',qqVoiceCaption:'附带中文',qqVoiceLanguage:'回复语言',qqVoiceResident:'保持模型常驻',qqTtsZh:'中文声线',qqTtsJa:'日语声线',
  callSound:'默认声音',ttsZh:'中文声线',ttsJa:'日语声线',voiceChoice:'原生声线',captionModel:'字幕翻译',rvcModel:'变声模型',rvcIndex:'声线索引',
  rvcPitch:'变调',rvcIndexRate:'索引强度',topicsEnabled:'主动搭话',topicIdeas:'奇思妙想',topicQuiet:'双方安静多久后搭话',topicInterval:'判断间隔',
  topicCooldown:'说完后的冷却',sightActive:'说话时的看图间隔',sightIdle:'安静时的看图间隔',sightCameraEdge:'摄像头最长边',sightScreenEdge:'屏幕共享最长边',
  asrModel:'本地语音识别',senseLanguage:'识别语言',asrPauseMs:'断句等待',callTiming:'性能计时',audioStreaming:'语音流式播放',modelStreaming:'模型流式回复',
  inviteMinutes:'邀请有效期',callMinutes:'最长通话',cameraMode:'手机摄像头',autoRecord:'自动录制',
  biliEnabled:'浏览视频',biliSharing:'B 站私聊推荐',biliReplies:'自动回复提及和评论',biliComments:'主动发布新评论'
};
const hints:Record<string,string>={
  topicIdeas:'允许她偶尔聊起你们没谈过的新点子。',topicsEnabled:'无论有没有画面，她都可以接着对话和回忆聊。',audioStreaming:'只对支持流式播放的语音合成器生效。',
  biliReplies:'回复会公开显示在视频下。',biliComments:'使用已登录的账号公开发言。',autoRecord:'录音录像单独设置，与保留通话记忆无关。'
};
function qqHint(key:string,p:Values,stats:Values,online:boolean){
  const zh=p.qqVoiceLanguage==='zh';
  switch(key){
    case 'multiReply':return p.multiReply?'闲聊时可以分成 1–3 条发，你接话她就停。':'尽量合成一条回复，内容太长时才分条。';
    case 'proactive':
      if(!p.proactive)return '已暂停，只在你发消息时回复。';
      if(!online)return '连接 QQ 后可在每天 09:00–23:00 主动发消息。';
      return stats.waiting?'正在等你回话，收到回复前不会追发。':'每天 09:00–23:00，没收到回复就不追发。';
    case 'browsePreference':
      if(!p.browsePreference)return '主动聊天时不查网页。';
      if(!p.proactive)return '已随主动聊天暂停，保留当前选择。';
      if(p.webMode!=='auto')return '在「偏好设置」把联网搜索切到「按需」后生效。';
      return online&&typeof stats.browsed==='number'&&typeof stats.browseLimit==='number'?
        '偶尔逛逛公开话题，今天已查 '+stats.browsed+' / '+stats.browseLimit+' 次。':'主动聊天时偶尔看看公开话题。';
    case 'biliSharing':
      if(!online)return '连接 QQ 后可接收视频推荐。';
      if(!p.biliEnabled)return '在「B 站」页开启「浏览视频」后生效。';
      if(p.webMode!=='auto')return '在「偏好设置」把联网搜索切到「按需」后生效。';
      if(!p.proactive||!p.browsePreference)return '开启「主动聊天」和「主动联网」后生效。';
      return '在 QQ 私聊里分享视频，没收到回复就不追发。';
    case 'qqVoice':
      if(!p.qqVoice||!online)return '用本机声线回复简短私聊，指令、链接和长内容仍发文字。';
      if(stats.qqVoiceReady===false)return '本机配音还没就绪，请检查声线和配音组件。暂用文字回复。';
      if(stats.qqVoicePhase==='loading')return '正在加载'+(zh?'中文':'日语')+'声线…';
      if(stats.qqVoicePhase==='failed')return '声线加载失败，下次回复时会重试。';
      if(stats.qqVoiceIssue==='speech')return '语音合成失败，已改用文字。';
      if(['upload','rejected'].includes(String(stats.qqVoiceIssue)))return 'QQ 未接收语音，已改用文字。';
      return zh?'用中文语音回复短消息。':'用日语语音回复短消息。';
    case 'qqVoiceResident':return p.qqVoiceResident?'回复更快，会占用内存和显存。同模型、同声线可共用。':
      '按需加载，合成后释放。其他伙伴仍在用时会保留。';
    case 'qqVoiceCaption':return zh?'语音后另发一条中文原文。':'语音后另发一条中文译文。';
  }
}
const unit=(name:string)=>name.endsWith('Minutes')?'分钟':name==='rvcPitch'?'半音':'秒';
const speaking=['opening','ready','connecting','active'];
type Props={view:'call'|'preferences'|'components'|'bili'|'qq',dialing?:boolean};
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
      if(params.action!=='test')close();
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
  return <Modal title="手机通话连接" busy={busy} close={props.close}>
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
  const {draft:tuning,set:update,submit,disabled,busy,warning}=useLocalForm('nativeVoice',props);
  return <Modal title="原生声音微调" busy={busy} close={props.close}><div className="stack">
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

function ProjectVoices({settings,available,calling,close}:{settings:Settings,available:boolean,calling:boolean,close:()=>void}){
  const {current}=useBoard();
  const {draft,set,submit,disabled,busy,warning}=useLocalForm('nativeVoice',{
    initial:{name:'',voiceId:''},revision:settings.revision,close
  });
  const [voices]=useState(()=>settings.native.choices.filter(v=>/^v[a-f0-9]{16}$/.test(v.id)));
  const [selected]=useState(settings.preferences.voiceChoice);
  const name=String(draft.name).trim(),voiceId=String(draft.voiceId).trim();
  const idValid=/^voice[_-][a-zA-Z0-9_-]{8,160}$/.test(voiceId);
  const duplicate=voices.some(v=>v.name===name);
  const locked=disabled||!available||calling;
  const remove=(choice:string,label:string)=>{
    const change=choice===selected?'解除后原生声线会切回 Marin。':'';
    if(confirm('解除「'+current.name+'」与「'+label+'」的关联？'+change+'OpenAI 项目中的声线会保留。'))
      return submit({action:'remove',choice,confirmed:true},'已解除本机关联，项目中的声线仍保留。');
  };
  return <Modal title="项目原生声线" busy={busy} close={close}><div className="stack">
    {warning||(!available?<p className="notice">当前无法管理原生声线，请确认伙伴已启动并使用 OpenAI API 的 GPT-Live 通话。</p>:
      calling&&<p className="notice">请先结束通话或取消邀请，再调整声线关联。</p>)}
    <p>仅为「{current.name}」关联已有的 OpenAI 项目声线。关联后会自动选用，首次使用时才会验证权限。</p>
    <label>声线名称<input value={String(draft.name)} maxLength={32} placeholder="给这条声线起个名字"
      onChange={e=>set('name',e.target.value)}/></label>
    {duplicate&&<p className="error" role="alert">已有同名声线，请换个名字。</p>}
    <label>声线 ID<input value={String(draft.voiceId)} maxLength={166} autoComplete="off" spellCheck={false}
      placeholder="voice_… 或 voice-…" onChange={e=>set('voiceId',e.target.value)}/></label>
    {voiceId&&!idValid?<p role="alert" className="error">请检查声线 ID，需以 voice_ 或 voice- 开头。</p>:
      <p className="hint">使用同一 OpenAI 项目的声线 ID。这里无需填写 API 密钥。</p>}
    <button className="primary" disabled={locked||!name||!idValid||duplicate||voices.length>=100}
      onClick={()=>submit({action:'link',name,voiceId,confirmed:true},'已关联并选用「'+name+'」。')}>关联并选用</button>
    {voices.length>0&&<>
      <h3>已关联的声线</h3>
      {voices.length>=100&&<p className="hint">已达到 100 条上限，解除一条关联后可继续添加。</p>}
      {(name||voiceId)&&<p className="hint">先清空上面的输入，再解除已有声线。</p>}
      {voices.map(v=><div key={v.id} className="setting">
        <div><b>{v.name}</b>{selected===v.id&&<small>当前原生声线</small>}</div>
        <button className="danger plain" disabled={locked||!!name||!!voiceId}
          aria-label={'解除「'+v.name+'」的关联'} onClick={()=>remove(v.id,v.name)}>解除关联</button>
      </div>)}
    </>}
  </div></Modal>;
}

export function SettingsPanel({view,dialing=false}:Props){
  const {current:c,can,me,call,navigate,refresh,flash,roster}=useBoard(),{busy,perform}=useWork();
  const cap=!me.remote?roster.capabilities:undefined;
  const {item,error,reload,setItem}=useFetch<Settings>(pathFor(c.id,'/settings'),[view,c.state.run,c.state.phase,c.state.call.phase,c.revision].join('-'),view==='bili'?2100:0);
  const [editor,show]=useState<'voices'|'phone'|'native'|'project'|''>(''),[studio,setStudio]=useState('');
  const [reset,redraw]=useState(0);
  const [preview,refreshPreview]=useState(0);
  if(!item)return <Load error={error} retry={reload}/>;
  const {preferences:p={},choices={},ranges={},revision,call:invite={phase:'idle'} as Call}=item;
  const isLive=speaking.includes(invite.phase);
  const close=()=>{show('');reload();};
  const save=(name:string,value:Values[string])=>perform(async()=>{
    if(value===true&&['biliComments','biliReplies'].includes(name)&&!confirm('确认允许这位伙伴在 B 站公开发言？'))return;
    try{
      const updated=await command<Settings>(c.id,'preference',{name,value,revision});
      setItem({...item,...updated});await refresh();
      if(isLive&&view==='call')flash('已保存，下次通话生效。');
    }finally{redraw(n=>n+1);reload();}
  });
  const group=(label:string,fields:string[],desc?:string,action?:React.ReactNode)=>{
    const available=fields.filter(k=>Object.hasOwn(p,k));
    if(!available.length)return null;
    return <Card title={label} action={action}>{desc&&<p className="hint">{desc}</p>}
      {available.map(k=>{
        const selected=choices[k]?.find(row=>row.id===p[k]);
        const localVoice=['ttsJa','ttsZh','qqTtsJa','qqTtsZh'].includes(k);
        const fallback=localVoice?(p[k]?'已选声线暂不可用':choices[k]?.length?'未选择':'暂无可用声线'):(String(p[k])||'未选择');
        const hint=localVoice&&!choices[k]?.length?
          (me.remote?'请在电脑上检查配音组件。':'请在本地组件中检查配音引擎，或在编辑声线中导入参考音。'):
          qqHint(k,p,c.state.stats,c.state.stats.qqState==='online'&&!c.qqPaused&&!c.state.offline)||hints[k]||selected?.hint;
        return <div className="setting" key={k}><div><b>{labels[k]||k}</b>{hint&&<small>{hint}</small>}</div>
          {typeof p[k]==='boolean'?<Switch label={labels[k]} checked={!!p[k]} disabled={busy} onChange={v=>save(k,v)}/>:
            ranges[k]?<NumberField key={String(p[k])+reset} value={Number(p[k])} name={k} range={ranges[k]} disabled={busy} save={v=>save(k,v)}/>:
            <select aria-label={labels[k]} value={String(p[k])} onChange={e=>save(k,e.target.value)} disabled={busy||!choices[k]?.length}>
              {!selected&&<option value={String(p[k])} disabled>{fallback}</option>}
              {choices[k]?.map(opt=><option disabled={opt.disabled} key={opt.id} value={opt.id}>{opt.name}</option>)}
            </select>}
        </div>;
      })}
    </Card>;
  };
  const retry=<button className="icon" title="刷新" aria-label="刷新" onClick={()=>{reload();refreshPreview(n=>n+1);}}><RefreshCw/></button>;
  const qqChinese=p.qqVoiceLanguage==='zh',qqVoiceKey=qqChinese?'qqTtsZh':'qqTtsJa';
  const qqVoiceId=p[qqVoiceKey]==='@call'?p[qqChinese?'ttsZh':'ttsJa']:p[qqVoiceKey];
  const qqPreferences=()=>!c.state.running?<Card><p>启动伙伴后可以调整 QQ 私聊设置。</p></Card>:<>
    {group('聊天',['multiReply','proactive','browsePreference',...(!me.remote&&roster.plugins?.includes('bilibili')?['biliSharing']:[])])}
    {group('语音',['qqVoice','qqVoiceLanguage',qqVoiceKey,'qqVoiceResident','qqVoiceCaption'],undefined,
      !me.remote&&<button className="plain" onClick={()=>show('voices')}><AudioLines/>编辑声线</button>)}
  </>;
  if(view==='qq')return <>
    {qqPreferences()}
    {editor==='voices'&&<VoiceEditor settings={item} initialId={String(qqVoiceId??'')} reload={reload} close={close}/>}
  </>;
  if(view==='preferences')return <div className="preferences-page">
    <Heading title="偏好设置"><div className="btn-row">
      <button className="plain" onClick={()=>navigate('call')}><Phone/>通话偏好</button>{retry}
    </div></Heading>
    {me.remote?qqPreferences():<ProxyEditor/>}
    <SearchPreferences settings={item} busy={busy} save={save}/>
    {!me.remote&&window.dragonDesktop&&<ApplicationPreferences/>}
  </div>;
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
    const titles={sensevoice:'SenseVoice',qwen:'Qwen3-ASR',irodori:'Irodori TTS','breeze-int4':'Breeze TTS 2 INT4',
      breeze:'Breeze TTS 2 原版',voxcpm:'VoxCPM 2',memory:'记忆检索'};
    const status={detected:'已检测到',missing:'未检测到',unknown:'未报告',pending:'待加载',vector:'向量 + 关键词',keyword:'仅关键词'};
    const desktop=!!window.dragonDesktop;
    const login=cap?.system==='win32'?'登录启动可在桌面端的「偏好设置」中查看。':'';
    const preview=cap?.container?'容器只提供后台和 Web 管理，不包含桌宠或登录启动。':
      (desktop?'已打开 Electron 桌面预览。':'桌宠和本地唤醒需要 Electron 桌面预览。')+
      (cap?.system==='linux'?'桌面仅在虚拟 X11 环境验证，Wayland 和真实设备待测。':
        cap?.desktop==='unverified'?'本平台桌面功能尚未实机验证。':'')+login;
    return <><Heading title="本地组件" caption={hostLabel(cap)+' · '+c.name}>{retry}</Heading>
      <div className="columns">
        <Card title="语音与记忆">
          <p className="hint">{c.state.running?'语音组件按伙伴启动时的检查结果显示。安装后请重新加载伙伴。':'启动伙伴后可查看检测结果。'}</p>
          {(Object.keys(titles) as (keyof typeof titles)[]).map(key=>{
            const value=item.components?.[key]??'unknown';
            if(key==='voxcpm'&&value!=='detected')return null;
            const yes=value==='detected'||value==='vector';
            return <LinkRow key={key} icon={key==='memory'?Box:key==='sensevoice'||key==='qwen'?Mic:AudioLines}
              title={titles[key]} extra={<span className={'tag '+(yes?'positive':'')}>{yes&&<Check/>}{status[value]}</span>}/>;
          })}
        </Card>
        <Card title="运行环境">
          <LinkRow icon={Cpu} title="本地推理" desc={(cap?.container?'模型和运行环境需单独挂载。':'')+
            '这里只检查组件文件，未测试 GPU 或实际合成。可到「通话中心 → 编辑声线」试听。'}/>
          <LinkRow icon={Video} title="通话设备" desc="麦克风、摄像头和屏幕共享由接听设备授权。管理页不会请求这些权限。"/>
          <LinkRow icon={Monitor} title="桌面功能" desc={preview} onClick={desktop?()=>navigate('desktop'):undefined}/>
          <LinkRow icon={ScanFace} title="Live2D" desc="前往通话中心管理动态形象。" onClick={()=>navigate('call')}/>
        </Card>
      </div>
    </>;
  }
  const url=invitationLink(invite);
  const ok=c.state.running&&!c.state.offline&&can('call')&&c.state.stats.callAvailable;
  const missingCallKey=!me.remote&&!c.state.offline&&c.callSource==='api'&&c.hasOpenAI===false;
  const nativeAvailable=!me.remote&&c.enabled&&c.state.running&&c.state.phase==='running'&&!c.state.offline&&
    !c.state.apply&&c.state.stats.callAvailable===true&&c.callSource==='api'&&c.localAsr===false&&c.hasOpenAI===true&&!!item.native?.tuning;
  const missing:string[]=[];
  if(ok&&!me.remote&&c.localAsr&&item.components){
    const asr=choices.asrModel?.find(row=>row.id===p.asrModel);
    if(asr?.disabled&&item.components[asr.id==='sensevoice'?'sensevoice':'qwen']==='missing')missing.push(asr.name);
    if(!item.components.voxcpm&&item.components.irodori==='missing'&&
      item.components.breeze==='missing'&&item.components['breeze-int4']==='missing')missing.push('中文或日语配音');
  }
  const controls=<>
      {isLive?<div className="stack section-pad">
        <b>{{opening:'正在准备…',ready:'等待接听',connecting:'正在连接…',active:'通话中'}[invite.phase]}</b>
        {invite.matrix&&!me.remote&&<QR matrix={invite.matrix}/>}
        {invite.matrix&&window.dragonDesktop&&<p>请用手机扫码接听。</p>}
        <div className="btn-row">{url&&<a href={url} target="_blank" rel="noopener noreferrer" className="button primary">打开接听页<ExternalLink/></a>}
          {invite.pet||invite.wake?<p>请在桌宠或托盘里控制这通电话。</p>:(!me.remote||invite.owned)&&<button className="danger" onClick={()=>call('end')}>{invite.phase==='active'?'挂断电话':'取消邀请'}</button>}</div>
      </div>:<>
        <div className="btn-row section-pad">
          {!me.remote&&<><button disabled={!ok} className="primary" onClick={()=>call('desktop-voice')}><Phone/>语音通话</button>
            <button disabled={!ok} onClick={()=>call('desktop-video')}><Video/>视频通话</button></>}
          {can('call')&&<button className={me.remote?'primary':''} disabled={!ok} onClick={()=>call('new')}><Smartphone/>手机接听</button>}
        </div>
        {!ok&&<p className="hint">{!can('call')?'这台设备没有发起通话的权限。':c.state.issue==='noKey'?'请先配置模型与密钥。':
          !c.state.running?'请先启动伙伴。':missingCallKey?'通话还缺 OpenAI 密钥。可在「模型与密钥」里填写或更换通话服务，聊天不受影响。':
          '请确认后台已联网，并配置了通话模型。'}</p>}
        {missing.length>0&&<div className="notice">后台未检测到{missing.join('、')}，接听前请先检查配置。
          <button className="plain" onClick={()=>navigate('components')}>查看本地组件</button></div>}
        {cap?.container&&<p className="hint">电脑接听和形象工作室需要在宿主机访问各自的本地端口。只转发管理页时无法打开，可在 Linux 上使用主机网络模式。</p>}
      </>}
  </>;
  const sound=soundSelection(item,c);
  const editLocal=sound.tts&&Object.hasOwn(p,sound.key);
  const editNative=sound.mode==='native'&&!sound.fixed&&nativeAvailable;
  return <>
    <Heading title="通话中心" caption="接听、声音和画面设置">{retry}</Heading>
    {me.remote?<Card extra="call-card">
      <div className="spread"><div className="btn-row"><span className="tile"><Phone/></span><h2>{c.name}</h2></div><Badge c={c}/></div>
      {controls}
    </Card>:<CallCenter settings={item} save={save} revision={preview} active={invite.phase==='active'||c.state.call.phase==='active'}
      disabled={busy||dialing||isLive||!!editor||speaking.includes(c.state.call.phase)||!can('edit')}
      onEdit={can('edit')?()=>show('voices'):undefined} onTune={nativeAvailable?()=>show('native'):undefined}>
      {controls}
    </CallCenter>}
    {can('edit')&&<>
      {!me.remote&&(editLocal||!c.state.offline)&&<Card title="声音与形象">
        {!c.state.offline&&<LinkRow icon={ScanFace} title="Live2D 形象" desc="预览和编辑表情与动作" onClick={()=>perform(async()=>{
          const result=await command<{localUrl:string}>(c.id,'avatarStudio');
          setStudio(localLink(result.localUrl)||'');
        })}/>}
        {studio&&<a className="button subtle" href={studio} target="_blank" rel="noopener noreferrer">打开形象工作室<ExternalLink/></a>}
        {editLocal&&<LinkRow icon={AudioLines} title={sound.mode==='ja'?'编辑日语声线':'编辑中文声线'}
          desc="管理参考音、配音模型和语气" onClick={()=>show('voices')}/>}
        {editNative&&<>
          <LinkRow icon={Link2} title="项目原生声线" desc="为这位伙伴关联已有的 OpenAI 声线" onClick={()=>show('project')}/>
          <LinkRow icon={SlidersHorizontal} title="原生声音微调" onClick={()=>show('native')}/>
        </>}
      </Card>}
      {sound.vc&&!me.remote&&group('变声',['rvcIndex','rvcIndexRate','rvcPitch'])}
      {me.remote?group('通话声音',['callSound',sound.key,'captionModel'],isLive?'修改将在下次通话生效。':'不同伙伴可以单独选择声线。'):
        group('字幕翻译',['captionModel'])}
      {group('主动搭话',['topicsEnabled','topicIdeas','topicQuiet','topicInterval','topicCooldown'])}
      {group('语音识别',['asrModel','senseLanguage','asrPauseMs'])}
      {group('画面理解',['sightActive','sightIdle','sightCameraEdge','sightScreenEdge'],'只影响辅助模型抽帧。画面保持原比例，最长边越大，通常用量越高。')}
      {group('时长、摄像头和录制',['callMinutes','inviteMinutes','cameraMode','autoRecord'])}
      {group('播放与性能',['modelStreaming','audioStreaming','callTiming'])}
      {!me.remote&&item.phone&&!c.state.offline&&<Card><LinkRow icon={Smartphone} title="手机通话连接" desc={item.phone.mode==='fixed'?'固定隧道':'临时隧道'} onClick={()=>show('phone')}/></Card>}
    </>}
    {editor==='voices'&&<VoiceEditor settings={item} initialId={String(p[sound.key]??'')} reload={reload} close={close}/>}
    {editor==='phone'&&<Route initial={item.phone!} revision={revision} close={close}/>}
    {editor==='native'&&<Tuning initial={item.native.tuning} revision={revision} close={close}/>}
    {editor==='project'&&!me.remote&&<ProjectVoices settings={item} available={nativeAvailable} calling={isLive||speaking.includes(c.state.call.phase)} close={close}/>}
    {busy&&<div className="working"><Spinner/>正在处理</div>}
  </>;
}
