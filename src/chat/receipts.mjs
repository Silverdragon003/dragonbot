import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {openPrivateJson} from '../memory/vault.mjs';

// Keep the 2.x conversation readable. Only opaque delivery identifiers,
// timestamps and outcomes belong in this separate, account-bound ledger.
export function openReceipts(folder,key,app,owner){
  const id=createHash('sha256').update(JSON.stringify(['delivery/v1',app,owner])).digest();
  const file=join(folder,'outbound-'+id.toString('hex')+'.enc');
  const vault=openPrivateJson(file,key,id,value=>value?.version===1&&Array.isArray(value.items));
  const data=vault.load()??{version:1,items:[]};
  return {
    reserve(id,at,anchor){
      const source=anchor?createHash('sha256').update(String(anchor)).digest('hex'):undefined;
      if(source&&data.items.some(item=>item.source===source))return false;
      // An unresolved attempt after restart is unknown, never a retry ticket.
      data.items=[...data.items,{id,at,source,status:'unknown'}].slice(-256);
      vault.save(data);
      return true;
    },
    settle({id,status}){
      const row=data.items.find(item=>item.id===id);
      if(row){row.status=status;vault.save(data);}
    }
  };
}
