import {randomUUID} from 'node:crypto';

// A provider may finish its transcript after the device has disconnected.
// The connection creates the receipt, never a field in an untrusted packet.
// Separate the lifetime of the device from the bounded final handoff.
export function createCallReceipts({commit,graceMs=10000}){
  const waiting=new Set();
  function open(context,remember){
    let connected=false,closed=false,timer;
    function retire(){
      if(closed)return false;
      closed=true;
      clearTimeout(timer);
      waiting.delete(receipt);
      return true;
    }
    function release(discard=false){
      if(closed)return;
      if(discard||!connected||!remember){retire();return;}
      if(waiting.has(receipt))return;
      waiting.add(receipt);
      timer=setTimeout(retire,graceMs);
      timer.unref?.();
    }
    function finish({graceful,turns}={},onEnd){
      if(!retire())return;
      onEnd?.(graceful===true);
      if(connected&&remember===true&&graceful===true&&Array.isArray(turns)&&turns.length)
        return commit(turns,context);
    }
    const receipt=Object.freeze({id:randomUUID(),connect(){if(!closed)connected=true;},finish,release});
    return receipt;
  }
  return Object.freeze({open,discard(){for(const entry of waiting)entry.release(true);},
    get settling(){return waiting.size>0;}});
}
