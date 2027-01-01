// Preserve arrival order within a single lane. The companion owns two
// independent lanes: message delivery (may wait for a model or transport)
// and short background commits (never wait for the message transport).
export function createSerialLane(){
  let tail=Promise.resolve(),pending=0;
  function enqueue(work){
    pending++;
    const result=tail.then(work).finally(()=>{pending--;});
    tail=result.catch(()=>{});
    return result;
  }
  async function drain(){
    while(pending)await tail;
  }
  return Object.freeze({enqueue,drain,get pending(){return pending;}});
}
