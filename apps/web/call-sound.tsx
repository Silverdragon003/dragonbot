import {useCallback,useId,useLayoutEffect,useRef,useState} from 'react';
import {AudioLines,Play,Square} from 'lucide-react';
import {ApiError,command,message,type Companion,type Settings,type Values} from './api';
import {Spinner,useBoard} from './shared';
import './call-sound.css';

type Props={
  settings:Settings,save:(name:string,value:Values[string])=>void,disabled:boolean,
  onMouth:(level:number)=>void,onEdit?:()=>void,onTune?:()=>void
};
type Sample='reference'|'tts'|'native'|'vc';
type Job={
  id:string,trialId:string,pending:boolean,context:AudioContext,source?:AudioBufferSourceNode,timer?:number
};
const engines:Record<string,string>={irodori:'Irodori',voxcpm:'VoxCPM 2',breeze:'Breeze TTS 2','breeze-int4':'Breeze TTS 2 INT4'};
const sampleLabels={reference:'参考音',tts:'合成试听',native:'试听原生',vc:'试听变声'};
const errors:Record<string,string>={
  cancelled:'试听已取消，通话和 QQ 语音会优先处理。',busy:'声线正在使用中，请稍后试听。',
  missing:'请检查本机声线文件和合成组件。',noVoice:'找不到该声线的本机样本，请重新选择。',
  noModel:'请检查所选模型是否已安装。',unavailable:'暂时无法试听，请检查本机声音组件。',
  failed:'试听失败，请检查声线文件和模型。'
};

// Unlock playback on the click itself. Decode only after checking ownership,
// then check again because a voice change can happen during decoding.
function useAudition(id:string,selection:string,locked:boolean,onMouth:Props['onMouth']){
  const active=useRef<Job|null>(null),mouth=useRef(onMouth);
  const [state,set]=useState<{kind?:Sample,playing?:boolean,error?:string}>({});
  useLayoutEffect(()=>{mouth.current=onMouth;},[onMouth]);
  const stop=useCallback((error?:string)=>{
    const job=active.current;
    if(job){
      active.current=null;
      clearInterval(job.timer);
      if(job.source){job.source.onended=null;job.source.stop();}
      void job.context.close().catch(()=>{});
      mouth.current(0);
      if(job.pending)void command(job.id,'audition',{cancel:true,trialId:job.trialId}).catch(()=>{});
    }
    set({error});
  },[]);
  useLayoutEffect(()=>{
    const hide=()=>stop();
    const visibility=()=>{if(document.hidden)stop();};
    window.addEventListener('pagehide',hide);
    document.addEventListener('visibilitychange',visibility);
    return ()=>{
      window.removeEventListener('pagehide',hide);
      document.removeEventListener('visibilitychange',visibility);
      stop();
    };
  },[id,selection,locked,stop]);
  async function start(kind:Sample,voiceId:string,language:string){
    if(active.current){stop();return;}
    if(locked||document.hidden)return;
    let context:AudioContext;
    try{context=new AudioContext();}
    catch{stop('无法启动播放，请检查声音输出。');return;}
    const trialId=crypto.randomUUID(),job:Job={id,trialId,context,pending:true};
    active.current=job;
    set({kind});
    try{
      const params={trialId,voiceId,...(kind==='tts'?{language}:{mode:kind})};
      const [,reply]=await Promise.all([context.resume(),command<{sound:string}>(id,'audition',params)]);
      if(active.current!==job)return;
      job.pending=false;
      const raw=atob(reply.sound),bytes=new Uint8Array(raw.length);
      for(let i=0;i<raw.length;i++)bytes[i]=raw.charCodeAt(i);
      const buffer=await context.decodeAudioData(bytes.buffer);
      if(active.current!==job)return;
      const source=context.createBufferSource(),meter=context.createAnalyser();
      source.buffer=buffer;
      source.connect(meter).connect(context.destination);
      meter.fftSize=2048;
      const samples=new Float32Array(meter.fftSize);
      source.onended=()=>{if(active.current===job)stop();};
      source.start();
      job.source=source;
      set({kind,playing:true});
      // The portrait receives only the current opening, never a clip or URL.
      job.timer=window.setInterval(()=>{
        if(active.current!==job)return;
        meter.getFloatTimeDomainData(samples);
        let power=0;
        for(const value of samples)power+=value*value;
        const rms=Math.sqrt(power/samples.length);
        mouth.current(context.state==='running'?Math.max(0,Math.min(1,(rms-.003)*7)):0);
      },40);
    }catch(e){
      if(active.current!==job)return;
      if(e instanceof ApiError&&e.code!=='network'&&e.code!=='timeout')job.pending=false;
      stop(e instanceof ApiError?errors[e.code]??message(e):'无法播放这段声音，请检查音频和输出设备。');
    }
  }
  return {state,start,stop};
}

// The picker and the settings below it must use the same fallback after a
// provider change, even while the stored choice still names the old mode.
export function soundSelection(settings:Settings,current:Companion){
  const {preferences:p,choices,voices,engines:installed}=settings;
  const local=current.localAsr===true,subscribed=current.callSource==='subscription';
  const modes=['ja','zh',...(!local?['native']:[]),...(!local&&!subscribed?['vc']:[])]
    .flatMap(id=>(choices.callSound??[]).filter(row=>row.id===id));
  const zhModel=voices.find(v=>v.id===p.ttsZh)?.ttsModels.zh;
  const mode=modes.find(row=>row.id===p.callSound)?.id??
    (subscribed&&p.callSound==='vc'&&!local?'native':local&&zhModel&&installed.models[zhModel]?'zh':'ja');
  const tts=mode==='ja'||mode==='zh',vc=mode==='vc',fixed=subscribed&&!tts;
  const key=mode==='ja'?'ttsJa':mode==='zh'?'ttsZh':'voiceChoice';
  return {mode,modes,tts,vc,fixed,key,local,subscribed};
}

export function CallSound({settings,save,disabled,onMouth,onEdit,onTune}:Props){
  const {current,me}=useBoard(),picker=useId();
  const {preferences:p,choices,voices,engines:installed}=settings;
  const {stats,offline,running,apply,run}=current.state;
  const calling=[settings.call?.phase,current.state.call.phase].some(s=>['opening','ready','connecting','active'].includes(s));
  const locked=disabled||calling||!running||!!apply||me.remote;
  const {mode,modes,tts,vc,fixed,key,local,subscribed}=soundSelection(settings,current);
  const label=mode==='ja'?'日语声线':mode==='zh'?'中文声线':vc?'原声':'原生声线';
  const options=choices[key]??[];
  const voice=options.find(row=>row.id===p[key]);
  const model=voices.find(v=>v.id===voice?.id)?.ttsModels[mode];
  const engine=model&&engines[model],canSynthesize=!!model&&installed.models[model]&&!offline;
  const rvc=choices.rvcModel??[],selectedRvc=rvc.find(row=>row.id===p.rvcModel);
  const canConvert=!!selectedRvc&&stats.rvcReady===true&&!offline;
  const asr=local?choices.asrModel?.find(row=>row.id===p.asrModel):undefined;
  const selection=[run,settings.revision,mode,voice?.id,selectedRvc?.id,offline].join('|');
  const {state,start,stop}=useAudition(current.id,selection,locked,onMouth);
  function change(name:string,value:string){
    if(locked||p[name]===value)return;
    stop();
    save(name,value);
  }
  function listen(kind:Sample,available:boolean,title:string){
    const held=state.kind===kind;
    return <button type="button" className={'sound-play'+(held?' sound-held':'')}
      disabled={locked||!voice||!held&&(!available||!!state.kind)}
      title={held?undefined:title} onClick={()=>voice&&start(kind,voice.id,mode)}>
      {held?state.playing?<Square fill="currentColor"/>:<Spinner/>:
        kind==='tts'?<AudioLines/>:<Play fill="currentColor"/>}
      {held?state.playing?'停止播放':'取消试听':sampleLabels[kind]}
    </button>;
  }
  const title=tts?[asr?.name??(subscribed?'GPT-Live 订阅':mode==='ja'?'日语配音':'中文配音'),engine].filter(Boolean).join(' · '):
    fixed?'GPT-Live 订阅':vc?'实时变声 · RVC':'原生对话 · GPT-Live';
  function description(){
    if(!running)return '请先启动伙伴。';
    if(apply)return apply==='error'?'设置未能生效，请重新加载伙伴。':'正在应用伙伴设置。';
    if(calling)return '结束通话或取消邀请后可试听。';
    if(fixed)return '使用 Codex 默认声线，订阅原声不支持本机试听。';
    if(!voice)return tts?'请在「编辑声线」中导入参考音，或选择可用声线。':'请先选择原生声线。';
    if(tts){
      if(asr?.disabled)return '请安装 '+asr.name+' 或更换语音识别模型。';
      if(!model||!installed.models[model])return '未检测到'+(engine?' '+engine:'配音模型')+'，可先听参考音或更换模型。';
      if(offline)return '离线时可听参考音，联网启动伙伴后可合成试听。';
      return mode==='ja'?'用日语回复，同步显示中文字幕。':'用所选声线说中文，同步显示字幕。';
    }
    if(vc&&!selectedRvc)return '请先选择可用的 RVC 模型，未就绪时通话使用原声。';
    if(vc&&!canConvert)return offline?'联网启动伙伴后可试听变声。':'RVC 尚未就绪，请检查变声模型和索引。';
    if(!voice.hasSample)return '这条原生声线没有本机样本，暂时无法试听。';
    return vc?'用本机原声样本试听变声效果。':'试听播放本机样本，语气和语速在通话时生效。';
  }
  const status=state.kind?(state.playing?
    {reference:'正在播放参考音',tts:'正在播放问候语',native:'正在播放原生样本',vc:'正在播放变声样本'}:
    {reference:'正在读取参考音…',tts:'正在本机合成问候语…',native:'正在读取原生样本…',vc:'正在本机变声…'})[state.kind]:'';
  const edit=tts?onEdit:fixed?undefined:onTune;
  return <section className="call-sound" aria-label="通话声音">
    <h2><AudioLines aria-hidden/>通话声音</h2>
    <div className="sound-modes" role="group" aria-label="声音模式">
      {modes.map(row=><button key={row.id} type="button" aria-pressed={mode===row.id}
        disabled={locked||row.disabled||!p.callSound} onClick={()=>change('callSound',row.id)}>{row.name}</button>)}
    </div>
    <div className="sound-field">
      <div className="spread">
        <label htmlFor={picker}>{label}</label>
        {edit&&<button type="button" className="plain" disabled={locked}
          onClick={()=>{stop();edit();}}>{tts?'编辑声线':'调节原声'}</button>}
      </div>
      <div className="sound-choice">
        {fixed?<select id={picker} disabled><option>Codex 默认声线</option></select>:<>
          <select id={picker} value={voice?.id??''} title={voice?.name}
            disabled={locked||!options.length||!Object.hasOwn(p,key)} onChange={e=>change(key,e.target.value)}>
            {!voice&&<option disabled value="">{options.length?'请选择声线':'暂无可用声线'}</option>}
            {options.map(row=><option key={row.id} value={row.id} disabled={row.disabled}>
              {row.name}{row.group?' · '+row.group:''}
            </option>)}
          </select>
          {tts?listen('reference',true,'播放本机参考音，合成时语气可能略有不同'):
            listen(vc?'vc':'native',!!voice?.hasSample&&(!vc||canConvert),'播放本机样本，不调用 GPT-Live')}
        </>}
      </div>
    </div>
    {vc&&<label className="sound-field">RVC 模型
      <select aria-label="变声模型" value={selectedRvc?.id??''} title={selectedRvc?.name}
        disabled={locked||!rvc.length||!Object.hasOwn(p,'rvcModel')} onChange={e=>change('rvcModel',e.target.value)}>
        {!selectedRvc&&<option disabled value="">{rvc.length?'请选择变声模型':'暂无可用模型'}</option>}
        {rvc.map(row=><option key={row.id} value={row.id} disabled={row.disabled}>{row.name}</option>)}
      </select>
    </label>}
    <div className="sound-summary">
      <b>{title}</b>
      <p>{description()}</p>
      <div className="sound-status">
        {tts&&listen('tts',canSynthesize,'用当前声线在本机合成一句问候。首次加载可能稍慢。')}
        <small role="status" className={state.error?'sound-error':''}>
          {state.error||status||(tts&&canSynthesize&&voice?'用当前声线说句问候':'')}
        </small>
      </div>
    </div>
  </section>;
}
