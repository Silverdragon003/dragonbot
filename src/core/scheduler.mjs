// Each worker owns a clock. Removing the last subscription releases it.
// A later start gets a fresh registration even if a previous promise stalled.
export function createScheduler({period=60000,set=setInterval,clear=clearInterval}={}){
  const entries=new Map();
  let timer;
  function tick(){
    for(const [key,entry] of entries){
      if(entry.pending)continue;
      entry.pending=true;
      void Promise.resolve().then(()=>entries.get(key)===entry&&entry.run())
        .catch(()=>{}).finally(()=>{entry.pending=false;});
    }
  }
  function subscribe(key,run){
    if(entries.has(key))return entries.get(key).off;
    const entry={run,pending:false,off(){
      if(entries.get(key)!==entry)return;
      entries.delete(key);
      if(!entries.size){clear(timer);timer=undefined;}
    }};
    entries.set(key,entry);
    if(timer===undefined){timer=set(tick,period);timer.unref?.();}
    return entry.off;
  }
  return {subscribe,tick,stop(){for(const entry of entries.values())entry.off();}};
}
