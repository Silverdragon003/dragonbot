import {useEffect,useRef,useState} from 'react';
import {AudioLines,Check,RefreshCw,RotateCcw,Trash2,Upload} from 'lucide-react';
import {api,ApiError,command,message,pathFor,readFile,type Settings,type Voice} from './api';
import {Modal,Spinner,Switch,useBoard,useDirty} from './shared';
import './voices.css';

const languages=['zh','ja'] as const;
type Lang=typeof languages[number];
type Scope=Lang|'both';
const names={zh:'中文',ja:'日语',both:'中文和日语'};
const engines:Record<Lang,string[]>={zh:['breeze-int4','breeze','voxcpm'],ja:['irodori','voxcpm']};
const models:Record<string,string>={'breeze-int4':'Breeze TTS 2 INT4',breeze:'Breeze TTS 2 原版',irodori:'Irodori',voxcpm:'VoxCPM 2'};
const tones={quiet:'轻声',warm:'亲切',tease:'调皮',bright:'惊喜',soft:'安慰'};
type Style={prompt:string,dynamic:boolean,tones:Record<string,string>,temperature:string};
type Clip=Voice & {originalName?:string,imported?:boolean,legacy?:boolean,hidden?:boolean,
  suggestedText?:string,presetStyles?:Partial<Record<Lang,unknown>>};
type Draft={name:string,language:Scope,ttsModels:Record<Lang,string>,refText:string,styles:Record<Lang,Style>};
type Preview={revision:string,suggestedText?:string,info:{seconds:number,channels:number,rate:number,bits:number}};
type Pending=Preview & {file:File,payload:string};
type Props={settings:Settings,reload:()=>void,close:()=>void};

const errors:Record<string,string>={
  wav:'请选择 1–60 秒、8–96 kHz 的单声道或双声道 WAV，支持 PCM 或 32 位浮点。',
  tooLarge:'WAV 不能超过 32 MB。',duplicate:'这段参考音已经在声线库里了。',
  hidden:'这段参考音已被移出。请在「已移出」列表里恢复。',sameName:'已有同名声线，请换个名字。',
  name:'名称请以文字或数字开头，最多 40 字。',language:'请选择声线的可用语言。',model:'请选择对应语言的合成器。',
  transcript:'请填写参考音的逐字稿，最多 1000 字。',style:'请检查风格提示词和采样温度。',
  library:'无法读取本机声线库，已暂停写入。',full:'声线库已满，请先删除不再需要的声线。',
  noVoice:'找不到这条声线，请重新加载声线库。',noModel:'请先安装所选的本地配音组件。',
  secret:'内容疑似包含密钥或登录信息，请移除后重试。'
};
const hasStyle=(model:string)=>['breeze','breeze-int4','irodori'].includes(model);
const active=(draft:Draft)=>languages.filter(lang=>draft.language===lang||draft.language==='both');
const fileLabel=(name:string)=>Array.from(name.replace(/\.wav$/i,'').replace(/[^\p{L}\p{N} _·.()（）-]/gu,'')
  .replace(/^[^\p{L}\p{N}]+/u,'')).slice(0,40).join('').replace(/[. ]+$/,'');
function styleOf(source?:unknown):Style{
  const value=source as Partial<Style>|undefined;
  return {prompt:value?.prompt??'',dynamic:value?.dynamic??false,temperature:String(value?.temperature??''),
    tones:Object.fromEntries(Object.keys(tones).map(k=>[k,value?.tones?.[k]??'']))};
}
function initial(settings:Settings,clip?:Clip,pending?:Pending):Draft{
  const installed=settings.engines.models;
  const model=(l:Lang)=>clip?.ttsModels[l]??engines[l].find(m=>installed[m])??engines[l][0];
  return {name:clip?.name??fileLabel(pending?.file.name??''),
    language:(clip?.language as Scope)??(!installed[model('zh')]&&installed[model('ja')]?'ja':'zh'),
    ttsModels:{zh:model('zh'),ja:model('ja')},refText:clip?.refText??clip?.suggestedText??pending?.suggestedText??'',
    styles:{zh:styleOf(clip?.voiceStyles?.zh),ja:styleOf(clip?.voiceStyles?.ja)}};
}
function fields(draft:Draft){
  const {name,language,refText,ttsModels,styles}=draft;
  const langs=active(draft);
  const voiceStyles=Object.fromEntries(langs.filter(l=>hasStyle(ttsModels[l])).map(lang=>{
    const {temperature,...style}=styles[lang];
    return [lang,{...style,...(lang==='zh'&&temperature.trim()?{temperature:Number(temperature)}:{})}];
  }));
  return {name:name.trim(),language,ttsModels:Object.fromEntries(langs.map(l=>[l,ttsModels[l]])),voiceStyles,
    ...(langs.includes('zh')&&hasStyle(ttsModels.zh)&&{refText:refText.trim()})};
}
function invalid(draft:Draft){
  const {name,refText,voiceStyles}=fields(draft);
  if(!/^[\p{L}\p{N}][\p{L}\p{N} _·.()（）-]{0,39}$/u.test(name)||name.endsWith('.'))return errors.name;
  if(refText==='')return '使用 Breeze 配音需要填写参考音的逐字稿。';
  const temp=voiceStyles.zh?.temperature;
  if(temp!==undefined&&!(temp>=0.1&&temp<=2))return '中文采样温度应在 0.1 到 2 之间，或留空。';
  for(const style of Object.values(voiceStyles))
    if([style.prompt,...Object.values(style.tones)].some(s=>/[<>]/.test(s)))return '提示词中不能包含尖括号。';
  return '';
}
function selected(settings:Settings,id?:string):Clip|undefined{
  const pref=settings.preferences;
  const chosen=id??(pref.callSound==='ja'?pref.ttsJa:pref.ttsZh);
  return settings.voices.find(v=>v.id===chosen)??settings.voices[0];
}
function AudioPreview({blob,play=false}:{blob:Blob,play?:boolean}){
  const ref=useRef<HTMLAudioElement>(null);
  useEffect(()=>{
    const audio=ref.current!,url=URL.createObjectURL(blob);
    audio.src=url;
    if(play)void audio.play().catch(()=>{});
    return ()=>{audio.pause();audio.removeAttribute('src');URL.revokeObjectURL(url);};
  },[blob,play]);
  return <audio controls preload="metadata" ref={ref} aria-label={play?'合成试听':'参考音预览'}/>;
}

function StylePanel({lang,value,preset,change}:{lang:Lang,value:Style,preset?:unknown,change:(s:Style)=>void}){
  const update=(patch:Partial<Style>)=>change({...value,...patch});
  return <details className="voice-style">
    <summary>{names[lang]}风格 <span>{value.dynamic?'动态情绪':value.prompt.trim()?'基础风格':'仅参考音'}</span></summary>
    <div className="stack">
      <label>基础风格提示词<textarea rows={2} maxLength={240} value={value.prompt}
        placeholder="留空时只参考音色" onChange={e=>update({prompt:e.target.value})}/></label>
      {lang==='zh'&&<label>采样温度<input type="text" inputMode="decimal" maxLength={16}
        value={value.temperature} placeholder="0.1–2，留空用模型默认值" onChange={e=>update({temperature:e.target.value})}/></label>}
      <div className="spread"><b>动态情绪</b><Switch label={names[lang]+'动态情绪'} checked={value.dynamic}
        onChange={dynamic=>update({dynamic})}/></div>
      {value.dynamic&&<div className="stack">
        <p className="hint">按对话情绪选用一条提示词。留空的情绪会沿用基础风格。</p>
        {Object.entries(tones).map(([key,label])=><label className="voice-tone" key={key}>{label}
          <input maxLength={160} value={value.tones[key]} onChange={e=>update({tones:{...value.tones,[key]:e.target.value}})}/></label>)}
      </div>}
      <div className="btn-row">
        {!!preset&&<button onClick={()=>change(styleOf(preset))}><RotateCcw/>恢复预设</button>}
        <button className="plain" onClick={()=>change(styleOf())}>清空风格</button>
      </div>
    </div>
  </details>;
}

export function VoiceEditor({settings,reload,close}:Props){
  const {current,me}=useBoard();
  const [library,setLibrary]=useState(settings);
  const [clip,setClip]=useState<Clip|undefined>(()=>selected(settings));
  const [draft,setDraft]=useState(()=>initial(settings,clip));
  const [pending,setPending]=useState<Pending>();
  const [sound,setSound]=useState<Blob>(),[busy,setBusy]=useState('');
  const [error,setError]=useState(''),[notice,setNotice]=useState(''),[conflict,setConflict]=useState(false);
  const file=useRef<HTMLInputElement>(null);
  const baseline=initial(library,clip);
  const changed=!!pending||JSON.stringify(draft)!==JSON.stringify(baseline);
  const installed=library.engines.models;
  const saving=busy==='保存中';
  const invalidText=invalid(draft);
  const langList=active(draft);
  const missing=langList.filter(l=>!installed[draft.ttsModels[l]]);
  const dropped=languages.filter(l=>clip?.ttsModels[l]&&!langList.includes(l));
  const locked=conflict||!library.voiceRevision;
  useDirty('voice-editor',changed||saving);
  // Hold the revision and the form together. A background refresh must never
  // silently give an old draft the revision of a different library.
  function show(data:Settings,next?:Clip,preview?:Pending){
    setLibrary(data);setPending(preview);setClip(next);setDraft(initial(data,next,preview));
    setError('');setNotice('');setSound(undefined);setConflict(false);
  }
  function leave(){return !saving&&(!changed||confirm('要放弃还没保存的声线修改吗？'));}
  function patch(part:Partial<Draft>){setDraft({...draft,...part});setError('');setNotice('');setSound(undefined);}
  async function work(label:string,action:()=>Promise<void>){
    if(busy||me.remote)return;
    setBusy(label);setError('');setNotice('');setSound(undefined);
    try{await action();}
    catch(e){
      if(e instanceof ApiError&&e.code==='conflict'){
        setConflict(true);
        setError(pending?'声线库有变化，请重新预览这段参考音。':'声线库已更新。修改仍保留在这里，请核对后重新加载。');
      }else setError(e instanceof ApiError?errors[e.code]??message(e):message(e));
    }finally{setBusy('');}
  }
  const latest=()=>api<Settings>(pathFor(current.id,'/settings'));
  const refresh=()=>leave()&&work('重新加载中',async()=>{
    const data=await latest();
    show(data,selected(data,clip?.id));reload();
  });
  function preview(wav:File,prior?:Pending){
    if(!prior&&!leave())return;
    void work('检查参考音',async()=>{
      if(!/\.wav$/i.test(wav.name)||!wav.size)throw new ApiError('wav');
      const payload=prior?.payload??await readFile(wav,32);
      const reply=await command<Preview>(current.id,'voiceImport',{step:'preview',payload});
      const item={...reply,payload,file:wav};
      show(library,undefined,item);
      if(prior)setDraft(draft);
    });
  }
  async function save(){
    if(locked||invalidText||!changed)return;
    if(pending){
      const saved=await command<{id:string}>(current.id,'voiceImport',{
        step:'apply',payload:pending.payload,revision:pending.revision,...fields(draft)});
      reload();
      try{const data=await latest();show(data,selected(data,saved.id));}
      catch{show(library,selected(library));setConflict(true);setError('已导入声线，暂时无法刷新。请重新加载。');return;}
      setNotice('已加入共享声线库，所有伙伴都可以选用。');
    }else if(clip){
      const rename=JSON.stringify({...draft,name:baseline.name})===JSON.stringify(baseline);
      const data=await command<Settings>(current.id,'voiceEdit',{voiceId:clip.id,revision:library.voiceRevision,
        ...(rename?{operation:'rename',name:draft.name.trim()}:{operation:'update',...fields(draft)})});
      show(data,selected(data,clip.id));reload();setNotice('声线修改已保存。');
    }
  }
  function toggle(voice:Clip){
    const remove=!voice.hidden;
    if(remove){
      const warning=voice.imported?'删除声线库内的副本，原始 WAV 会保留。恢复时需要重新导入。':'从所有伙伴的列表移出，稍后可以恢复。';
      if(!confirm('删除「'+voice.name+'」？'+warning+'使用它的伙伴会改用列表中首个可用声线。'+(changed?'未保存的修改会丢失。':'')))return;
    }
    void work('保存中',async()=>{
      const data=await command<Settings>(current.id,'voiceEdit',{voiceId:voice.id,revision:library.voiceRevision,operation:remove?'remove':'restore'});
      show(data,selected(data,remove?undefined:voice.id));reload();
      setNotice((remove?voice.imported?'已删除':'已移出':'已恢复')+'「'+voice.name+'」。');
    });
  }
  function listen(voice:Clip,language:Lang){
    void work('正在合成'+names[language]+'试听',async()=>{
      const reply=await command<{sound:string}>(current.id,'audition',{voiceId:voice.id,language});
      const bytes=Uint8Array.from(atob(reply.sound),c=>c.charCodeAt(0));
      setSound(new Blob([bytes],{type:'audio/wav'}));
    });
  }
  if(me.remote)return null;
  return <Modal title="编辑声线" wide close={()=>{if(leave())close();}}>
    <fieldset disabled={!!busy} className="voice-editor stack">
      <div className="voice-toolbar">
        <select aria-label="共享声线库" value={clip?.id??''} onChange={e=>{
          const next=[...library.voices,...library.hiddenVoices].find(v=>v.id===e.target.value);
          if(next&&leave())show(library,next);
        }}>
          {!clip&&<option value="" disabled>{pending?'导入新声线':'选择声线'}</option>}
          <optgroup label="可用声线">{library.voices.map(v=><option key={v.id} value={v.id}>{v.name}</option>)}</optgroup>
          {library.hiddenVoices.length>0&&<optgroup label="已移出">{library.hiddenVoices.map(v=><option key={v.id} value={v.id}>{v.name}</option>)}</optgroup>}
        </select>
        <button className="subtle" disabled={locked} onClick={()=>file.current?.click()}><Upload/>导入 WAV</button>
        <input hidden ref={file} type="file" accept=".wav,audio/wav" onChange={e=>{
          const wav=e.target.files?.[0];e.target.value='';if(wav)preview(wav);
        }}/>
        <button className="icon" onClick={refresh} title="重新加载声线库" aria-label="重新加载声线库"><RefreshCw/></button>
      </div>
      {!library.voiceRevision&&<p className="error">声线库暂时无法读取，请确认伙伴已启动后重新加载。</p>}
      {pending?<div className="voice-file">
        <b>{pending.file.name}</b><span className="hint">{pending.info.seconds.toFixed(1)} 秒 · {pending.info.rate} Hz · {pending.info.bits} 位 · {pending.info.channels===1?'单':'双'}声道</span>
        <AudioPreview blob={pending.file}/>
        <p className="hint">请只导入有权使用的声音。确认后参考音会复制到本机声线库，所有伙伴都可以选用。</p>
      </div>:!clip?<p className="hint">选择一段 1–60 秒的 WAV 参考音，最大 32 MB。导入前可以先听听效果。</p>:
      clip.hidden?<div className="spread">
        <p>这条声线已移出。恢复后可以重新选用，各伙伴当前的选择保持不变。</p>
        <button className="primary" disabled={locked} onClick={()=>toggle(clip)}><RotateCcw/>恢复声线</button>
      </div>:<>
        <div className="spread">
          <span className="hint">{clip.imported?'本机导入':clip.legacy?'旧版参考音':'本机配置'} · 所有伙伴共用，已接通的电话沿用原来的声音。</span>
          <div className="btn-row">{languages.filter(l=>clip.ttsModels[l]).map(l=>
            <button key={l} disabled={current.state.offline||changed||!installed[clip.ttsModels[l]]} onClick={()=>listen(clip,l)}
              title={current.state.offline?'请先联网启动伙伴':changed?'请先保存修改':!installed[clip.ttsModels[l]]?'请先安装对应的合成器':undefined}>
              <AudioLines/>{names[l]}试听</button>)}</div>
        </div>
        {sound&&<AudioPreview blob={sound} play/>}
      </>}
      {(pending||clip&&!clip.hidden)&&<>
        <div className="field-grid">
          <label>声线名称<input maxLength={40} value={draft.name} onChange={e=>patch({name:e.target.value})}/></label>
          <label>可用语言<select value={draft.language} onChange={e=>patch({language:e.target.value as Scope})}>
            {Object.entries(names).map(([id,label])=><option key={id} value={id}>{label}</option>)}
          </select></label>
        </div>
        {clip?.originalName&&clip.originalName!==draft.name&&<button className="plain voice-original" onClick={()=>patch({name:clip.originalName})}>
          恢复原名「{clip.originalName}」</button>}
        <div className="field-grid">{langList.map(l=><label key={l}>{names[l]}合成器
          <select value={draft.ttsModels[l]} onChange={e=>patch({ttsModels:{...draft.ttsModels,[l]:e.target.value}})}>
            {engines[l].map(m=>m==='voxcpm'&&!installed[m]?
              draft.ttsModels[l]===m&&<option key={m} disabled value={m}>原模型不可用</option>:
              <option key={m} value={m}>{models[m]}{!installed[m]?'（未安装）':''}</option>)}
          </select>
        </label>)}</div>
        {missing.length>0&&<p className="hint">{missing.map(l=>names[l]).join('、')}合成器未安装，可以先保存，安装后再试听。</p>}
        {dropped.length>0&&<p className="notice">移除{names[dropped[0]]}后，对应的模型和风格也会移除。使用这条声线的伙伴会改用该语言的首个可用声线。</p>}
        {langList.includes('zh')&&hasStyle(draft.ttsModels.zh)&&<label>参考音逐字稿
          <textarea rows={3} maxLength={1000} value={draft.refText} placeholder="按原声填写参考音里的完整台词"
            onChange={e=>patch({refText:e.target.value})}/></label>}
        {langList.filter(l=>hasStyle(draft.ttsModels[l])).map(l=><StylePanel key={l} lang={l} value={draft.styles[l]}
          preset={clip?.presetStyles?.[l]} change={style=>patch({styles:{...draft.styles,[l]:style}})}/>)}
      </>}
      <div className="voice-footer">
        {busy?<span role="status"><Spinner/>{busy}…</span>:error?<p role="alert" className="error">{error}</p>:
          changed&&invalidText?<p className="hint">{invalidText}</p>:notice&&<p role="status">{notice}</p>}
        {conflict?<button onClick={()=>pending?preview(pending.file,pending):refresh()}>
          <RefreshCw/>{pending?'重新预览':'重新加载'}</button>:
          (pending||clip&&!clip.hidden)&&<div className="spread">
            {clip?<button className="plain danger" disabled={locked} onClick={()=>toggle(clip)}><Trash2/>{clip.imported?'删除声线':'从列表移出'}</button>:<span/>}
            <div className="btn-row">
              {changed&&<button onClick={()=>show(library,clip??selected(library))}>{pending?'取消导入':'放弃修改'}</button>}
              <button className="primary" disabled={!changed||!!invalidText||locked} onClick={()=>work('保存中',save)}>
                <Check/>{pending?'确认导入':'保存修改'}</button>
            </div>
          </div>}
      </div>
    </fieldset>
  </Modal>;
}
