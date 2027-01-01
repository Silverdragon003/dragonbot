// One FIFO for the small mutations of a single companion. Background
// inference runs outside the lane. Only its guarded commit comes back here.
export function createWriteLane(){
  let tail=Promise.resolve(),pending=0;
  function enqueue(work){
    pending++;
    const result=tail.then(work).finally(()=>{pending--;});
    tail=result.catch(()=>{});
    return result;
  }
  async function drain(){
    // A finishing turn may enqueue the archive for a just-ended call.
    while(pending)await tail;
  }
  return Object.freeze({enqueue,drain,get pending(){return pending;}});
}
