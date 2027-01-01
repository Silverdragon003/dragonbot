// One scope per companion run. The write queue only receives synchronous
// validation and publication. A slow provider never holds the queue.
export function createTaskScope(enqueue){
  function scope(){
    return {controller:new AbortController(),tail:Promise.resolve(),tasks:new Map()};
  }
  let run=scope();
  function cancel(){
    const previous=run;
    run=scope();
    previous.controller.abort();
  }
  function schedule(id,{current,read,prepare,commit}){
    const {tasks,controller:{signal}}=run;
    if(tasks.has(id))return tasks.get(id);
    const valid=()=>!signal.aborted&&current();
    const task=run.tail.then(async()=>{
      // Take a new snapshot for the one permitted retry. Never publish a
      // result that became obsolete while waiting for another writer.
      for(let attempt=0;attempt<2&&valid();attempt++){
        const snapshot=read();
        let result;
        // Some providers cannot interrupt a request. Release local waiters
        // on cancellation and ignore any late value or rejection.
        const stopped=Promise.withResolvers();
        const stop=()=>stopped.resolve();
        signal.addEventListener('abort',stop,{once:true});
        try{result=await Promise.race([prepare(snapshot,signal),stopped.promise]);}
        catch{/* The owner decides how to retire an unsuccessful job. */}
        finally{signal.removeEventListener('abort',stop);}
        if(!valid())return;
        const decision=await enqueue(()=>valid()&&commit(snapshot,result,attempt));
        if(decision!=='retry')return;
      }
    }).finally(()=>tasks.delete(id));
    tasks.set(id,task);
    // Failure of one job cannot block the following jobs in the same run.
    run.tail=task.catch(()=>{});
    return task;
  }
  // Wait only for tasks from this run. Cancellation detaches the next run.
  async function drain(){
    const current=run;
    while(current.tasks.size)await current.tail;
  }
  return {schedule,cancel,drain};
}
