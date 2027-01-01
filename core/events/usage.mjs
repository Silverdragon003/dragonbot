// Keep each run's charges even when an answer was interrupted. The event
// interface carries no text, endpoints, binding IDs or credentials.
export function createUsage(id,onEvent){
  let calls=0,tokens=0;
  function start(){calls++;}
  function spent(reply,runId,kind){
    const n=reply?.tokens;
    const charged=Number.isSafeInteger(n)&&n>0?n:0;
    tokens+=charged;
    onEvent?.(Object.freeze({type:'usage',id,runId,kind,tokens:charged}));
  }
  async function measure(runId,kind,request){
    start();
    const result=await request();
    spent(result,runId,kind);
    return result;
  }
  return Object.freeze({get calls(){return calls;},get tokens(){return tokens;},start,spent,measure});
}
