import {extname} from 'node:path';
import {readSelected,importFailure} from '../desktop-import.mjs';
import {importMemory as importDocument} from '../../core/memory/import.mjs';
import {maxBytes,formats} from '../../core/memory/transfer.mjs';
export {mergeMemory} from '../../core/memory/import.mjs';

// Resolve either a local selection or the private upload handle on each
// pass. Never trust an inbound object claiming to contain raw document bytes.
export function importMemory(data,req,policy,instance,generation,commit){
  try{
    const bytes=readSelected(req.file,formats,maxBytes);
    const extension=typeof req.file==='string'?extname(req.file):req.file.extension;
    return importDocument(data,{...req,file:{bytes,extension}},policy,instance,generation,commit);
  }catch(error){return importFailure(error);}
}
