import {randomUUID} from 'node:crypto';

// A reservation must be synchronous and durable before the first possible
// write. The transport calls valid again after any throttle/queue delay.
// A dispatched request may have reached the recipient even if we lose the
// connection. Never retry unless the platform positively rejected it.
export async function deliverOnce({signal,allowed,reserve,dispatch,classify,wasDispatched,timeout=30000}){
  const id=randomUUID();
  const result=status=>Object.freeze({id,status});
  const deadline=AbortSignal.timeout(timeout);
  const scope=signal?AbortSignal.any([signal,deadline]):deadline;
  let finished=false;
  const valid=()=>!finished&&!scope.aborted&&allowed()===true;
  try{
    if(!valid())return result('skipped');
    if(reserve(id)!==true)return result('failed');
    if(!valid())return result('skipped');
  }catch{return result('failed');}

  const lost=Promise.withResolvers();
  const abort=()=>lost.resolve(false);
  scope.addEventListener('abort',abort,{once:true});
  try{
    const receipt=await Promise.race([dispatch(valid,scope,id),lost.promise]);
    if(scope.aborted&&wasDispatched?.()===false)return result('skipped');
    return result(receipt===true?'sent':'unknown');
  }catch(error){
    let status;
    try{status=classify?.(error);}catch{}
    return result(status==='failed'||status==='skipped'?status:'unknown');
  }finally{
    finished=true;
    scope.removeEventListener('abort',abort);
  }
}
