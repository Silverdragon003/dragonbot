// End the local wait immediately even if a provider can only discard results.
// The job must also validate its run before publishing a late result.
export async function untilAborted(signal,work){
  signal.throwIfAborted();
  const cancelled=Promise.withResolvers();
  const abort=()=>cancelled.reject(signal.reason);
  signal.addEventListener('abort',abort,{once:true});
  try{return await Promise.race([cancelled.promise,work()]);}
  finally{signal.removeEventListener('abort',abort);}
}
