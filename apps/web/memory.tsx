import {useEffect,useRef,useState} from 'react';
import {BookHeart,Check,ChevronLeft,ChevronRight,Download,Pencil,Pin,Plus,Search,Trash2,Upload} from 'lucide-react';
import {api,command,download,message,pathFor,readFile,type Entry,type Page} from './api';
import {Card,Heading,Load,Modal,Spinner,Switch,useBoard,useDirty,useWork} from './shared';

const categories={notes:'长期记忆',turns:'近期对话',summaries:'摘要',followUps:'待跟进事项'};
const countLabels:Record<string,string>={notes:'长期记忆',turns:'近期对话',digest:'对话摘要',callSummary:'通话摘要',skipped:'跳过',summaries:'摘要',duplicates:'重复',kept:'保留本地',pinned:'置顶'};
const sections:Record<string,string>={digest:'早期对话',callSummary:'最近一次通话',previous:'上次主动消息'};
type Section=keyof typeof categories;
type Preview={result:string,revision:string,counts:Record<string,number>,sample?:string,payload?:string};

function Transfer({mode,close,reload}:{mode:'import'|'export',close:()=>void,reload:()=>void}){
  const {current,flash}=useBoard(),{busy,perform}=useWork();
  const [preview,setPreview]=useState<Preview>(),[file,setFile]=useState<File>(),[parts,choose]=useState(['notes']);
  const importing=mode==='import';
  async function transfer(step:'preview'|'apply',chosen?:File){
    const params={action:mode,step,...(step==='apply'?{revision:preview?.revision}:{}),
      ...(chosen?{payload:await readFile(chosen,4),format:chosen.name.split('.').pop()?.toLowerCase()}:step==='apply'?{sections:parts}:{})};
    const reply=await command<Preview>(current.id,'memory',params);
    if(step==='preview'){setPreview(reply);return;}
    if(reply.payload)download('DragonBot-'+current.name+'.json',reply.payload);
    flash(importing?'已合并到这位伙伴的记忆。':'导出文件已交给浏览器下载。');
    close();reload();
  }
  useEffect(()=>{if(!importing)void perform(()=>transfer('preview'));},[]);
  return <Modal title={(importing?'导入记忆':'导出记忆')+' · '+current.name} busy={busy} close={close}>
    <div className="stack">
      {importing?<label>选择 JSON、TXT 或 Markdown（最多 4 MB）
        <input type="file" accept=".json,.md,.txt" disabled={busy} onChange={e=>{
          const picked=e.target.files?.[0];setPreview(undefined);setFile(picked);
          if(picked)void perform(()=>transfer('preview',picked));
        }}/></label>:<p>只勾选想保留的内容。下载的 JSON 是明文，请妥善保管。</p>}
      {busy&&<Spinner/>}
      {preview&&<>{Object.entries(preview.counts??{}).map(([id,n])=>
        <div key={id} className="spread"><span>{countLabels[id]||id}　{n}</span>
          {!importing&&id!=='skipped'&&<Switch disabled={!n} label={countLabels[id]} checked={!!n&&parts.includes(id)} onChange={on=>choose(old=>on?[...old,id]:old.filter(v=>v!==id))}/>}</div>)}
        {preview.sample&&<p className="sample">{preview.sample}</p>}
        {preview.result==='unchanged'?<p>没有需要合并的新内容。</p>:<button className="primary" disabled={busy||!importing&&!parts.some(k=>preview.counts[k]>0)} onClick={()=>perform(()=>transfer('apply',file))}>{importing?'确认合并':'下载 JSON'}</button>}
      </>}
    </div>
  </Modal>;
}
const localTime=(ms:number)=>new Date(ms-new Date(ms).getTimezoneOffset()*60000).toISOString().slice(0,16);
export function MemoryPanel(){
  const {current,me,refresh,flash}=useBoard(),{busy,perform}=useWork();
  const [section,select]=useState<Section>('notes'),[query,search]=useState(''),[page,go]=useState(1);
  const [filter,apply]=useState(''),[result,setResult]=useState<Page>(),[error,setError]=useState('');
  const [draft,edit]=useState<Entry>(),[mode,setMode]=useState<'import'|'export'>(),[reload,again]=useState(0);
  const version=useRef(0);
  useDirty('memory',!!draft);
  const refetch=()=>again(x=>x+1);
  const id=current.id;
  useEffect(()=>{
    if(draft)return;
    const gen=++version.current;
    setError('');setResult(undefined);
    const call=filter?command<Page>(id,'memory',{section,action:'list',page,query:filter}):
      api<Page>(pathFor(id,'/memory?section='+section+'&page='+page));
    call.then(r=>{
      if(gen!==version.current)return;
      if(r.result==='ok')setResult(r);
      else setError('记忆暂时不可用，请先确认伙伴已启动。');
    }).catch(e=>{if(gen===version.current)setError(message(e));});
    return ()=>{version.current++;};
  },[section,filter,page,id,current.state.run,current.state.phase,reload,!!draft]);
  const actions=(action:'add'|'save'|'delete'|'complete',entry:Entry)=>perform(async()=>{
    if(action==='delete'&&!confirm('确定删除这条'+categories[section]+'？'))return;
    const gen=version.current;
    const values=action==='add'||action==='save'?entry:{id:entry.id};
    const data=await command<Page>(id,'memory',{action,section,...values,page,query:filter,revision:result?.revision});
    // Deleting or completing an entry can finish after a page/filter change.
    // Never replace the current page with another section's rows or revision.
    if(gen===version.current){setResult(data);edit(undefined);go(data.page);}
    else refetch();
    await refresh();flash(({add:'已添加',save:'已保存',delete:'已删除',complete:'已完成，不再跟进'})[action]);
  });
  const follow=section==='followUps',notes=section==='notes',turns=section==='turns';
  return <>
    <Heading title="记忆" caption={current.name+' 的对话、回忆和约定'}>
      {!me.remote&&<div className="btn-row"><button disabled={busy||!result} onClick={()=>setMode('import')}><Upload/>导入</button>
        <button disabled={busy||!result} onClick={()=>setMode('export')}><Download/>导出</button></div>}
    </Heading>
    <div className="segments wrap">
      {(Object.keys(categories) as Section[]).map(k=><button aria-pressed={section===k} key={k} onClick={()=>{select(k);search('');apply('');go(1);}}>{categories[k]}</button>)}
    </div>
    <Card extra="memory">
      <div className="spread memory-actions">
        <form className="search" onSubmit={e=>{e.preventDefault();apply(query);go(1);}}>
          <Search/><input aria-label="搜索记忆" type="search" placeholder={'搜索'+categories[section]} value={query} maxLength={100} onChange={e=>{search(e.target.value);if(!e.target.value){apply('');go(1);}}}/>
          <button className="plain">搜索</button>
        </form>
        {(notes||follow)&&<button className="primary" disabled={busy||!result} onClick={()=>edit({id:'',text:'',...(notes?{pinned:false}:{at:Date.now()+3600000})})}><Plus/>{notes?'添加记忆':'添加待办'}</button>}
      </div>
      {!result?<Load error={error} retry={refetch}/>:<>
        {result.items.length===0?<div className="empty"><span className="tile"><BookHeart/></span><h3>{filter?'没有匹配的记录':'还没有'+categories[section]}</h3>
          <p>{filter?'换个词搜搜看。':notes?'添加一个小习惯，下次聊天她就有机会想起来。':follow?'想让她之后关心的事可以放在这里。':'以后聊到的内容会出现在这里。'}</p></div>:
        result.items.map(row=><div className="memory-row" key={row.id}>
          <div className="prose">
            {row.pinned&&<span className="chip"><Pin/>置顶</span>}
            {sections[row.id]&&<small>{sections[row.id]}</small>}
            {!!row.at&&<small>{new Date(row.at).toLocaleString('zh-CN')}</small>}
            {turns?<><p><b>我</b>{row.user}</p><p><b>{current.name}</b>{row.assistant}</p></>:<p>{row.text}</p>}
          </div>
          <div className="btn-row">
            {follow&&<button className="plain" disabled={busy} onClick={()=>actions('complete',row)}><Check/>完成</button>}
            <button aria-label="编辑" title="编辑" disabled={busy} className="icon" onClick={()=>edit(row)}><Pencil/></button>
            <button aria-label="删除" title="删除" disabled={busy} className="icon danger" onClick={()=>actions('delete',row)}><Trash2/></button>
          </div>
        </div>)}
        <div className="spread pager"><span>共 {result.filtered} 条</span><div className="btn-row">
          <button className="icon" aria-label="上一页" disabled={result.page<=1} onClick={()=>go(result.page-1)}><ChevronLeft/></button>
          {result.page} / {result.pages}<button aria-label="下一页" className="icon" disabled={result.page>=result.pages} onClick={()=>go(result.page+1)}><ChevronRight/></button>
        </div></div>
      </>}
    </Card>
    {draft&&<Modal title={(draft.id?'编辑':'添加')+categories[section]} busy={busy} close={()=>edit(undefined)}>
      <div className="stack">
        {turns?<><label>我<textarea rows={4} value={draft.user} onChange={e=>edit({...draft,user:e.target.value})}/></label>
          <label>{current.name}<textarea rows={5} value={draft.assistant} onChange={e=>edit({...draft,assistant:e.target.value})}/></label></>:
          <label>内容<textarea aria-label="内容" rows={5} autoFocus value={draft.text} onChange={e=>edit({...draft,text:e.target.value})}/></label>}
        {notes&&<div className="spread"><span>置顶</span><Switch checked={!!draft.pinned} label="置顶" onChange={pinned=>edit({...draft,pinned})}/></div>}
        {follow&&<label>跟进时间<input type="datetime-local" value={draft.at?localTime(draft.at):''} onChange={e=>edit({...draft,at:Date.parse(e.target.value)})}/></label>}
        <button disabled={busy||follow&&!draft.at} className="primary" onClick={()=>{
          const values=turns?{id:draft.id,user:draft.user,assistant:draft.assistant}:
            {id:draft.id,text:draft.text,...(notes?{pinned:!!draft.pinned}:follow?{at:draft.at}:{})};
          void actions(draft.id?'save':'add',values);
        }}>{busy&&<Spinner/>}保存</button>
      </div>
    </Modal>}
    {mode&&<Transfer mode={mode} reload={refetch} close={()=>setMode(undefined)}/>}
  </>;
}
