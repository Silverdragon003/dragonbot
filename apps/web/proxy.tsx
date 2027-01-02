import {useState} from 'react';
import {RefreshCw} from 'lucide-react';
import {api,ApiError,labels,message,type Provider} from './api';
import {Load,Spinner,useBoard,useDirty,useFetch} from './shared';
import './proxy.css';

type Proxy={mode:'auto'|'manual'|'off',address:string,services:Record<Provider,boolean>};
type Current={proxy:Proxy,source:string,revision:string,subscription:'ssh'|'local'|'invalid'};
type Probe={ok:boolean,source?:string,ms?:number,reason?:string};
const services=['subscription','api','deepseek','custom'] as const;
const modes={auto:'自动检测',manual:'手动',off:'关闭'} as const;
const tips={auto:'自动查找环境变量和系统代理。',manual:'填写 HTTP 或 HTTPS 代理地址。',off:'所有服务在应用内直连，保留勾选范围。'};
const names:Record<string,string>={env:'环境变量代理',system:'系统代理',manual:'手动代理',off:'应用直连',
  direct:'未检测到代理，使用直连',unsupported:'无法识别系统代理，可改用手动配置',ssh:'远程 Codex'};
const issues:Record<string,string>={login:'请先登录 Codex。',limit:'请求过于频繁，请稍后再试。',quota:'订阅额度不足。',
  access:'服务拒绝访问。',missing:'找不到 Codex。',unsupported:'请检查 Codex 版本。',timeout:'连接超时，请检查代理。',
  connection:'连接失败，请检查网络和代理。',auth:'登录已失效，请重新登录 Codex。',model:'请检查 Codex 模型设置。'};

export function ProxyEditor(){
  const {roster,flash}=useBoard();
  const {item,setItem,reload,error}=useFetch<Current>('/v1/proxy');
  const [draft,edit]=useState<Proxy>(),[task,working]=useState(''),[target,choose]=useState<'api'|'subscription'>('api');
  const [result,report]=useState<Probe>(),[problem,warn]=useState('');
  useDirty('proxy',!!draft);
  const heading=<h2>
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden>
      <path d="M9 6H15Q21 6 21 12T15 18H9 M6 3A3 3 0 1 1 6 9A3 3 0 1 1 6 3 M6 15A3 3 0 1 1 6 21A3 3 0 1 1 6 15"/>
    </svg>
    网络代理
  </h2>;
  if(!item)return <section className="card proxy-card">{heading}<Load error={error} retry={reload}/></section>;
  const p=draft??item.proxy,busy=!!task,off=p.mode==='off',ssh=item.subscription==='ssh';
  const invalid=p.mode==='manual'&&!/^(?:https?:\/\/)?(?:\[[0-9a-f:.]+\]|[a-z0-9.-]+):[0-9]{1,5}$/i.test(p.address.trim());
  const clear=()=>{report(undefined);warn('');};
  function change(mod:Partial<Proxy>){
    const next={...p,...mod};
    edit(JSON.stringify(next)===JSON.stringify(item!.proxy)?undefined:next);
    clear();
  }
  async function send(test:boolean){
    if(!item||busy||invalid)return;
    if(test&&target==='subscription'&&!confirm('将向 Codex 发送「请只回复 OK」，使用少量订阅额度。继续吗？'))return;
    working(test?'test':'save');clear();
    const proxy={...p,address:p.mode==='manual'?p.address.trim():''};
    try{
      if(test)report(await api<Probe>('/v1/proxy/test','POST',{proxy,target,confirm:true},item.revision));
      else{
        const saved=await api<Current>('/v1/proxy','PUT',{proxy,confirm:true},item.revision);
        setItem(saved);edit(undefined);flash('网络代理已保存，对所有伙伴的新连接生效。');
      }
    }catch(e){
      warn(e instanceof ApiError&&e.code==='invalid'?'请检查代理地址与端口。':
        e instanceof ApiError&&e.code==='conflict'?'代理设置已在别处修改。请放弃修改并刷新后再试。':message(e));
    }finally{working('');}
  }
  const direct=(off||!p.services[target])&&!(ssh&&target==='subscription');
  const notice=roster.offline?'后台处于离线模式，可以保存设置，联网后可检测。':
    (direct?'本次在应用内直连。':'')+(target==='api'?'仅检测 HTTPS 连接，不发送密钥、不调用模型，也不会保存设置。':
      '检测会发送固定短句，消耗少量订阅额度，不会保存设置。');
  return <section className="card proxy-card" aria-label="网络代理">
    <fieldset className="form-fields" disabled={busy}>
      <div className="proxy-heading">
        {heading}
        <div className="segments" role="group" aria-label="代理方式">
          {(['auto','manual','off'] as const).map(mode=><button key={mode} aria-pressed={p.mode===mode}
            title={tips[mode]} onClick={()=>change({mode})}>{modes[mode]}</button>)}
        </div>
      </div>
      <div className="proxy-body">
        <p>所有伙伴共用。保存后对新请求生效，正在进行的通话需重拨。</p>
        {p.mode==='manual'&&<div className="proxy-address">
          <input aria-label="HTTP 或 HTTPS 代理地址" aria-describedby="proxy-example" aria-invalid={invalid&&!!p.address}
            value={p.address} maxLength={300} placeholder="127.0.0.1:7890" autoComplete="off" spellCheck={false}
            onChange={e=>change({address:e.target.value})}/>
          <small id="proxy-example">代理地址须带端口，如 127.0.0.1:7890。<br/>仅限 HTTP(S)，请勿填写账号和密码。</small>
        </div>}
        <div className="proxy-scope" role="group" aria-label="应用范围">
          <small>应用范围</small>
          <div>
            {services.map(key=><label key={key}><input type="checkbox" disabled={off||ssh&&key==='subscription'}
              checked={p.services[key]} onChange={e=>change({services:{...p.services,[key]:e.target.checked}})}/>
              {key==='subscription'?'Codex 订阅':labels[key]}</label>)}
          </div>
        </div>
        <p>{off?'代理已关闭，保留勾选范围。':'未勾选的服务将直连。'}{ssh&&'远程 Codex 通过 SSH 连接，忽略本机代理。'}</p>
        <div className="proxy-target">
          <label>检测目标
            <select aria-label="检测目标" value={target} onChange={e=>{choose(e.target.value as typeof target);clear();}}>
              <option value="api">OpenAI API</option><option value="subscription">Codex 订阅</option>
            </select>
          </label>
          <button aria-describedby="proxy-notice" onClick={()=>send(true)} disabled={invalid||roster.offline}>
            {task==='test'&&<Spinner/>}检测连接
          </button>
          <button className="primary" aria-label="保存代理" disabled={!draft||invalid} onClick={()=>send(false)}>
            {task==='save'&&<Spinner/>}保存
          </button>
        </div>
        <p id="proxy-notice">{notice}</p>
        <div className="proxy-foot">
          <small role="status">{draft?'设置已修改，尚未保存。':'已保存 · '+names[item.source]}</small>
          <button className="plain" onClick={()=>{edit(undefined);clear();setItem(undefined);reload();}}>
            {draft?'放弃修改':<><RefreshCw/>刷新代理</>}
          </button>
        </div>
        {problem&&<p role="alert" className="proxy-error">{problem}</p>}
        {result&&<p role="status" className={result.ok?'proxy-success':'proxy-error'}>{result.ok?
          '连接成功 · '+names[result.source!]+' · '+result.ms+' ms':issues[result.reason||'']||'连接未通过，请检查设置。'}</p>}
      </div>
    </fieldset>
  </section>;
}
