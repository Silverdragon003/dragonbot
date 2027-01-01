'use strict';
// MediaRecorder on Chromium emits a streaming MP4: the init segment has
// empty sample tables and an unknown movie duration. Build a regular MP4
// on the recording device. Only read box headers and timing/offset tables.
// Encoded samples stay in the original Blob and are reused via slice().
window.AstraSeekableMp4=(()=>{
  const limit=0xffffffff;
  function check(ok){if(!ok)throw Error('Unsupported MP4 recording');}
  const view=bytes=>new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  const tag=(v,p)=>String.fromCharCode(v.getUint8(p),v.getUint8(p+1),v.getUint8(p+2),v.getUint8(p+3));
  function integer(v,p,long=false){
    const n=long?Number(v.getBigUint64(p)):v.getUint32(p);
    check(Number.isSafeInteger(n));return n;
  }
  function header(bytes,remaining){
    const v=view(bytes),type=tag(v,4),n=v.getUint32(0);
    const size=n===1?integer(v,8,true):n||remaining,skip=n===1?16:8;
    check(size>=skip&&size<=remaining);
    return {type,size,skip};
  }
  function boxes(bytes){
    const list=[];
    for(let i=0;i<bytes.length;){
      const {type,size,skip}=header(bytes.subarray(i),bytes.length-i);
      const raw=bytes.subarray(i,i+size),body=raw.subarray(skip);
      list.push({type,raw,body,v:view(body)});i+=size;
    }
    return list;
  }
  function one(list,type){
    const found=list.filter(b=>b.type===type);
    check(found.length===1);return found[0];
  }
  function box(type,...parts){
    const n=8+parts.reduce((sum,p)=>sum+p.length,0);
    check(n<=limit);
    const out=new Uint8Array(n);
    view(out).setUint32(0,n);
    for(let i=0;i<4;i++)out[4+i]=type.charCodeAt(i);
    let p=8;
    for(const part of parts){out.set(part,p);p+=part.length;}
    return out;
  }
  function words(values){
    const a=new Uint8Array(values.length*4),v=view(a);
    for(let i=0;i<values.length;i++)v.setUint32(i*4,values[i]);
    return a;
  }
  // Coalesce adjacent equal durations or composition offsets.
  function timeTable(type,values){
    const entries=[];
    for(const value of values){
      if(entries.at(-1)===value)entries[entries.length-2]++;
      else entries.push(1,value);
    }
    const version=type==='ctts'&&values.some(n=>n<0)?1:0;
    return box(type,words([version<<24,entries.length/2]),words(entries));
  }
  function timeField(b){
    const version=b.v.getUint8(0);check(version<=1);
    return version?20:12;
  }
  function durationBox(b,duration){
    const data=b.body.slice(),v=view(data);
    const pos=timeField(b)+(b.type==='tkhd'?8:4);
    check(Number.isSafeInteger(duration)&&duration>0);
    if(v.getUint8(0))v.setBigUint64(pos,BigInt(duration));
    else{check(duration<limit);v.setUint32(pos,duration);}
    return box(b.type,data);
  }
  function readTrack(trak,defaults){
    const parts=boxes(trak.body),tkhd=one(parts,'tkhd');
    const id=tkhd.v.getUint32(timeField(tkhd)),base=defaults.get(id);
    const mdia=boxes(one(parts,'mdia').body),mdhd=one(mdia,'mdhd');
    const timescale=mdhd.v.getUint32(timeField(mdhd)),handler=tag(one(mdia,'hdlr').v,8);
    const minf=boxes(one(mdia,'minf').body),stbl=boxes(one(minf,'stbl').body);
    const stsd=one(stbl,'stsd');
    check(base&&timescale&&['soun','vide'].includes(handler));
    check(stsd.v.getUint32(4)===1&&one(stbl,'stsz').v.getUint32(8)===0);
    // Don't strip a pre-existing edit (e.g. AAC priming) or encryption.
    check(!parts.some(b=>b.type==='edts')&&!['encv','enca'].includes(tag(stsd.v,12)));
    return {id,base,mdia,minf,tkhd,mdhd,timescale,stsd,video:handler==='vide',
      sizes:[],deltas:[],offsets:[],sync:[],chunks:[],end:0};
  }
  function readMovie(body){
    const parts=boxes(body),mvhd=one(parts,'mvhd');
    const timescale=mvhd.v.getUint32(timeField(mvhd));check(timescale);
    const defaults=new Map();
    for(const b of boxes(one(parts,'mvex').body)){
      if(b.type==='trex')defaults.set(b.v.getUint32(4),b.v);
    }
    const tracks=new Map();
    for(const b of parts.filter(b=>b.type==='trak')){
      const t=readTrack(b,defaults);check(!tracks.has(t.id));tracks.set(t.id,t);
    }
    check(tracks.size&&[...tracks.values()].some(t=>t.video));
    return {mvhd,tracks,timescale};
  }
  function fragment(movie,body,position,fileSize){
    let implicitBase=position;
    for(const part of boxes(body).filter(b=>b.type==='traf')){
      const list=boxes(part.body),h=one(list,'tfhd').v,flags=h.getUint32(0);
      const t=movie.tracks.get(h.getUint32(4));check(t);
      check(!list.some(b=>['senc','saiz','saio'].includes(b.type)));
      let p=8;
      const base=flags&1?integer(h,p,true):flags&0x20000?position:implicitBase;
      if(flags&1)p+=8;
      function field(flag,offset){
        if(!(flags&flag))return t.base.getUint32(offset);
        const value=h.getUint32(p);p+=4;return value;
      }
      check(field(2,8)===1);
      const duration=field(8,12),size=field(16,16),sampleFlags=field(32,20);
      const tfdt=list.find(b=>b.type==='tfdt')?.v;
      const start=tfdt?integer(tfdt,4,tfdt.getUint8(0)===1):t.end;
      let address=base,first=true;
      for(const run of list.filter(b=>b.type==='trun')){
        const v=run.v,f=v.getUint32(0),count=v.getUint32(4);
        p=8;
        const next=()=>{const val=v.getUint32(p);p+=4;return val;};
        if(f&1)address=base+(next()|0);
        const firstFlags=f&4?next():sampleFlags;
        if(!count)continue;
        check(count<=1000000&&Number.isSafeInteger(address)&&address>=0&&address+count<=fileSize);
        if(!(f&512))check(size>0&&address+size*count<=fileSize);
        if(first){
          // tfdt is the fragment's actual decode time. Folding its gap or
          // rounding drift into the previous sample prevents long-call skew.
          if(t.deltas.length){
            const last=t.deltas.at(-1)+start-t.end;
            check(last>=0&&last<=limit);t.deltas[t.deltas.length-1]=last;
          }else t.start=start;
          t.end=start;first=false;
        }
        const chunk={address,count};t.chunks.push(chunk);
        for(let i=0;i<count;i++){
          const dt=f&256?next():duration,bytes=f&512?next():size;
          const sf=f&1024?next():i===0?firstFlags:sampleFlags;
          const offset=f&2048?next():0;
          check((dt>0||t.video&&(f&256))&&bytes>0);
          t.deltas.push(dt);t.sizes.push(bytes);
          t.offsets.push((f>>>24)===1?(offset|0):offset);
          if(t.video&&!(sf&0x10000)&&(sf>>>24&3)!==1)t.sync.push(t.sizes.length);
          address+=bytes;t.end+=dt;
        }
        chunk.end=address;
      }
      implicitBase=address;
    }
  }
  // Chromium can timestamp two canvas frames at the same tick during a
  // tab switch. Give each frame a tick, borrowing from the next interval
  // (or the previous one at the tail). Never extend the video or move audio.
  function separateFrames(t){
    if(!t.deltas.includes(0))return;
    check(t.video&&t.offsets.every(n=>n===0));
    let debt=0;
    for(let i=0;i<t.deltas.length;i++){
      const available=t.deltas[i]-debt;
      t.deltas[i]=Math.max(1,available);
      debt=t.deltas[i]-available;
    }
    for(let i=t.deltas.length-1;debt&&i>=0;i--){
      const take=Math.min(debt,t.deltas[i]-1);
      t.deltas[i]-=take;debt-=take;
    }
    check(!debt);
  }
  // Replace timing and indexing. Preserve codec descriptions, rotation,
  // dimensions and language from the recorder's track and media headers.
  function replace(type,list,changes){
    return box(type,...list.map(b=>changes.get(b.type)??b.raw));
  }
  function trackWriter(t,scale,origin){
    check(t.sizes.length&&(!t.video||t.sync[0]===1));
    separateFrames(t);
    const duration=t.end-t.start,span=Math.ceil(duration*scale/t.timescale);
    const lead=Math.max(0,Math.round((t.start/t.timescale-origin)*scale));
    check(lead<=limit&&span<=limit);
    const tkhd=durationBox(t.tkhd,lead+span),mdhd=durationBox(t.mdhd,duration);
    const edits=lead?box('edts',box('elst',words([0,2,lead,limit,65536,span,0,65536]))):new Uint8Array();
    const samples=[t.stsd.raw,timeTable('stts',t.deltas)];
    if(t.offsets.some(n=>n!==0))samples.push(timeTable('ctts',t.offsets));
    if(t.video)samples.push(box('stss',words([0,t.sync.length]),words(t.sync)));
    const counts=[];
    t.chunks.forEach(({count},i)=>{
      if(!i||count!==t.chunks[i-1].count)counts.push(i+1,count,1);
    });
    samples.push(box('stsc',words([0,counts.length/3]),words(counts)),
      box('stsz',words([0,0,t.sizes.length]),words(t.sizes)));
    return {length:lead+span,build(base,long){
      const offsets=new Uint8Array((long?8:4)*t.chunks.length),v=view(offsets);
      t.chunks.forEach(({relative},i)=>{
        const pos=base+relative;
        if(long)v.setBigUint64(i*8,BigInt(pos));
        else{check(pos<=limit);v.setUint32(i*4,pos);}
      });
      const stbl=box('stbl',...samples,box(long?'co64':'stco',words([0,t.chunks.length]),offsets));
      const minf=replace('minf',t.minf,new Map([['stbl',stbl]]));
      const mdia=replace('mdia',t.mdia,new Map([['mdhd',mdhd],['minf',minf]]));
      return box('trak',tkhd,edits,mdia);
    }};
  }
  function assemble(file,ftyp,movie,media){
    const tracks=[...movie.tracks.values()];
    const origin=Math.min(...tracks.map(t=>t.start/t.timescale));
    const chunks=tracks.flatMap(t=>t.chunks).sort((a,b)=>a.address-b.address);
    const payload=[];
    let bytes=0,index=0;
    for(const {start,end} of media){
      let cursor=start;
      while(index<chunks.length&&chunks[index].address<end){
        const c=chunks[index++];
        check(c.address>=cursor&&c.end<=end);
        c.relative=bytes+c.address-start;cursor=c.end;
      }
      payload.push(file.slice(start,end));bytes+=end-start;
    }
    check(bytes&&index===chunks.length);
    const writers=tracks.map(t=>trackWriter(t,movie.timescale,origin));
    const mvhd=durationBox(movie.mvhd,Math.max(...writers.map(w=>w.length)));
    const mdat=box('mdat',new Uint8Array(bytes+8>limit?8:0));
    if(mdat.length===16){
      view(mdat).setUint32(0,1);view(mdat).setBigUint64(8,BigInt(bytes+16));
    }else view(mdat).setUint32(0,bytes+8);
    // Size the movie first so the data offsets include its entire front index.
    const build=(base,long)=>box('moov',mvhd,...writers.map(w=>w.build(base,long)));
    const fixed=ftyp.length+mdat.length;
    let long=bytes>limit,size=build(0,long).length;
    if(!long&&fixed+size+bytes>limit){long=true;size=build(0,true).length;}
    return new Blob([ftyp,build(fixed+size,long),mdat,...payload],{type:'video/mp4'});
  }
  return async function seekable(file){
    if(file.type!=='video/mp4')return file;
    let ftyp,movie,cache=new Uint8Array(),base=0;
    const media=[];
    // A small window normally covers a whole fragment header, even when a
    // MediaRecorder dataavailable boundary cuts through the middle of a box.
    async function bytes(p,n){
      if(p<base||p+n>base+cache.length){
        cache=new Uint8Array(await file.slice(p,p+Math.max(n,8192)).arrayBuffer());base=p;
      }
      return cache.subarray(p-base,p-base+n);
    }
    for(let p=0;p<file.size;){
      const {type,size,skip}=header(await bytes(p,Math.min(16,file.size-p)),file.size-p);
      if(type==='mdat')media.push({start:p+skip,end:p+size});
      if(type==='moov'||type==='moof'||type==='ftyp'){
        check(size<=16*1024*1024);
        const raw=await bytes(p,size),body=raw.subarray(skip);
        if(type==='ftyp'){check(!ftyp);ftyp=raw;}
        if(type==='moov'){
          check(!movie);
          if(!boxes(body).some(b=>b.type==='mvex'))return file; // Already flat.
          movie=readMovie(body);
        }
        if(type==='moof'){check(movie);fragment(movie,body,p,file.size);}
      }
      p+=size;
    }
    check(ftyp&&movie&&media.length);
    return assemble(file,ftyp,movie,media);
  };
})();
