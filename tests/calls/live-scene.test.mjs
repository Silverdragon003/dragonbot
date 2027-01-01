import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const code=readFileSync(new URL('../../apps/call/client/live-scene.js',import.meta.url),'utf8');
const vertical=(x,y)=>x<20?45:185;
const horizontal=(x,y)=>y<12?185:45;
const checker=(x,y)=>(x<20)===(y<12)?185:45;

function page(){
  let ms=0,pattern,reads=0,clears=0,lastPixels;
  const track={readyState:'live',enabled:true,muted:false};
  const preview={srcObject:{getVideoTracks:()=>[track]},videoWidth:1920,videoHeight:1080,readyState:2};
  const ctx={
    drawImage(){reads++;},
    getImageData(x,y,w,h){
      const data=lastPixels=new Uint8ClampedArray(w*h*4);
      for(let row=0;row<h;row++)for(let col=0;col<w;col++){
        const c=pattern(col,row);
        data.set(Array.isArray(c)?[...c,255]:[c,c,c,255],4*(row*w+col));
      }
      return {data};
    },
    clearRect(){clears++;}
  };
  const window={},canvas={getContext:()=>ctx};
  runInNewContext(code,{window,document:{createElement:()=>canvas}});
  const scene=window.AstraScene({now:()=>ms});
  function tick(image,step=1000,source=track){
    pattern=image;ms+=step;return scene.sample(preview,source);
  }
  return {scene,ctx,canvas,track,preview,tick,
    hold:(image,n=3)=>Array.from({length:n},()=>tick(image)).filter(Boolean).length,
    get reads(){return reads;},get clears(){return clears;},get pixels(){return lastPixels;}};
}

test('sampling is local, small and throttled, with one hint only after a new scene has settled',()=>{
  assert.doesNotMatch(code,/getUserMedia|getDisplayMedia|toDataURL|toBlob|fetch\(|WebSocket|sendBeacon|localStorage|indexedDB/);
  const p=page();
  for(let i=0;i<70;i++)assert.equal(p.tick(vertical,150),false);
  assert.equal(p.reads,10);assert.equal(p.clears,p.reads);
  assert.ok(p.canvas.width*p.canvas.height<=1024);
  assert.ok(!p.pixels.some(Boolean));
  assert.equal(p.tick(horizontal),false);
  assert.equal(p.tick(horizontal),false);
  assert.equal(p.scene.isStable,false);
  assert.equal(p.tick(horizontal),true);
  assert.equal(p.scene.isStable,true);
  assert.equal(p.hold(horizontal,50),0);
  p.tick(checker);assert.equal(p.scene.isStable,false);
  p.tick(()=>0);assert.equal(p.scene.isStable,false);
});

test('brightness drift, camera jitter, a cursor, blank frames and flashes stay quiet',()=>{
  const p=page();p.hold(vertical);
  for(let i=0;i<12;i++){
    const image=(x,y)=>x===i&&y===4?255:vertical(x+(i%3-1),y)+i*3;
    assert.equal(p.tick(image),false);
  }
  for(const image of [()=>0,()=>255,()=>124,horizontal,vertical]){
    assert.equal(p.tick(image),false);
  }
  assert.equal(p.hold(vertical,6),0);
  assert.equal(p.hold(horizontal,5),1);
  assert.equal(p.hold(vertical,6),0,'returning to a recent scene is not a fresh topic');
});

test('continuous scrolling and rapid cuts produce just one hint once a new scene settles',()=>{
  const p=page();p.hold(vertical);
  for(let i=0;i<20;i++)assert.equal(p.tick((x,y)=>(y+i*3)%12<6?45:185),false);
  for(let i=0;i<18;i++)assert.equal(p.tick([vertical,horizontal,checker][i%3]),false);
  assert.equal(p.hold(horizontal,12),0);
  assert.equal(p.tick(horizontal),true);
  assert.equal(p.hold(horizontal,20),0);
});

test('4–10 second shots keep deferring new hints, including cuts with blank transitions',()=>{
  const p=page();p.hold(vertical);
  const shots=[horizontal,checker,(x,y)=>230-horizontal(x,y),
    (x,y)=>230-checker(x,y),x=>230-vertical(x),vertical];
  assert.equal(p.hold(horizontal,4),1,'first settled change is still eligible');
  for(let i=1;i<=18;i++){
    const duration=[4,7,10][i%3],gap=i%2;
    if(gap)assert.equal(p.tick(()=>0),false);
    assert.equal(p.hold(shots[i%shots.length],duration-gap),0,'shot '+i);
  }
  assert.equal(p.hold(checker,12),0);
  assert.equal(p.tick(checker),true,'a paused or finished video can become interesting again');
  assert.equal(p.hold(checker,60),0);
});

test('isolated transitions can differ in color even if brightness stays the same',()=>{
  const p=page();
  const red=[225,20,25],blue=[25,20,225];
  assert.equal(p.hold(x=>x<20?red:blue,5),0);
  assert.equal(p.hold(x=>x<20?blue:red,5),1);
});

test('only the active preview track is sampled, with a fresh baseline after switching or resuming',()=>{
  const p=page();p.hold(vertical);
  const other={...p.track};
  assert.equal(p.tick(horizontal,1000,other),false);
  p.preview.srcObject={getVideoTracks:()=>[other,p.track]};
  assert.equal(p.tick(horizontal),false);
  p.preview.srcObject={getVideoTracks:()=>[p.track]};
  p.track.muted=true;assert.equal(p.tick(horizontal),false);
  p.track.muted=false;p.track.enabled=false;assert.equal(p.tick(horizontal),false);
  p.track.enabled=true;p.track.readyState='ended';assert.equal(p.tick(horizontal),false);
  p.track.readyState='live';p.preview.paused=true;assert.equal(p.tick(horizontal),false);
  p.preview.paused=false;p.preview.readyState=1;assert.equal(p.tick(horizontal),false);
  assert.equal(p.reads,3);
  p.preview.readyState=2;assert.equal(p.hold(horizontal,5),0);
  p.scene.reset();assert.equal(p.hold(checker,5),0);
  assert.equal(p.tick(vertical,15000),false);assert.equal(p.hold(vertical),0);
  p.preview.srcObject={getVideoTracks:()=>[other]};
  for(let i=0;i<6;i++)assert.equal(p.tick(horizontal,1000,other),false);
});

test('blocked canvas reads do not throw, retry continuously, or trigger a stale hint on recovery',()=>{
  const p=page();p.hold(vertical);
  const read=p.ctx.getImageData;
  p.ctx.getImageData=()=>{throw Error('preview unavailable');};
  for(let i=0;i<20;i++)assert.equal(p.tick(horizontal,150),false);
  assert.equal(p.reads,5);assert.equal(p.clears,p.reads);
  p.ctx.getImageData=read;
  assert.equal(p.hold(horizontal,5),0);
  assert.equal(p.hold(checker,5),1);
});
