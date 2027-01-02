import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync,mkdirSync,mkdtempSync,rmSync,readdirSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openReferenceLibrary,parseWav} from '../../providers/tts/voice-import.mjs';
import {installReferenceLibrary,referenceCatalog,referenceFor} from '../../providers/tts/voice-paths.mjs';
import {acceptsCallOption,callOptions} from '../../providers/realtime/call-options.mjs';

function wave({rate=16000,seconds=2,channels=1,codec=1,bits=16,change=0}={}){
  const frame=channels*bits/8;
  const samples=Buffer.alloc(Math.floor(seconds*rate)*frame);
  samples.writeUInt16LE(change,0);
  const b=Buffer.alloc(44+samples.length);
  b.write('RIFF');b.writeUInt32LE(b.length-8,4);b.write('WAVEfmt ',8);
  b.writeUInt32LE(16,16);b.writeUInt16LE(codec,20);b.writeUInt16LE(channels,22);
  b.writeUInt32LE(rate,24);b.writeUInt32LE(rate*frame,28);
  b.writeUInt16LE(frame,32);b.writeUInt16LE(bits,34);b.write('data',36);
  b.writeUInt32LE(samples.length,40);samples.copy(b,44);
  return b;
}
function make(t,options){
  const dir=mkdtempSync(join(tmpdir(),'qq-voice-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'声线.wav'),lib=openReferenceLibrary(dir);
  writeFileSync(file,wave(options));
  const preview={action:'preview',file};
  const apply=(patch={})=>({file,action:'apply',revision:lib.ingest(preview).revision,name:'冬雪',language:'both',...patch});
  return {dir,file,lib,preview,apply};
}

test('WAV import measures whole frames, allows PCM and float and discards unrelated metadata',()=>{
  for(const options of [{bits:8},{bits:24,channels:2},{codec:3,bits:32,rate:96000,seconds:1},{seconds:60,rate:8000}]){
    const source=wave(options);
    const {wav,info}=parseWav(source);
    assert.deepEqual(wav,source);
    assert.equal(info.seconds,options.seconds??2);
  }
  const source=wave(),chunk=Buffer.alloc(16);
  chunk.write('JUNK');chunk.writeUInt32LE(8,4);chunk.write('metadata',8);
  const extra=Buffer.concat([source.subarray(0,12),chunk,source.subarray(12)]);
  extra.writeUInt32LE(extra.length-8,4);
  assert.deepEqual(parseWav(extra).wav,source);
});

test('invalid audio streams, oversized chunks, unaligned samples and non-finite audio are rejected',()=>{
  const bad=wave();bad.writeUInt32LE(9999,28);
  const forged=wave();forged.writeUInt32LE(0xffffffff,40);
  const nan=wave({codec:3,bits:32});nan.writeFloatLE(NaN,44);
  const unaligned=wave();unaligned.writeUInt32LE(unaligned.length-45,40);
  for(const b of [bad,forged,nan,unaligned,wave({codec:7}),wave({seconds:.9}),wave({seconds:61}),wave({channels:3}),
    wave({bits:16,codec:3}),wave({rate:7000}),Buffer.alloc(68),wave().subarray(0,45)])assert.throws(()=>parseWav(b));
});

test('a preview writes nothing, has one target, cannot be replayed after a change and never replaces Iro',t=>{
  const a=make(t),b=make(t);
  const action=a.apply({language:'ja'});
  assert.equal(a.lib.ingest(a.preview).info.seconds,2);
  assert.deepEqual(readdirSync(a.dir),['声线.wav']);
  assert.equal(b.lib.ingest(action).result,'conflict');
  assert.equal(a.lib.ingest({...action,name:'../iro'}).result,'name');
  const shared=[{id:'iro',name:'Iro'}];
  assert.equal(a.lib.ingest(action,shared).result,'conflict');
  assert.equal(a.lib.ingest({...action,revision:a.lib.ingest(a.preview,shared).revision,name:'iro'},shared).result,'sameName');
  writeFileSync(a.file,wave({change:3}));
  assert.equal(a.lib.ingest(action).result,'conflict');
  assert.deepEqual(a.lib.catalog(),[]);
  assert.deepEqual(b.lib.catalog(),[]);
  const done=a.lib.ingest(a.apply({language:'ja'}));
  assert.equal(done.result,'ok');
  const catalog=openReferenceLibrary(a.dir).catalog();
  assert.equal(catalog.length,1);
  assert.equal(catalog[0].name,'冬雪');
  assert(acceptsCallOption('ttsJa',done.id,catalog));
  assert(!acceptsCallOption('ttsZh',done.id,catalog));
  assert.equal(callOptions({},catalog).ttsJa,'iro');
  assert.equal(a.lib.ingest(a.preview).result,'duplicate');
  assert.equal(b.lib.reference(done.id),null);
  writeFileSync(a.file,wave({change:4}));
  assert.equal(a.lib.ingest(a.apply()).result,'sameName');
  assert.equal(a.lib.ingest(a.apply({name:'山谷',language:'zh'})).result,'ok');
  assert.equal(a.lib.catalog().length,2);
  writeFileSync(catalog[0].file,wave({change:5}));
  assert.equal(a.lib.reference(done.id),null);
  assert.equal(a.lib.catalog().length,1);
});

test('shared imports keep the same ID and audio across rename, reject stale edits and remove only a verified copy',t=>{
  const a=make(t),other=openReferenceLibrary(a.dir);
  const {id}=a.lib.ingest(a.apply({language:'zh'}));
  const before=other.resolve(id),source=readFileSync(a.file);
  const edit=(lib,operation,name)=>({action:'apply',voiceId:id,revision:lib.menu().voiceRevision,operation,name});
  const stale=edit(other,'remove');
  const rename=edit(a.lib,'rename','晨雪');
  assert.equal(other.edit(rename).result,'conflict');
  assert.equal(a.lib.edit({...rename,name:'../../x'}).result,'name');
  assert.equal(a.lib.edit({...rename,voiceId:'../../x'}).result,'conflict');
  assert.equal(a.lib.edit(rename).result,'ok');
  assert.deepEqual(other.resolve(id),{...before,name:'晨雪'});
  assert.equal(other.menu().voices[0].language,'zh');
  assert.equal(other.edit(stale).result,'conflict');
  const remove=edit(other,'remove');
  assert(existsSync(before.file));
  assert.equal(other.edit({...remove,file:a.file}).result,'ok');
  assert.equal(a.lib.resolve(id),null);
  assert.deepEqual(a.lib.menu().voices,[]);
  assert(!existsSync(before.file));
  assert.deepEqual(readFileSync(a.file),source);
  assert.equal(a.lib.ingest(a.apply()).id,id);
  const retry=edit(other,'remove');
  writeFileSync(before.file,wave({change:4}));
  assert.equal(other.edit(retry).result,'conflict');
  assert(existsSync(before.file));
});

test('editing a shared voice commits name and languages together, preserving the verified WAV and ID',t=>{
  const a=make(t),{id}=a.lib.ingest(a.apply({language:'ja'}));
  const {file,sha256}=a.lib.resolve(id);
  const contents=readFileSync(file);
  const peer=openReferenceLibrary(a.dir);
  const edit=(language,name='冬雪')=>({action:'apply',operation:'update',voiceId:id,name,language,
    revision:a.lib.menu().voiceRevision});
  const stale=edit('zh');
  for(const invalid of ['',undefined,null,'de','all',true,['zh'],{}]){
    assert.equal(a.lib.edit(edit(invalid,'无效')).result,'language');
  }
  assert.equal(a.lib.menu().voiceRevision,stale.revision);
  assert.equal(a.lib.edit(edit('both')).result,'ok');
  assert.equal(a.lib.edit(stale).result,'conflict');
  assert.equal(peer.resolve(id).language,undefined);
  assert(acceptsCallOption('ttsZh',id,peer.menu().voices));
  assert(acceptsCallOption('ttsJa',id,peer.menu().voices));
  assert.equal(a.lib.edit(edit('zh','初雪')).result,'ok');
  assert.equal(peer.resolve(id).name,'初雪');
  assert.equal(peer.resolve(id).language,'zh');
  assert(!acceptsCallOption('ttsJa',id,peer.menu().voices));
  assert.equal(peer.resolve(id).sha256,sha256);
  assert.deepEqual(readFileSync(file),contents);
  assert.deepEqual(readFileSync(a.file),contents);
  assert.equal(peer.menu().voices.length,1);
});

test('configured language overrides broaden support and deletion follows the verified source only',t=>{
  const a=make(t);
  const shared=[{id:'iro',sha256:'c'.repeat(64),name:'Iro',language:'ja'}];
  const edit=(operation,language,name='银龙')=>a.lib.edit({action:'apply',voiceId:'iro',operation,name,language,
    revision:a.lib.menu(shared).voiceRevision},shared);
  assert.equal(edit('update','both').result,'ok');
  assert.equal(shared[0].language,'ja');
  const peer=openReferenceLibrary(a.dir);
  assert.equal(peer.resolve('iro',shared[0]).language,undefined);
  assert.equal(peer.resolve('iro',shared[0]).name,'银龙');
  assert.equal(edit('update','zh').result,'ok');
  assert.equal(peer.resolve('iro',shared[0]).language,'zh');
  assert.equal(peer.resolve('iro',{...shared[0],sha256:'b'.repeat(64)}).language,'ja');
  assert.equal(edit('update','ja','Iro').result,'ok');
  assert.deepEqual(JSON.parse(readFileSync(join(a.dir,'references','display.json'),'utf8')),[]);
  assert.equal(peer.resolve('iro',shared[0]).language,'ja');
  assert.equal(edit('remove').result,'ok');
  assert.equal(edit('restore').result,'conflict');
  assert.equal(edit('rename').result,'conflict');
  assert.equal(peer.resolve('iro',shared[0]),null);
  assert.equal(peer.resolve('iro',{...shared[0],sha256:'b'.repeat(64)}).language,'ja');
  assert.deepEqual(peer.menu(shared).voices,[]);
});

test('configured and legacy deletion preserves source WAVs, frees names and allows an explicit new import',t=>{
  const a=make(t);
  const legacyDir=join(a.dir,'companions','a'.repeat(32));
  mkdirSync(legacyDir,{recursive:true});
  const legacy=openReferenceLibrary(legacyDir);
  const {id}=legacy.ingest({...a.apply(),revision:legacy.ingest(a.preview).revision,language:'ja'});
  const shared=[{id:'iro',sha256:'c'.repeat(64),name:'Iro',file:'not a path to write'}];
  const edit=(voiceId,operation,name)=>a.lib.edit({action:'apply',voiceId,operation,name,revision:a.lib.menu(shared).voiceRevision},shared);
  assert.deepEqual(a.lib.menu(shared).voices.map(v=>v.id),['iro',id]);
  assert.equal(edit(id,'rename','ＩＲＯ').result,'sameName');
  assert.equal(edit(id,'rename','月夜').result,'ok');
  assert.equal(a.lib.resolve(id).name,'月夜');
  assert.equal(legacy.reference(id).name,'冬雪');
  assert.equal(edit('iro','rename','银龙').result,'ok');
  assert.equal(a.lib.resolve('iro',shared[0]).name,'银龙');
  const change={action:'apply',voiceId:id,operation:'update',name:'银龙',language:'both',revision:a.lib.menu(shared).voiceRevision};
  assert.equal(a.lib.edit(change,shared).result,'sameName');
  assert.equal(edit('iro','remove').result,'ok');
  assert(!a.lib.resolve('iro',shared[0]));
  assert.equal(shared[0].name,'Iro');
  const current=openReferenceLibrary(a.dir).menu(shared);
  assert.doesNotMatch(JSON.stringify(current),/hiddenVoices|银龙/);
  assert.equal(current.voices.length,1);
  assert.equal(edit('iro','restore').result,'conflict');
  assert.equal(a.lib.edit({...change,revision:a.lib.menu(shared).voiceRevision},shared).result,'ok');
  assert.equal(a.lib.resolve(id).language,undefined);
  assert.equal(legacy.reference(id).language,'ja');
  assert.equal(edit(id,'remove').result,'ok');
  const preview=a.lib.ingest(a.preview,shared);
  assert.equal(preview.result,'preview');
  assert.equal(preview.name,undefined);
  assert(!a.lib.resolve(id));
  assert(existsSync(legacy.reference(id).file));
  assert.equal(edit(id,'restore').result,'conflict');
  assert.equal(a.lib.ingest({...a.apply(),name:'银龙',language:'zh',revision:preview.revision},shared).result,'ok');
  const fresh=openReferenceLibrary(a.dir).resolve(id);
  assert.equal(fresh.imported,true);
  assert.equal(fresh.language,'zh');
  assert.notEqual(fresh.file,legacy.reference(id).file);
  assert.equal(edit(id,'rename','新声线').result,'ok');
  assert.equal(a.lib.menu(shared).voices[0].name,'新声线');
  assert.equal(edit(id,'remove').result,'ok');
  assert.equal(existsSync(fresh.file),false);
  assert(existsSync(legacy.reference(id).file));
  assert.deepEqual(openReferenceLibrary(a.dir).menu(shared).voices,[]);
});

test('a WAV previously imported by two profiles appears once and preserves both language selections',t=>{
  const a=make(t);
  const {id}=a.lib.ingest(a.apply({language:'zh'}));
  const dir=join(a.dir,'companions','b'.repeat(32));
  mkdirSync(dir,{recursive:true});
  const second=openReferenceLibrary(dir);
  const other=second.ingest({...a.preview,action:'apply',revision:second.ingest(a.preview).revision,
    name:'旧名字',language:'ja'});
  assert.equal(other.id,id);
  const menu=a.lib.menu();
  assert.equal(menu.voices.length,1);
  assert.equal(menu.voices[0].language,undefined);
  assert.equal(a.lib.resolve(id).language,undefined);
  assert(acceptsCallOption('ttsZh',id,menu.voices)&&acceptsCallOption('ttsJa',id,menu.voices));
  const original=a.lib.reference(id).file;
  assert.equal(a.lib.edit({action:'apply',voiceId:id,operation:'remove',revision:menu.voiceRevision}).result,'ok');
  assert(!a.lib.resolve(id));
  assert.equal(a.lib.menu().voices.length,0);
  assert(existsSync(original)&&second.reference(id));
  // If the legacy directory disappears the old merged shared copy stays deleted.
  const oldIndex=join(dir,'references','voices.json');
  writeFileSync(oldIndex,'[]');
  assert.equal(a.lib.resolve(id),null);
  assert.deepEqual(a.lib.menu().voices,[]);
  assert.equal(a.lib.ingest(a.apply({name:'重新导入'})).result,'ok');
  assert.equal(a.lib.resolve(id).name,'重新导入');
  assert.deepEqual(readFileSync(original),readFileSync(a.file));
});

test('reading a historical deletion never rewrites it or reveals its label, even with a damaged index',t=>{
  const a=make(t),dir=join(a.dir,'references');
  mkdirSync(dir);
  const shared=[{id:'iro',sha256:'a'.repeat(64),name:'内置录音'}];
  const tombstone=JSON.stringify([{...shared[0],hidden:true,name:'先前名称',language:'ja'}]);
  const display=join(dir,'display.json');
  writeFileSync(display,tombstone);
  const current=a.lib.menu(shared);
  assert.ok(current.voiceRevision);
  assert.deepEqual(current.voices,[]);
  assert.doesNotMatch(JSON.stringify(current),/hiddenVoices|先前名称|内置录音/);
  assert.equal(a.lib.resolve('iro',shared[0]),null);
  assert.equal(readFileSync(display,'utf8'),tombstone);
  writeFileSync(join(dir,'voices.json'),'{');
  assert.deepEqual(a.lib.menu(shared),{voices:[],voiceRevision:''});
  const extended=[...shared,{id:'other',name:'可用声线',sha256:'f'.repeat(64)}];
  assert.deepEqual(a.lib.menu(extended).voices.map(v=>v.id),['other']);
  assert.equal(readFileSync(display,'utf8'),tombstone);
  writeFileSync(display,'{');
  assert.deepEqual(a.lib.menu(extended),{voices:[],voiceRevision:''});
});

test('the runtime resolves only its own registered WAVs and refuses modified indexes',t=>{
  const a=make(t);
  const {id}=a.lib.ingest(a.apply());
  installReferenceLibrary(a.lib);
  assert.throws(()=>installReferenceLibrary(a.lib));
  const entry=referenceFor(id);
  assert.equal(entry.imported,true);
  assert.equal(entry.sha256,createHash('sha256').update(readFileSync(entry.file)).digest('hex'));
  assert(referenceCatalog().some(v=>v.id===id));
  assert(!referenceFor('../../bad'));
  const corrupt=join(a.dir,'references','voices.json');
  writeFileSync(corrupt,JSON.stringify([{id:'../voice',name:'外部',sha256:entry.sha256}]));
  assert.equal(referenceFor(id),null);
  assert.deepEqual(a.lib.catalog(),[]);
  assert.equal(a.lib.ingest(a.preview).result,'library');
  assert(readFileSync(corrupt,'utf8').includes('../voice'));
});
