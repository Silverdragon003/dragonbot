import {modelKeys,efforts,serviceKey,configured,deepseekModels,deepseekLabels,effortKey,defaultAux,route,needsLocalAsr} from '../../sdk/model-routes.mjs';
import {useState} from 'react';
import {AlertCircle,CheckCircle2,KeyRound,Plus,RefreshCw,RotateCcw,Trash2} from 'lucide-react';
import {ModelPicker,useCatalogs} from './model-picker';
import {api,ApiError,labels,pathFor,type Detail,type Profile,type Provider,type TrashedCompanion,type Values} from './api';
import {Avatar,Badge,Card,Heading,Load,Modal,SaveBar,Spinner,Switch,useBoard,useDirty,useFetch,useWork} from './shared';

const slots=['chat','call','aux'] as const;
const columns={chat:'聊天',call:'通话',aux:'通话辅助'};
type Slot=typeof slots[number];
type ModelConnection={subscription:'local'|'ssh'|'invalid',proxy:{mode:'auto'|'manual'|'off'|'invalid',services:Provider[]}};
const effortNames:Record<string,string>={none:'关闭',minimal:'最低',low:'低',medium:'中',high:'高',xhigh:'更高',max:'最高'};

function ConnectionInfo({value,container}:{value:ModelConnection,container?:boolean}){
  const {subscription,proxy}=value;
  const location={local:container?'后台容器':'本机',ssh:'远程 SSH',invalid:'配置异常'}[subscription];
  const mode={auto:'自动',manual:'手动',off:'关闭',invalid:'配置异常'}[proxy.mode];
  return <div className="sample" aria-live="polite">
    <div className="btn-row">
      <span className="tag">Codex 订阅 · {location}</span>
      <span className="tag">代理 · {mode}</span>
      <small>所有伙伴共用</small>
    </div>
    {subscription==='ssh'&&<p className="hint">请在远程主机的 Codex 中登录 ChatGPT。订阅请求涉及的消息、记忆或画面会经 SSH 发往远端，不使用本机代理。</p>}
    {subscription==='invalid'&&<p className="hint">请在后台检查 Codex 的连接方式和 SSH 配置。</p>}
    {proxy.mode==='invalid'?<p className="hint">无法读取代理配置，请在后台检查代理设置。</p>:
      proxy.mode!=='off'&&<p className="hint">{proxy.services.length?
        '代理适用范围包括 '+proxy.services.map(s=>labels[s]).join('、')+'。':'当前没有服务使用本机代理。'}</p>}
  </div>;
}

function TrashDialog({move,blocked,close}:{move:boolean,blocked:string,close:()=>void}){
  const {current,roster,change,refresh,flash}=useBoard();
  const {perform,busy}=useWork();
  const [target,select]=useState<TrashedCompanion>(),[typed,typeName]=useState('');
  const [restoring,setRestoring]=useState('');
  const entries=roster.trash??[];
  const back=()=>{select(undefined);typeName('');};
  // Keep the revision shown at confirmation, even if another panel refreshes the list.
  const stale=target&&!entries.some(row=>row.id===target.id&&row.revision===target.revision);
  const commit=(action:'move'|'restore'|'purge',row:Pick<TrashedCompanion,'id'|'name'|'revision'>)=>perform(async()=>{
    const suffix={move:'',restore:'/restore',purge:'/trash'}[action];
    if(action==='restore')setRestoring(row.id);
    try{
      await api(pathFor(row.id,suffix),action==='restore'?'POST':'DELETE',
        action==='purge'?{confirm:true,name:typed}:{confirm:true},row.revision);
    }catch(e){
      await refresh();
      if(e instanceof ApiError){
        if(e.code==='conflict')return flash('伙伴资料已变化，请核对后重试。',true);
        if(action==='purge'&&e.code==='storage'){
          back();
          return flash('清理未完成，请检查本机文件权限和可用空间后重试。',true);
        }
      }
      throw e;
    }finally{setRestoring('');}
    if(action==='purge')back();else close();
    await refresh();
    if(action!=='purge')change(action==='restore'?row.id:'astra','profile');
    flash({move:'已将「'+row.name+'」移入回收站。',restore:'已恢复「'+row.name+'」。',purge:'已彻底删除「'+row.name+'」。'}[action]);
  });
  if(move)return <Modal title="删除伙伴" busy={busy} close={close}>
    <div className="stack">
      <strong>将「{current.name}」移入回收站？</strong>
      <p>这位伙伴和桌宠会停止运行。角色资料、配置、账号绑定和记忆都会保留，之后可以从回收站恢复。</p>
      {blocked&&<div className="notice"><AlertCircle/>{blocked}</div>}
      <div className="btn-row save">
        <button onClick={close}>取消</button>
        <button className="danger" disabled={!!blocked} onClick={()=>commit('move',current)}>{busy?<Spinner/>:<Trash2/>}移入回收站</button>
      </div>
    </div>
  </Modal>;
  if(target)return <Modal key="purge" title="彻底删除伙伴" busy={busy} close={back}>
    <div className="stack">
      <p>将永久删除本机上「{target.name}」的资料、配置、账号绑定和记忆。此操作无法撤销，其他伙伴和共享资源不受影响。</p>
      <label>输入「{target.name}」确认
        <input aria-label="输入伙伴名字" autoFocus autoComplete="off" value={typed} onChange={e=>typeName(e.target.value)}/>
      </label>
      {stale&&<div className="notice"><AlertCircle/>这条记录已变化，请返回回收站重新确认。</div>}
      <div className="btn-row save">
        <button onClick={back}>取消</button>
        <button className="danger" disabled={stale||typed!==target.name} onClick={()=>commit('purge',target)}>
          {busy?<Spinner/>:<Trash2/>}确认彻底删除
        </button>
      </div>
    </div>
  </Modal>;
  return <Modal key="trash" title="回收站" busy={busy} close={close} wide={entries.length>0}>
    {!entries.length?<div className="empty"><span className="tile"><Trash2/></span>回收站是空的</div>:<>
      <p>回收站里的伙伴已停止运行。恢复时会保留配置、账号绑定和记忆。</p>
      {entries.map(row=><div className="credential" key={row.id} role="group" aria-label={row.name}>
        <div>
          <b>{row.name}</b>
          <small>{new Date(row.deletedAt).toLocaleString('zh-CN',{dateStyle:'short',timeStyle:'short'})} 移入回收站</small>
          {row.purging?<small>上次清理未完成，无法恢复。请再次彻底删除。</small>:
            <small>{row.enabled?'恢复后自动启动':'恢复后保持停用'} · {row.qqBound?'已绑定 QQ':'未绑定 QQ'}</small>}
        </div>
        <div className="btn-row">
          {!row.purging&&<button onClick={()=>commit('restore',row)}>{restoring===row.id?<Spinner/>:<RotateCcw/>}恢复</button>}
          <button className="danger" onClick={()=>select(row)}><Trash2/>彻底删除</button>
        </div>
      </div>)}
    </>}
  </Modal>;
}

export function ProfilePanel(){
  const {current:c,me,roster,change,refresh,flash}=useBoard();
  const path=pathFor(c.id);
  const {item,error,setItem,reload}=useFetch<Detail>(path);
  const [section,setSection]=useState<'bio'|'models'>(c.state.issue==='noKey'?'models':'bio');
  const connection=useFetch<ModelConnection>(section==='models'&&!me.remote?'/v1/model-connection':null);
  const [draft,edit]=useState<Values>({}),[key,setKey]=useState<Provider>(),[secret,setSecret]=useState('');
  const [create,setCreate]=useState(false),[name,newName]=useState(''),[compare,setCompare]=useState<Profile>();
  const [trash,setTrash]=useState<'move'|'list'>();
  const {perform,busy}=useWork();
  const changed=Object.keys(draft).length>0;
  useDirty('profile',changed||!!secret);
  const active=item&&{...item.profile,...draft} as Profile;
  const sources=active?[...new Set(slots.map(s=>route(active,s)))]:[];
  const localModels=!!item&&!me.remote&&!roster.offline&&section==='models'&&item.profile.revision===c.revision;
  const apiReady=!!item?.profile.hasOpenAI&&draft.useEnv===undefined;
  const canList=(source:Provider)=>localModels&&(source==='api'?apiReady:source==='subscription'?
    !!connection.item&&connection.item.subscription!=='invalid':source==='custom'?
      draft.endpoint===undefined&&draft.customProtocol===undefined&&!!active?.endpoint:
      draft.useDeepLocal===undefined&&!!active?.hasDeepSeek);
  const catalogs=useCatalogs(c.id,item?.profile.revision||'',sources.includes('api')&&canList('api'),
    sources.includes('subscription')&&canList('subscription'));
  if(!item||!active)return <Load error={error} retry={reload}/>;
  const original=item.profile,p=active,conflict=original.revision!==c.revision;
  const blocked=c.id==='astra'?'主伙伴的档案保存在根目录，不能单独删除。需要停用时，请关闭上方的「启用」并保存。':
    ['opening','ready','connecting','active'].includes(c.state.call.phase)?'请先结束通话或取消邀请，再删除伙伴。':
    changed||secret?'请先保存或放弃修改，再删除伙伴。':conflict?'资料已更新，请刷新后再删除。':'';
  const patch=(delta:Values)=>edit(old=>Object.fromEntries(Object.entries({...old,...delta}).filter(([name,value])=>value!==original[name])));
  const set=(name:string,value:Values[string])=>patch({[name]:value});
  const reset=()=>{edit({});setCompare(undefined);reload();};
  const save=()=>perform(async()=>{
    const size=Number(p[p.chatSource==='api'?'window':p.chatSource+'Window']);
    const upper=p.chatSource==='deepseek'?1048576:2000000;
    if(size&&(!Number.isInteger(size)||size<8192||size>upper)){
      flash('上下文预算可填 0 或 8192 至 '+upper+' 的整数。',true);return;
    }
    const saved=await api<Detail>(path,'PATCH',draft,original.revision);
    setItem({...saved,avatars:item.avatars});edit({});setCompare(undefined);await refresh();
    flash(saved.state.apply?'已保存，伙伴空闲后自动应用。':'伙伴设置已保存。');
  });
  const updateSecret=(provider:Provider,value:string)=>perform(async()=>{
    if(!value&&!confirm('清除这位伙伴已保存的密钥？已启用的环境变量仍然有效。'))return;
    const saved=await api<Detail>(path+'/credential','PUT',{provider:serviceKey[provider],value,confirm:true},original.revision);
    setItem({...saved,avatars:item.avatars});setKey(undefined);setSecret('');await refresh();flash(value?'密钥已加密保存。':'已清除本机密钥。');
  });
  async function add(){
    const result=await api<Profile>('/v1/companions','POST',{name});
    setCreate(false);await refresh();change(result.id,'profile');
  }
  function modelRow(slot:Slot){
    const provider=route(p,slot),model=modelKeys[provider][slot];
    const effort=effortKey(provider,slot);
    const live=slot==='call'&&(provider==='subscription'||provider==='api')&&!p.localAsr;
    const result=catalogs.get(provider),catalogue=result?.data;
    const known=catalogue?.models||[];
    const selected=known.find(row=>row.id===(p[model]&&p[model]!=='@default'?p[model]:catalogue?.defaultModel));
    const levels=selected?.efforts?.length&&provider==='subscription'?selected.efforts:efforts[provider];
    const customRemote=provider==='custom'&&me.remote;
    const label=columns[slot];
    return <div className="model-row" key={slot}>
      <b>{label}</b>
      <select aria-label={label+'服务'} disabled={me.remote} value={String(p[slot+'Source'])} onChange={e=>{
        const source=e.target.value as Provider;
        const next:Values={[slot+'Source']:source};
        if(slot==='call')next.localAsr=needsLocalAsr(source,p);
        patch(next);
      }}>
        {slot==='aux'&&<option value="">{'跟随默认 · '+labels[defaultAux(p.chatSource,p.callSource)]}</option>}
        {Object.entries(labels).map(([k,v])=><option key={k} value={k}>{v}</option>)}
      </select>
      {customRemote?<span className="hint">在本机设置</span>:provider==='deepseek'?
        <select aria-label={label+'模型'} value={String(p[model])} onChange={e=>set(model,e.target.value)}>
          {deepseekModels.map(m=><option key={m} value={m}>{deepseekLabels[m as keyof typeof deepseekLabels]}{catalogue&&!known.some(row=>row.id===m)?'（列表中未找到）':''}</option>)}
        </select>:<div className="model-input">
          {provider==='custom'?<>
            <input aria-label={label+'模型'} list={'catalog-'+slot} value={String(p[model]??'')}
              placeholder={slot==='chat'?'输入模型 ID':'跟随默认'} onChange={e=>set(model,e.target.value)}/>
            <datalist id={'catalog-'+slot}>{known.map(row=><option key={row.id} value={row.id}>{row.label}</option>)}</datalist>
          </>:<ModelPicker provider={provider} role={slot} label={label} remote={me.remote} live={live}
            key={provider} value={String(p[model]??'')} result={result} onPick={(value,useLive)=>{
              const next:Values={[model]:value};
              if(slot==='call'&&!me.remote)next.localAsr=!useLive;
              const supported=known.find(row=>row.id===(value&&value!=='@default'?value:catalogue?.defaultModel))?.efforts;
              if(!useLive&&provider==='subscription'&&supported?.length&&!supported.includes(String(p[effort])))next[effort]=supported[0];
              patch(next);
            }}/>}
          {provider==='subscription'&&live&&catalogue?.realtime===false&&<small>当前订阅未报告实时语音支持</small>}
          {!live&&slot==='call'&&provider!=='custom'&&<small>本地识别 + 配音</small>}
          {!live&&selected&&<small>{p[model]===selected.id?'':'当前默认 '+selected.id+'　'}{selected.images?'支持看图　':''}{selected.window?'窗口 '+selected.window.toLocaleString('zh-CN'):''}</small>}
        </div>}
      {!live&&provider!=='custom'?<select aria-label={label+'推理强度'} value={String(p[effort]??'')} onChange={e=>set(effort,e.target.value)}>
        {!levels.includes(String(p[effort]??''))&&<option value={String(p[effort]??'')} disabled>{p[effort]}（需重选）</option>}
        {levels.map(level=><option value={level} key={level}>{level?effortNames[level]||level:'默认'}</option>)}</select>:<span className="hint">{live?'实时语音':'—'}</span>}
    </div>;
  }
  return <>
    <Heading title="伙伴管理" caption="每位伙伴单独保存资料、模型和记忆。">
      {!me.remote&&<span className="btn-row profile-actions">
        <button aria-label="回收站" aria-describedby="trash-count" aria-haspopup="dialog" disabled={busy||changed||!!secret} onClick={()=>setTrash('list')}>
          <Trash2/>回收站<span className="tag" id="trash-count">{roster.trash?.length??0}</span>
        </button>
        <button disabled={busy||changed} onClick={()=>setCreate(true)}><Plus/>添加伙伴</button>
      </span>}
    </Heading>
    <div className="people">{roster.companions.map(row=><button key={row.id} disabled={me.remote&&!me.grants[row.id]?.includes('edit')}
      className={c.id===row.id?'selected':''} onClick={()=>change(row.id,'profile')}><Avatar c={row}/>{row.name}</button>)}</div>
    <Card>
      <fieldset className="form-fields" disabled={busy} aria-busy={busy}>
      <div className="spread">
        <div className="segments">
          <button aria-pressed={section==='bio'} onClick={()=>setSection('bio')}>角色资料</button>
          <button aria-pressed={section==='models'} onClick={()=>setSection('models')}>模型与密钥</button>
        </div>
        {!me.remote?<div className="btn-row"><span>启用</span><Switch label="启用伙伴" checked={p.enabled} onChange={v=>set('enabled',v)}/></div>:<Badge c={c}/>}
      </div>
      {conflict&&<div className="notice"><AlertCircle/>另一处刚修改了这位伙伴。{changed?'草稿仍在，请核对后再保存。':'请刷新资料。'}
        <button onClick={()=>changed?perform(async()=>setCompare((await api<Detail>(path)).profile)):reset()}>{changed?'核对最新资料':'刷新'}</button></div>}
      {section==='bio'?<div className="stack section-pad">
        <div className="field-grid">
          <label>名字<input maxLength={24} value={p.name} onChange={e=>set('name',e.target.value)}/></label>
          <label>通话形象<select value={p.avatar} onChange={e=>set('avatar',e.target.value)}>
            <option value="">跟随默认</option>
            {Array.from(new Map([['silver','银龙'],['whale','蓝鲸女仆'],['off','关闭'],...(item.avatars??[]).map(a=>[a.id,a.label] as [string,string])])).map(([id,label])=>
              <option key={id} value={id}>{label}</option>)}
            {p.avatar.length===64&&!item.avatars?.some(a=>a.id===p.avatar)&&<option value={p.avatar}>当前自定义形象</option>}
          </select></label>
        </div>
        <label>问候语<input maxLength={24} value={p.greeting} placeholder="留空时使用默认问候" onChange={e=>set('greeting',e.target.value)}/></label>
        <label>聊天人格<textarea rows={7} maxLength={6000} value={p.personality} placeholder="留空时沿用原有预设" onChange={e=>set('personality',e.target.value)}/></label>
        <label>语音补充设定<textarea rows={4} maxLength={2400} value={p.voiceStyle} placeholder="例如，说话轻快一些，偶尔开个玩笑。" onChange={e=>set('voiceStyle',e.target.value)}/></label>
        {!me.remote&&<div className="spread profile-removal">
          <p>{blocked||'删除后可在回收站恢复这位伙伴。'}</p>
          <button className="danger" aria-haspopup="dialog" disabled={!!blocked} onClick={()=>setTrash('move')}><Trash2/>删除伙伴</button>
        </div>}
      </div>:<div className="stack section-pad">
        <div className="model-grid">
          <div className="model-row labels"><small>用途</small><small>服务</small><small>模型</small><small>推理强度</small></div>
          {slots.map(modelRow)}
        </div>
        {!me.remote&&<div className="model-reads" aria-live="polite">
          {sources.map(source=>{
            const result=catalogs.get(source);
            const hint=roster.offline?'离线时只显示已保存或预置的模型。':
              source==='api'&&draft.useEnv!==undefined||source==='deepseek'&&draft.useDeepLocal!==undefined?'请先保存密钥来源。':
              source==='custom'&&(!active.endpoint||draft.endpoint!==undefined||draft.customProtocol!==undefined)?'请先保存接口地址和协议。':
              source==='api'&&!apiReady||source==='deepseek'&&!active.hasDeepSeek?'请在下方配置密钥。':
              source==='subscription'&&connection.item?.subscription==='invalid'?'请检查 Codex 连接设置。':
              result?.busy?'读取中…':result?.error||(result?.data?'已获取 '+result.data.models.length+' 个模型':'');
            return <div className="model-read" key={source}>
              <small className={result?.error?'problem':''}>{labels[source]}{hint&&' · '+hint}</small>
              {canList(source)&&<button className="plain" disabled={busy||result?.busy}
                aria-label={'刷新模型 · '+labels[source]} onClick={()=>catalogs.refresh(source)}>
                {result?.busy?<Spinner/>:<RefreshCw/>}刷新模型</button>}
            </div>;
          })}
        </div>}
        {sources.includes('custom')&&!me.remote&&<div className="field-grid">
          <label>兼容协议<select value={String(p.customProtocol)} onChange={e=>set('customProtocol',e.target.value)}><option value="responses">Responses</option><option value="chat">Chat Completions</option></select></label>
          <label>接口地址<input value={String(p.endpoint)} placeholder="https://example.com/v1" onChange={e=>set('endpoint',e.target.value)}/></label>
        </div>}
        {!me.remote&&<details><summary>上下文与密钥来源</summary>
          <div className="stack section-pad">
            <label>聊天上下文预算（0 为自动，手动范围 8192–{p.chatSource==='deepseek'?'1048576':'2000000'}）<input type="number" min={0} max={p.chatSource==='deepseek'?1048576:2000000} value={Number(p[p.chatSource==='api'?'window':p.chatSource+'Window'])}
              onChange={e=>set(p.chatSource==='api'?'window':p.chatSource+'Window',Number(e.target.value))}/></label>
            {([['useEnv','允许使用电脑的 OpenAI 环境变量'],['useDeepLocal','允许使用本机保存的 DeepSeek 密钥或环境变量']] as const).map(([field,title])=>
              <div key={field} className="spread"><span>{title}</span><Switch label={title} checked={!!p[field]} onChange={value=>set(field,value)}/></div>)}
          </div></details>}
        {p.localAsr&&<p className="hint">{!me.remote&&roster.capabilities?.container?
          '这种通话方式需要在容器中挂载识别模型及中文或日语配音组件。':
          '这种通话方式需要在后台安装语音识别和中文或日语配音组件。'}{!me.remote&&'可在「本地组件」查看检测结果。'}</p>}
      </div>}
      {changed&&<SaveBar busy={busy} reset={reset} save={save}/>}
      </fieldset>
    </Card>
    {section==='models'&&!me.remote&&<Card title="服务凭据与连接" action={
      <button className="plain" disabled={busy||(!connection.item&&!connection.error)}
        onClick={()=>{catalogs.clear();connection.setItem(undefined);connection.reload();}}><RefreshCw/>刷新连接设置</button>}>
      {connection.error?<p className="notice"><AlertCircle/>{connection.error}</p>:
        connection.item?<ConnectionInfo value={connection.item} container={roster.capabilities?.container}/>:
          <p className="hint">正在读取连接设置…</p>}
      {changed&&<p className="hint">如需更换密钥，请先保存当前修改。</p>}
      {sources.map(source=><div className="credential" key={source}>
        <div><b>{labels[source]}</b><small>{source==='subscription'?'使用 Codex 中登录的 ChatGPT 账号':p[configured[source]]?<><CheckCircle2/>已配置</>:source==='custom'?'本地模型可留空':'未配置'}</small></div>
        <div className="btn-row">
          {source!=='subscription'&&<button disabled={busy||changed} onClick={()=>setKey(source)}><KeyRound/>{p[configured[source]]?'更换密钥':'填写密钥'}</button>}
        </div>
      </div>)}
    </Card>}
    {!me.remote&&trash&&<TrashDialog move={trash==='move'} blocked={blocked} close={()=>setTrash(undefined)}/>}
    {key&&<Modal title={labels[key]+' 密钥'} busy={busy} close={()=>{setKey(undefined);setSecret('');}}>
      <div className="stack">
        <p>只用于 {c.name}。{key==='custom'?'将发送至 '+p.endpoint+'。':''}保存后只显示配置状态。</p>
        <label>API Key<input type="password" autoComplete="off" autoFocus value={secret} onChange={e=>setSecret(e.target.value)}/></label>
        <div className="spread">{p[configured[key]]&&<button className="plain danger" disabled={busy} onClick={()=>updateSecret(key,'')}>清除已保存的密钥</button>}
          <button className="primary" disabled={busy||!secret.trim()} onClick={()=>updateSecret(key,secret.trim())}>{busy&&<Spinner/>}确认并保存</button></div>
      </div></Modal>}
    {create&&<Modal title="添加伙伴" busy={busy} close={()=>setCreate(false)}><div className="stack">
      <label>名字<input autoFocus maxLength={24} value={name} onChange={e=>newName(e.target.value)}/></label>
      <button className="primary" disabled={busy||!name.trim()} onClick={()=>perform(add)}>创建伙伴</button></div></Modal>}
    {compare&&<Modal title="核对最新资料" close={()=>setCompare(undefined)}><div className="stack">
      {Object.keys(draft).map(key=><div key={key} className="compare"><b>{({name:'名字',personality:'聊天人格',voiceStyle:'语音补充设定',greeting:'问候语'} as Values)[key]||key}</b>
        <p>最新值　{String(compare[key]??'')}</p><p>我的草稿　{String(draft[key])}</p></div>)}
      <button className="primary" onClick={()=>{setItem({...item,profile:compare});setCompare(undefined);}}>保留我的修改，其他项用最新值</button>
      <button onClick={reset}>放弃草稿并刷新</button>
    </div></Modal>}
  </>;
}
