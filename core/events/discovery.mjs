import {randomUUID} from 'node:crypto';
import {deliverOnce} from './delivery.mjs';

// The built-in registration maps the few 2.x columns that belong to this
// plugin. Its hooks never receive the dialogue, the owner ID, a sender,
// the account vault, or a reference into the private conversation.
export function createDiscoveryHost({plugin,fields,get,save,meter,now=Date.now,subscribe,preferences}){
  const scope=randomUUID();
  const toggles=[fields.enabled,fields.sharing,fields.replies,fields.comments];
  let active=false,run,publicWork,unsubscribe;
  const snapshot=data=>{
    // The application projects network preferences. A plugin never sees the record.
    const {webMode,searchEngine}=preferences(data);
    const out={webMode,searchEngine};
    for(const key of toggles)out[key]=data[key]??(key!==fields.comments);
    return Object.freeze(out);
  };
  const read=()=>snapshot(get()??{});
  const allowed=(kind,info=read())=>info[fields.enabled]===true&&info.webMode==='auto'&&
    (kind==='comment'?info[fields.comments]===true:kind==='reply'?info[fields.replies]===true:
      kind==='share'&&info[fields.sharing]===true);
  const registered=()=>!!run&&active&&!!get();
  const log=()=>structuredClone(get()?.[fields.log]??[]);
  const cursor=()=>get()?.[fields.cursor]??0;
  function stats(){
    const data=get();
    if(!data)return {};
    const info=read();
    return {...Object.fromEntries(toggles.map(k=>[k,info[k]])),[fields.count]:data[fields.log]?.length||0};
  }
  function retire(){
    const old=run;
    run=publicWork=undefined;
    unsubscribe?.();unsubscribe=undefined;
    old?.abort();
  }
  function stop(){
    if(!active)return;
    active=false;
    const was=!!run;
    retire();
    if(was)plugin.stop();
  }
  function start(){
    active=true;
    if(!get()||!read()[fields.enabled]||run)return;
    run=new AbortController();
    plugin.start(scope,read,meter);
    unsubscribe=subscribe?.();
  }
  function changed(before){
    const prior=snapshot(before),next=read();
    if(!active||Object.keys(next).every(k=>prior[k]===next[k]))return;
    const was=!!run;
    retire();
    if(!next[fields.enabled]){
      if(was)plugin.stop();
      return;
    }
    if(was){run=new AbortController();unsubscribe=subscribe?.();}else start();
    plugin.changed(prior,next);
  }
  function clear(){
    if(!get())return;
    get()[fields.log]=[];
    if(run){retire();run=new AbortController();plugin.clear();unsubscribe=subscribe?.();}
  }
  function control(intent){
    const result=plugin.control(intent,read(),log());
    if(!result)return;
    let ok=true;
    if(result.clear){clear();ok=save();}
    else if(toggles.includes(result.key)&&typeof result.value==='boolean'){
      const before=get();
      ok=save({...before,[result.key]:result.value});
      if(ok)changed(before);
    }
    return {clear:result.clear,text:ok?result.text||plugin.summary(read()):'设置没能保存，检查一下电脑上的 DragonBot。'};
  }
  async function guarded(current,execute){
    if(!registered()||!current())return;
    const instance=run;
    const signal=AbortSignal.any([instance.signal,AbortSignal.timeout(115000)]);
    const live=()=>run===instance&&!signal.aborted&&registered()&&current();
    const cancel=Promise.withResolvers();
    const retireTask=()=>cancel.resolve();
    signal.addEventListener('abort',retireTask,{once:true});
    try{return await Promise.race([execute({live,signal}),cancel.promise]);}
    finally{signal.removeEventListener('abort',retireTask);}
  }
  function pulse(available){
    if(!registered()||publicWork||!available()||!['reply','comment'].some(k=>allowed(k)))return publicWork;
    const task=guarded(available,({live,signal})=>plugin.pulse(live,{signal,deliver:job=>{
      const permitted=()=>live()&&['reply','comment'].includes(job.kind)&&allowed(job.kind)&&job.allowed();
      return deliverOnce({...job,signal:job.signal?AbortSignal.any([signal,job.signal]):signal,allowed:permitted});
    }})).finally(()=>{if(publicWork===task)publicWork=undefined;});
    return publicWork=task;
  }
  async function local(action,available){
    // Signing out is a local revocation, even if browsing is turned off.
    if(action==='logout'&&active&&!run&&get()){
      plugin.start(scope,read,meter);
      try{await plugin.local(action);}finally{if(!run)plugin.stop();}
      return;
    }
    if(!registered())return;
    if(['logout','cancel','resume','login'].includes(action)){
      const instance=run;
      await plugin.local(action,{signal:instance.signal});
      if(run===instance&&(action==='login'||action==='resume'))await pulse(available);
    }
  }
  function chance(){
    const data=get();
    return registered()&&allowed('share')&&(data.checks===1||data.checks===6||
      (data.checks>1&&!data.browsed&&data[fields.day]!==data.day));
  }
  function reserve(){
    const data=get();
    data[fields.day]=data.day;
    const previous=cursor();
    data[fields.cursor]=plugin.next(previous);
    return previous;
  }
  function prepare(intent,current,position=cursor()){
    const sharing=intent.kind==='share';
    const permitted=()=>current()&&(sharing?allowed('share'):read().webMode!=='off');
    return guarded(permitted,async({live,signal})=>{
      let draft;
      try{draft=await plugin.select(intent,{cursor:position,log:log(),preferences:read(),signal,live,progress:meter});}
      catch(error){
        if(!live()||error?.kind==='cancelled')return;
        if(!sharing)return {notice:plugin.error(error),live};
      }
      if(!draft||!live())return;
      const remember=shared=>{
        if(!registered()||signal.aborted||!draft.record)return;
        const history=plugin.history(log(),draft.record,now(),shared);
        get()[fields.log]=structuredClone(history);
        if(!sharing&&shared&&draft.advance)get()[fields.cursor]=plugin.next(position);
      };
      return {text:draft.text,body:draft.body,withoutLinks:draft.withoutLinks,link:draft.link,prompt:draft.prompt,
        live,signal,remember,settle(result){
          // Only an opaque receipt crosses the delivery boundary.
          if(result.status==='sent')remember(true);
          plugin.receipt?.(result);
        }};
    });
  }
  return Object.freeze({start,stop,changed,stats,clear,pulse,local,control,prepare,chance,reserve,
    id:plugin.id,help:plugin.help,match:plugin.match,notice:intent=>plugin.notice(intent,read()),
    get signal(){return run?.signal;},
    owns:name=>toggles.includes(name),reading:plugin.reading});
}
