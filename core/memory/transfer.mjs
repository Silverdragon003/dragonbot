import {createHash} from 'node:crypto';

export const maxBytes=4*1024*1024,maxEntries=4096;
export const formats=Object.freeze(['.json','.txt','.md']);

// Share revision framing and the small, public error surface with the host.
// Parser exceptions must never expose file paths or partial document text.
export function checkImport(ok,code='file'){
  if(!ok)throw new ImportIssue(code);
}
class ImportIssue extends Error {}
export function importFailure(err){
  return {result:err instanceof ImportIssue?err.message:'file'};
}
export const fingerprint=(...parts)=>{
  const hash=createHash('sha256');
  for(const part of parts){
    const bytes=Buffer.isBuffer(part)?part:Buffer.from(JSON.stringify(part));
    hash.update(String(bytes.length)+':').update(bytes);
  }
  return hash.digest('hex');
};
