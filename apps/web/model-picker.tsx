import {liveId,apiFallback as fallback} from '../../sdk/model-routes.mjs';
import {useCallback,useEffect,useRef,useState} from 'react';
import {Check,Search} from 'lucide-react';
import {ApiError,command,labels,message,type Provider} from './api';
import {Modal,Spinner} from './shared';

type OpenAI='api'|'subscription';
type ModelInfo={id:string,label?:string,images?:boolean,efforts?:string[],window?:number,maxWindow?:number};
type Catalog={models:ModelInfo[],defaultModel?:string,realtime?:boolean,chatCount?:number};
type Result={revision:string,data?:Catalog,busy?:boolean,error?:string};
type Results=Partial<Record<Provider,Result>>;
const reasons:Record<string,string>={
  empty:'没有读到模型。',login:'请先在 Codex 登录 ChatGPT。',connection:'连接失败，请检查网络代理。',
  permission:'没有读取列表的权限。',missing:'接口没有提供模型列表。',limit:'请求频繁，请稍后再试。',
  quota:'账号额度不足。',unsupported:'当前服务不支持查询。',timeout:'获取模型超时。',format:'列表格式异常。',
  auth:'请检查账号登录状态或密钥。',conflict:'设置已变更，请刷新资料。',busy:'正在更新设置，请稍后刷新模型。'
};

// The panel remounts when switching companions. Scope results to this editor,
// its saved revision and the connection refresh, never to a global account.
export function useCatalogs(id:string,revision:string,autoApi:boolean,autoSubscription:boolean){
  const [entries,update]=useState<Results>({});
  const [generation,reset]=useState(0);
  const requests=useRef(new Map<Provider,Result>());
  const read=useCallback((source:Provider,force=false)=>{
    const prior=requests.current.get(source);
    if(!revision||prior?.revision===revision&&(!force||prior.busy))return;
    const request:Result={revision,busy:true,data:prior?.revision===revision?prior.data:undefined};
    const publish=(entry:Result)=>{
      requests.current.set(source,entry);
      update(old=>({...old,[source]:entry}));
    };
    publish(request);
    void command<Catalog>(id,'models',{source,revision}).then(data=>{
      if(requests.current.get(source)===request)publish({revision,data});
    },error=>{
      if(requests.current.get(source)!==request)return;
      publish({revision,data:request.data,error:error instanceof ApiError&&reasons[error.code]||message(error)});
    });
  },[id,revision]);
  useEffect(()=>{
    if(autoApi)read('api');
    if(autoSubscription)read('subscription');
  },[autoApi,autoSubscription,read,generation]);
  const clear=()=>{requests.current.clear();update({});reset(n=>n+1);};
  return {get:(source:Provider)=>entries[source]?.revision===revision?entries[source]:undefined,
    refresh:(source:Provider)=>read(source,true),clear};
}

type Item={id:string,label:string,extra?:string};
type Group={title:string,items:Item[]};
type ModelProps={
  provider:OpenAI,label:string,role:'chat'|'call'|'aux',value:string,remote:boolean,
  live:boolean,result?:Result,onPick:(id:string,live:boolean)=>void
};

function groupsFor({provider,role,remote,live,result,value}:ModelProps){
  const call=role==='call',subscription=provider==='subscription',catalog=result?.data;
  const groups:Group[]=[],seen=new Set<string>();
  const add=(title:string,items:Item[])=>{
    const unique=items.filter(row=>!seen.has(row.id)&&seen.add(row.id));
    if(unique.length)groups.push({title,items:unique});
  };
  if(call&&(!remote||live))add('实时语音',[{id:liveId[provider],label:subscription?'GPT-Live 订阅':liveId.api}]);
  if(call&&remote&&live)return groups;
  const title=call?'本地识别 + 配音':'对话模型';
  if(subscription)add('默认',[{id:call?'@default':'',label:call?'本地识别 · 跟随 Codex':'跟随 Codex',extra:catalog?.defaultModel}]);
  else if(role==='aux')add('默认',[{id:'',label:'跟随默认'}]);
  const entries:ModelInfo[]=catalog?.models??(subscription?[]:fallback.map(id=>({id})));
  const count=catalog?.chatCount??entries.length;
  const choices=(values:ModelInfo[])=>values.filter(m=>!/^gpt-live/i.test(m.id)&&m.id!=='@live'&&m.id!=='@default').map(m=>({
    id:m.id,label:(m.label||m.id)+(m.images===false?'（仅文字）':''),extra:m.label&&m.label!==m.id?m.id:undefined
  }));
  add(!catalog&&!subscription?'常用模型':title,choices(entries.slice(0,count)));
  add('其他模型',choices(entries.slice(count)));
  if(value&&!seen.has(value))add('当前选择',[{id:value,label:value+(catalog?'（列表外）':'')}]);
  return groups;
}

export function ModelPicker(props:ModelProps){
  const {provider,label,role,remote,result,live,onPick}=props;
  const [searching,show]=useState(false),[query,setQuery]=useState('');
  const current=live?liveId[provider]:props.value;
  const groups=groupsFor({...props,value:current});
  const choose=(id:string)=>{
    onPick(id,role==='call'&&id===liveId[provider]);
    show(false);setQuery('');
  };
  const name=label+'模型',term=query.trim(),needle=term.toLowerCase();
  const rows=groups.flatMap(g=>g.items);
  const matches=rows.filter(r=>(r.label+' '+r.id+' '+(r.extra||'')).toLowerCase().includes(needle));
  const allowManual=/^[\p{L}\p{N}_.:@/+~-]{1,180}$/u.test(term)&&!/^(@|sk-|gpt-live)/i.test(term)&&!rows.some(r=>r.id===term);
  const locked=live&&remote;
  return <>
    <div className="model-choose">
      <select aria-label={name} disabled={locked} value={current} onChange={e=>choose(e.target.value)}>
        {groups.map(group=><optgroup key={group.title} label={group.title}>
          {group.items.map(item=><option key={item.id} value={item.id}>{item.label}</option>)}
        </optgroup>)}
      </select>
      {!locked&&<button type="button" className="icon" aria-label={'搜索或输入'+name+' ID'} title="搜索或手动输入模型 ID"
        onClick={()=>{setQuery('');show(true);}}>{result?.busy?<Spinner/>:<Search/>}</button>}
    </div>
    {searching&&<Modal title={'选择'+name} close={()=>show(false)}>
      <div className="stack">
        <label>{labels[provider]}<input type="search" autoFocus autoComplete="off" spellCheck={false} maxLength={180}
          aria-label="搜索或输入模型 ID" value={query} placeholder="搜索名称或输入完整模型 ID" onChange={e=>setQuery(e.target.value)}
          onKeyDown={e=>{
            if(e.key!=='Enter'||e.nativeEvent.isComposing)return;
            const exact=matches.find(m=>m.id===term);
            if(exact)choose(exact.id);
            else if(matches.length===1)choose(matches[0].id);
            else if(!matches.length&&allowManual)choose(term);
          }}/></label>
        {result?.busy&&<p>正在读取模型列表…</p>}
        {result?.error&&<p className="notice">{result.error}</p>}
        {allowManual&&<button className="subtle" onClick={()=>choose(term)}>使用 ID「{term}」</button>}
        <div className="model-results">
          {!matches.length&&!allowManual&&<p>未找到模型，请检查名称或 ID。</p>}
          {matches.map(m=><button key={m.id} aria-pressed={m.id===current} onClick={()=>choose(m.id)}>
            <span>{m.label}{m.extra&&<small>{m.extra}</small>}</span>{m.id===current&&<Check/>}
          </button>)}
        </div>
      </div>
    </Modal>}
  </>;
}
