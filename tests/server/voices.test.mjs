import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {replaceRemovedVoices} from '../../providers/realtime/call-options.mjs';
import {profileDir} from '../../providers/profile.mjs';
import {openProfiles} from '../../apps/server/profiles.mjs';
import {createVoiceSync} from '../../apps/server/voices.mjs';

function fixture(t){
  const root=mkdtempSync(join(tmpdir(),'dragon-voice-sync-'));
  t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:3}));
  const stub=new Map(),batches=[];
  const protection={
    seal(bytes){
      const mark=randomBytes(16).toString('hex');
      stub.set(mark,Buffer.from(bytes));return Buffer.from(mark);
    },
    sealMany(rows){batches.push(rows.length);return rows.map(row=>this.seal(row));},
    open(key){return Buffer.from(stub.get(key.toString()));}
  };
  const reopen=()=>openProfiles({root,protection,env:{},create:true});
  const p=reopen(),[a,b]=p.list();
  p.worker(a.id);p.worker(b.id);
  const sync=createVoiceSync({profiles:p});
  const file=id=>join(profileDir(root,id),'voice-usage.dpapi');
  const read=id=>JSON.parse(protection.open(readFileSync(file(id))));
  const put=(id,data)=>writeFileSync(file(id),protection.seal(Buffer.from(JSON.stringify(data))));
  return {root,p,a:a.id,b:b.id,sync,file,read,put,batches,reopen};
}
const state={ttsJa:'both',ttsZh:'both',qqTtsJa:'both',qqTtsZh:'@call'};
const first={id:'one',language:'ja'},other={id:'two',language:'zh'};
const edit=(removed,voices)=>({type:'voiceMenu',voiceRevision:'r'+removed,changed:true,removed,voices});
const menu={type:'callMenu',voiceRevision:'startup'};
const ok={failed:[]};

test('language narrowing patches only affected choices, acknowledges each peer once, never stores a prompt',t=>{
  const {p,a,b,sync,read,batches}=fixture(t);
  assert.deepEqual(sync.applied(a,{...state,token:'private',text:'secret'}),ok);
  assert.deepEqual(sync.applied(b,state),ok);
  assert.deepEqual(read(a),state);
  sync.applied(a,{...state,other:'changed'});
  assert.deepEqual(batches,[1,1]);
  const packet=edit('both',[other,first,{id:'both',language:'zh'}]);
  assert.deepEqual(sync.changed(a,packet),ok);
  assert.equal(batches.at(-1),2);
  const patch={ttsJa:{from:'both',to:'one'},qqTtsJa:{from:'both',to:'one'}};
  assert.deepEqual(p.worker(a).voiceChanges,patch);
  assert.deepEqual(p.worker(b).voiceChanges,patch);
  assert.equal(read(b).ttsZh,'both');
  assert.equal(read(b).qqTtsZh,'@call');
  sync.applied(b,state); // Sent before the reload was delivered.
  assert.deepEqual(read(b).changes,patch);
  const updated={...state,ttsJa:'one',qqTtsJa:'one'};
  sync.applied(a,updated);
  assert.deepEqual(read(a),updated);
  assert.deepEqual(read(b).changes,patch);
  const count=batches.length;
  sync.changed(a,packet);
  assert.equal(batches.length,count);
  sync.changed(b,{...menu,type:'voiceMenu',changed:false});
  sync.applied(b,updated);
  assert.deepEqual(read(b),updated);
  assert.ok(!p.worker(b).voiceChanges);
});

test('offline edits chain from the original ID and a newer manual choice survives restart',t=>{
  const {p,a,b,sync,read,reopen}=fixture(t);
  p.save(b,{enabled:false},p.get(b).revision);
  sync.applied(b,state);
  sync.changed(a,edit('both',[first,other]));
  sync.changed(a,edit('one',[{id:'last',language:'ja'},other]));
  sync.changed(a,edit('two',[{id:'last',language:'ja'}]));
  const changes={ttsJa:{from:'both',to:'last'},qqTtsJa:{from:'both',to:'last'},ttsZh:{from:'both',to:''}};
  assert.deepEqual(read(b).changes,changes);
  const restored=reopen(),resumed=createVoiceSync({profiles:restored});
  const config=restored.worker(b,{offline:true});
  assert.deepEqual(config.voiceChanges,changes);
  const voices=[{id:'last',language:'ja'},{id:'manual',language:'ja'}];
  const user={...state,ttsJa:'manual'};
  const patch=replaceRemovedVoices(user,voices,undefined,config.voiceChanges);
  assert.deepEqual(patch,{ttsZh:'',qqTtsJa:'last'});
  resumed.changed(b,menu);
  resumed.applied(b,{...user,...patch});
  assert.deepEqual(read(b),{...user,...patch});
  assert.ok(!restored.worker(b).voiceChanges);
});

test('broken index, incomplete reports, renames and transient missing components never reset choices',t=>{
  const {a,b,sync,read,put,batches}=fixture(t);
  put(b,{...state,future:{ref:'preserve'}});
  sync.changed(b,{...menu,voiceRevision:''});
  sync.applied(b,{...state,ttsJa:''});
  sync.changed(b,menu);
  sync.applied(b,{...state,type:'memoryError',ttsJa:''});
  sync.applied(b,{...state,ttsJa:undefined});
  sync.changed(a,{...edit(undefined,[]),voiceRevision:'renamed'});
  sync.changed(a,edit('both',[{id:'both'}]));
  sync.changed(a,{...edit('both',[first]),changed:false});
  assert.equal(batches.length,0);
  assert.deepEqual(read(b),{...state,future:{ref:'preserve'}});
  sync.applied(b,{...state,ttsJa:'manual',owner:'never-save'});
  assert.deepEqual(read(b),{...state,ttsJa:'manual',future:{ref:'preserve'}});
});

test('bad usage for one peer stays untouched, other peers still get pending changes',t=>{
  const {p,a,b,sync,file,read}=fixture(t);
  const never=p.add({name:'未启动',enabled:false});
  sync.applied(a,state);
  writeFileSync(file(b),'broken');
  assert.deepEqual(sync.changed(a,edit('both',[first,other])),{failed:[b]});
  assert.equal(readFileSync(file(b),'utf8'),'broken');
  assert.equal(read(a).changes.ttsZh.to,other.id);
  assert.ok(!existsSync(file(never.id)));
  assert.deepEqual(sync.applied(b,state),{failed:[b]});
  assert.equal(readFileSync(file(b),'utf8'),'broken');
});
