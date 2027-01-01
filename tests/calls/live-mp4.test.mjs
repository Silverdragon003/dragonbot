import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const source=readFileSync(new URL('../../apps/call/client/live-mp4.js',import.meta.url),'utf8');
const window={};
runInNewContext(source,{window,Blob});
const convert=window.AstraSeekableMp4;
const mp4=(...parts)=>new Blob(parts,{type:'video/mp4'});
const buf=async file=>Buffer.from(await file.arrayBuffer());
function words(...values){
  const b=Buffer.alloc(values.length*4);
  values.forEach((v,i)=>b.writeUInt32BE(v>>>0,i*4));return b;
}
function box(type,...parts){
  const body=Buffer.concat(parts);
  return Buffer.concat([words(body.length+8),Buffer.from(type),body]);
}
function sub(data,type,n=0){
  for(let i=0;i<data.length;){
    const len=data.readUInt32BE(i);
    assert.ok(len>=8&&len<=data.length-i,'invalid box length');
    if(data.toString('ascii',i+4,i+8)===type&&n--===0)return data.subarray(i+8,i+len);
    i+=len;
  }
  return null;
}
const unpack=b=>Array.from({length:b.length/4},(_,i)=>b.readUInt32BE(4*i));
const ftyp=box('ftyp',Buffer.from('isom'),words(512),Buffer.from('isomiso6'));
const movieHeader=box('mvhd',words(0,0,0,1000,0));
function track(id,video=true,edited=false){
  const tkhd=box('tkhd',words(0x1000003,0,0,0,0,id,0,0,0));
  const mdhd=box('mdhd',words(0,0,0,video?100:200,0));
  const hdlr=box('hdlr',words(0,0),Buffer.from(video?'vide':'soun'));
  const stsd=box('stsd',words(0,1),box(video?'avc1':'mp4a',words(0,0)));
  const stbl=box('stbl',stsd,box('stsz',words(0,0,0)),box('stts',words(0,0)));
  const mdia=box('mdia',mdhd,hdlr,box('minf',box('dinf'),stbl));
  return edited?box('trak',tkhd,box('edts'),mdia):box('trak',tkhd,mdia);
}
function init(edited=false){
  return box('moov',movieHeader,track(5,true,edited),track(2,false),
    box('mvex',box('trex',words(0,5,1,0,0,0)),box('trex',words(0,2,1,20,2,0x2000000))));
}
// Small, synthetic interleaved runs. Same tfhd/trun flags as Chromium,
// plus an audio run using the default duration and size from trex.
function fragment(n,{shift=0,lead=0,empty=false}={}){
  const data=Buffer.from(n?'ghiJKL89':'abcDEF12');
  function build(pos){
    const video=box('traf',box('tfhd',words(0x20020,5,0x1010000)),
      box('tfdt',words(0x1000000,0,n*21)),box('trun',words(0x1000305,2,pos+shift,0x2000000,10,3,10,3)));
    const audio=box('traf',box('tfhd',words(0x20000,2)),box('tfdt',words(0,n*39+lead)),
      box('trun',words(1,empty?0:2,pos+6)));
    return box('moof',box('mfhd',words(0,n+1)),video,audio);
  }
  // Audio needs four bytes per run (2 x 2).
  const payload=Buffer.concat([data,Buffer.from('!!')]);
  return Buffer.concat([build(build(0).length+8),box('mdat',payload)]);
}
function unpackTrack(movie,index){
  const t=sub(movie,'trak',index),mdia=sub(t,'mdia'),table=sub(sub(mdia,'minf'),'stbl');
  return {duration:Number(sub(t,'tkhd').readBigUInt64BE(28)),track:sub(mdia,'mdhd').readUInt32BE(16),
    edits:sub(t,'edts'),get:type=>unpack(sub(table,type)),table};
}

test('a front index replaces fragments, keeps both tracks and resolves every keyframe to its original bytes',async()=>{
  const a=fragment(0),b=fragment(1);
  const input=mp4(ftyp,init(),a.subarray(0,11),a.subarray(11),b);
  const out=await convert(input);
  assert.equal(out.type,'video/mp4');
  const data=await buf(out),movie=sub(data,'moov'),video=unpackTrack(movie,0),audio=unpackTrack(movie,1);
  assert.ok(data.indexOf('moov')<data.indexOf('mdat'));
  assert.equal(sub(movie,'mvex'),null);assert.equal(sub(data,'moof'),null);
  assert.equal(sub(data,'mdat').toString(),'abcDEF12!!ghiJKL89!!');
  assert.equal(sub(movie,'mvhd').readUInt32BE(16),410);
  assert.equal(video.duration,410);assert.equal(audio.duration,395);
  assert.equal(video.track,41);assert.equal(audio.track,79);
  assert.deepEqual(video.get('stts'),[0,3,1,10,1,11,2,10]); // +1 tick gap
  assert.deepEqual(audio.get('stts'),[0,3,1,20,1,19,2,20]); // -1 tick overlap
  assert.deepEqual(video.get('stss'),[0,2,1,3]);
  assert.deepEqual(audio.get('stsc'),[0,1,1,2,1]);
  assert.deepEqual(video.get('stsz'),[0,0,4,3,3,3,3]);
  for(const [t,expected] of [[video,['abc','ghi']],[audio,['12','89']]]){
    const offsets=t.get('stco').slice(2);
    assert.deepEqual(offsets.map(at=>data.toString('ascii',at,at+expected[0].length)),expected);
  }
  assert.equal(sub(audio.table,'stss'),null);
  assert.equal(await convert(out),out);
});

test('different track start times keep the late audio offset via an empty edit',async()=>{
  const data=await buf(await convert(mp4(ftyp,init(),fragment(0,{lead:10}))));
  const movie=sub(data,'moov'),audio=unpackTrack(movie,1);
  assert.equal(unpackTrack(movie,0).edits,null);
  assert.equal(audio.duration,250);
  assert.deepEqual(unpack(sub(audio.edits,'elst')),[0,2,50,0xffffffff,65536,200,0,65536]);
});

test('coincident canvas frames keep every sample and the total duration, including across fragments',async()=>{
  const moov=box('moov',movieHeader,track(5),box('mvex',box('trex',words(0,5,1,0,2,0x2000000))));
  function run(start,...deltas){
    const make=pos=>box('moof',box('traf',box('tfhd',words(0x20000,5)),box('tfdt',words(0,start)),
      box('trun',words(0x101,deltas.length,pos,...deltas))));
    return Buffer.concat([make(make(0).length+8),box('mdat',Buffer.alloc(deltas.length*2,0x61))]);
  }
  for(const [fragments,expected,total] of [
    [[run(0,12,0,20)],[0,3,1,12,1,1,1,19],32],
    [[run(0,0,0,7,0)],[0,3,2,1,1,4,1,1],7],
    [[run(0,9,2),run(9,10)],[0,3,1,9,1,1,1,9],19]
  ]){
    const out=await buf(await convert(mp4(ftyp,moov,...fragments)));
    const v=unpackTrack(sub(out,'moov'),0);
    assert.deepEqual(v.get('stts'),expected);assert.equal(v.track,total);
    assert.equal(v.get('stsz')[2]*2,sub(out,'mdat').length);
  }
  await assert.rejects(convert(mp4(ftyp,moov,run(0,0,1))));
  await assert.rejects(convert(mp4(ftyp,moov,run(0,20,10),run(10,10))));
});

test('a malformed or unsupported fragment never yields a misleading partial index',async()=>{
  const full=mp4(ftyp,init(),fragment(0));
  for(const file of [
    full.slice(0,-1,full.type),mp4(ftyp,init(),fragment(0,{shift:-5})),
    mp4(ftyp,init(),fragment(0,{shift:2})),mp4(ftyp,init(),fragment(0,{empty:true})),
    mp4(ftyp,init(true),fragment(0)),mp4(ftyp,init()),mp4('not an mp4 file'),mp4(ftyp,words(7,3))
  ])await assert.rejects(convert(file));
  const webm=new Blob(['webm'],{type:'video/webm'});
  assert.equal(await convert(webm),webm);
});

test('explicit per-sample flags, signed composition offsets and chained runs produce separate chunks',async()=>{
  const moov=box('moov',movieHeader,track(5),box('mvex',box('trex',words(0,5,1,10,2,0))));
  function fragment(offset){
    return box('moof',box('traf',box('tfhd',words(0x20000,5)),
      box('trun',words(0x1000c01,2,offset,0x2000000,1,0x1010000,-1)),
      box('trun',words(0x400,1,0x2000000))));
  }
  const data=await buf(await convert(mp4(ftyp,moov,fragment(fragment(0).length+8),box('mdat',Buffer.from('ABCDEF')))));
  const video=unpackTrack(sub(data,'moov'),0);
  assert.deepEqual(video.get('stss'),[0,2,1,3]);
  assert.deepEqual(video.get('ctts'),[0x1000000,3,1,1,1,0xffffffff,1,0]);
  assert.deepEqual(video.get('stsc'),[0,2,1,2,1,2,1,1]);
  assert.deepEqual(video.get('stco').slice(2).map(p=>data.toString('ascii',p,p+2)),['AB','EF']);
});

test('a take past 4 GiB uses co64 and never loads the whole recording to rebuild its index',async()=>{
  // A sparse fixture counts payload references without allocating gigabytes.
  const html={};
  class Parts{constructor(parts){this.parts=parts;}}
  runInNewContext(source,{window:html,Blob:Parts});
  const head=Buffer.concat([ftyp,init(),fragment(0),words(1),Buffer.from('mdat'),words(1,16)]);
  const tail=fragment(1),size=head.length+2**32+tail.length;
  let loaded=0;
  const file={size,type:'video/mp4',slice(start,end){
    return {length:end-start,async arrayBuffer(){
      assert.ok(end-start<=8192);loaded+=end-start;
      const b=new Uint8Array(Math.min(end,size)-start);
      if(start<head.length)b.set(head.subarray(start,end));
      else b.set(tail.subarray(start-size+tail.length));
      return b.buffer;
    }};
  }};
  const {parts}=await html.AstraSeekableMp4(file);
  const [,moov,mdat]=parts.map((a,i)=>i<3?Buffer.from(a):null);
  const table=unpackTrack(sub(moov,'moov'),0).table;
  const co64=sub(table,'co64'),first=BigInt(ftyp.length+moov.length+16);
  assert.equal(sub(table,'stco'),null);
  assert.equal(co64.readBigUInt64BE(8),first);
  assert.equal(co64.readBigUInt64BE(16),first+2n**32n+10n);
  assert.equal(mdat.readBigUInt64BE(8),2n**32n+36n);
  assert.ok(loaded<=16384);
});
