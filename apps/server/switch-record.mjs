import {createHash} from 'node:crypto';
import {lstatSync,readFileSync} from 'node:fs';
import {isAbsolute,join} from 'node:path';
import {check} from './archive-paths.mjs';

const hash=value=>createHash('sha256').update(value).digest();
const decode=bytes=>JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
export const phases=['locked','verified','activating','complete','cancelled'];
export const opposite=to=>to==='3.0'?'2.x':'3.0';
export const active3=row=>row&&(row.phase==='complete'&&row.to==='3.0'||row.phase==='cancelled'&&row.from==='3.0');
// Only this small reader is needed at startup. Bind the receipt to the data
// root first, then the caller verifies the appropriate local resource root.
export function switchRecord(loc){
  const {protection,backupDir}=loc;
  const file=join(backupDir,'switch.dpapi');
  const scope=hash(JSON.stringify(['DragonBot/switch/v1',loc.kind,loc.root])).toString('hex');
  function read(){
    const stat=lstatSync(file,{throwIfNoEntry:false});
    if(!stat)return null;
    check(stat.isFile()&&stat.nlink===1&&stat.size<=1024*1024,'migration-journal');
    const bytes=protection.open(readFileSync(file));
    try{
      let row;
      try{row=decode(bytes);}catch{check(false,'migration-journal');}
      check(row?.version===1&&row.scope===scope&&typeof row.id==='string'&&typeof row.lease==='string'&&
        phases.includes(row.phase)&&['3.0','2.x'].includes(row.to)&&row.from===opposite(row.to),'migration-journal');
      check(row.localRoot===null||typeof row.localRoot==='string'&&isAbsolute(row.localRoot),'migration-path');
      return row;
    }finally{bytes.fill(0);}
  }
  return {read,file,scope};
}
