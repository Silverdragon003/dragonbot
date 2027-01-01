import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {setImmediate as flush} from 'node:timers/promises';
import {createCalls} from '../../apps/call/live.mjs';
const file=name=>readFileSync(new URL('../../apps/call/client/'+name,import.meta.url),'utf8');
const worklet=file('live-pcm.js');

test('manual and automatic recording share a 48 kHz call mix regardless of the device rate',async()=>{
  const client=file('live-client.js');
  const dial=client.slice(client.indexOf('async function dial('),client.indexOf('function desktopError('));
  for(const rate of [44100,48000,96000,192000]){
    for(const automatic of [true,false]){
      let prepared;
      class AudioContext{
        constructor(options){this.sampleRate=options?.sampleRate??rate;}
        async resume(){}
      }
      const view={
        window:{AudioContext,RTCPeerConnection:class{}},
        // Cancel at the microphone prompt, after the shared graph is created.
        navigator:{mediaDevices:{async getUserMedia(){view.serial++;return {getTracks:()=>[]};}}},
        mode:()=>'ready',document:{visibilityState:'visible'},expiry:Infinity,serial:0,
        localAsr:false,cameraDefault:false,offeredRecording:'video',$:()=>({checked:automatic}),
        setMode(){},setTimeout(){},recorder:{prepare:context=>prepared=context}
      };
      await runInNewContext(dial+'\ndial()',view);
      assert.equal(view.ctx.sampleRate,48000);
      assert.equal(prepared,automatic?view.ctx:undefined);
    }
  }
});

function processor(video=false,sampleRate=48000){
  let PCM;const chunks=[];
  class Base{
    constructor(){this.port={postMessage:part=>chunks.push(part)};}
  }
  runInNewContext(worklet,{sampleRate,AudioWorkletProcessor:Base,registerProcessor(name,type){assert.equal(name,'astra-pcm');PCM=type;}});
  return {work:new PCM({processorOptions:{video}}),chunks};
}
test('phone invitations block display capture and recording uses only static local assets',async t=>{
  const calls=createCalls({key:'unused',available:()=>false,
    expose:async({port})=>({origin:'http://127.0.0.1:'+port,stop(){}})});
  t.after(()=>calls.stop());
  const {origin,hash}=new URL(await calls.invite());
  const res=await fetch(origin);
  assert.match(res.headers.get('permissions-policy'),/display-capture=\(\)/);
  const html=await res.text();
  assert.match(html,/id="record"[^>]*hidden/);
  assert.match(html,/id="recordModal" hidden/);
  assert.match(html,/id="filmStart"/);assert.match(html,/id="soundStart"/);
  assert.ok(html.indexOf('/mp4.js')>=0&&html.indexOf('/mp4.js')<html.indexOf('/record.js'));
  assert.ok(html.indexOf('/record.js')<html.indexOf('/phone.js'));
  for(const [asset,filename] of [['/film.js','live-film.js'],['/mp4.js','live-mp4.js'],['/record.js','live-record.js'],['/pcm.js','live-pcm.js']]){
    const resp=await fetch(origin+asset);
    assert.equal(resp.status,200);assert.match(resp.headers.get('content-type'),/javascript/);
    const code=await resp.text();assert.equal(code,file(filename));assert(!code.includes(hash.slice(1)));
    assert.doesNotMatch(code,/getUserMedia|getDisplayMedia|navigator\.sendBeacon|fetch\(|XMLHttpRequest|localStorage|indexedDB|\/api\//);
  }
  for(const path of ['/api/record','/recording.wav','/video.mp4','/live-record.test.mjs','/merge.cjs','/tools/repair.html']){
    assert.equal((await fetch(origin+path)).status,404);
    assert.equal((await fetch(origin+path,{method:'POST',headers:{Origin:origin},body:'{}'})).status,403);
  }
  assert.equal(calls.phase,'ready');
});

test('recording tap is silent, clamps overdrive, flushes the final partial block only once',()=>{
  const {work,chunks}=processor();
  const input=Float32Array.from([0,.5,1.5,-1.8,-.35]);
  const sink=new Float32Array(input.length);
  assert.equal(work.process([[input]],[[sink]]),true);
  assert.ok(!sink.some(Boolean));assert.equal(chunks.length,0);
  work.port.onmessage();work.port.onmessage();
  assert.equal(chunks.length,2);assert.equal(chunks[1],null);
  assert.deepEqual([...chunks[0]],[0,16384,32767,-32767,-11468]);
  assert.equal(work.process([[input]],[[sink]]),false);
});

test('a missing or muted source preserves time and never duplicates voice buffers',()=>{
  const {work,chunks}=processor();
  for(let i=0;i<67;i++){
    const input=i===35?[]:[[new Float32Array(128).fill((i+1)/100)]];
    work.process(input,[[new Float32Array(128)]]);
  }
  work.port.onmessage();
  const a=chunks.filter(Boolean).flatMap(x=>[...x]);
  assert.equal(a.length,67*128);
  for(let i=0;i<67;i++)assert.equal(a[i*128],i===35?0:Math.round(Math.fround((i+1)/100)*32767));
});

test('film clock uses the audio sample rate and preserves samples across render quanta',()=>{
  for(const rate of [24000,44100,48000,96000]){
    const {work,chunks}=processor(true,rate);
    const frames=rate+73;
    for(let i=0;i<frames;i+=128){
      const wave=new Float32Array(Math.min(128,frames-i)).fill((i/128%8)/8);
      work.process([[wave]],[[new Float32Array(wave.length)]]);
    }
    assert.equal(chunks.length,30);
    work.port.onmessage();
    assert.equal(chunks.at(-2).length,73);
    assert.equal(chunks.at(-1),null);
    let i=0;
    for(const block of chunks.slice(0,-1)){
      for(const sample of block)assert.equal(sample,Math.round((Math.floor(i++/128)%8)/8*32767));
    }
    assert.equal(i,frames);
  }
});

// Drive the same buttons and download URLs as a browser, without opening a
// device. The clock, MediaRecorder events and PCM input are independent.
function recorderPage(source={},device='desktop'){
  const noop=()=>{},ui={},files=[],timers=new Set();
  let now=0,video,port,tail=0,frame,wide,draws=0;
  const schedule=(fn,ms,repeat=false)=>{
    const timer={fn,at:now+ms,repeat:repeat?ms:0};
    timers.add(timer);return timer;
  };
  const element=()=>({children:[],dataset:{},classList:{toggle:noop},focus:noop,
    setAttribute:noop,removeAttribute:noop,querySelectorAll:()=>[],
    append(...children){this.children.push(...children);},replaceChildren(){this.children=[];}});
  const el=id=>ui[id]??=element();
  el('recordModal').hidden=true;
  const document={visibilityState:'visible',body:{dataset:{mode:'active',device}},
    createElement:element,getElementById:el,querySelector:el};
  const node=()=>({connect:noop,disconnect:noop,gain:{}});
  const stream={getAudioTracks:()=>[{readyState:'live',stop:noop}],getTracks:()=>[]};
  const ctx={state:'running',sampleRate:48000,audioWorklet:{addModule:async()=>{}},
    createGain:node,createMediaStreamSource:node,createAnalyser:()=>({...node(),getFloatTimeDomainData:noop}),
    createDynamicsCompressor:()=>({...node(),threshold:{},knee:{},ratio:{},attack:{},release:{}}),
    createMediaStreamDestination:()=>({...node(),stream})};
  class AudioWorkletNode{
    constructor(){
      Object.assign(this,node());
      this.port=port={close:noop,postMessage(){
        if(tail)this.onmessage({data:new Int16Array(tail)});
        this.onmessage({data:null});
      }};
    }
  }
  class MediaRecorder{
    constructor(stream,options){video=this;this.options=options;}
    start(){this.state='recording';}
    stop(){this.state='inactive';queueMicrotask(()=>this.onstop?.());}
  }
  const window={AudioWorkletNode,MediaRecorder,HTMLCanvasElement:{prototype:{captureStream:noop}},
    AstraCallFilm:({state,desktop})=>{
      wide=desktop;
      const draw=()=>{draws++;frame=state();};
      return {track:{},start:draw,redraw:draw,close:noop};
    }};
  runInNewContext(file('live-record.js'),{window,document,AudioWorkletNode,MediaRecorder,MediaStream:class{},
    performance:{now:()=>now},Blob,File,navigator:{},queueMicrotask,
    URL:{createObjectURL:blob=>'blob:test/'+files.push(blob)},
    setInterval:(fn,ms)=>schedule(fn,ms,true),clearInterval:id=>timers.delete(id),
    setTimeout:schedule,clearTimeout:id=>timers.delete(id)});
  const recorder=window.AstraRecorder(()=>({ctx,localStream:stream,hybrid:true,sharing:true,...source}));
  return {ui,files,ctx,recorder,window,get video(){return video;},get frame(){return frame;},
    get wide(){return wide;},
    get draws(){return draws;},
    hide(){document.visibilityState='hidden';recorder.hidden();},
    show(){document.visibilityState='visible';recorder.visible();},
    async start(mode){
      ui.record.onclick();
      assert.ok(!ui.filmStart.disabled&&!ui.soundStart.disabled,'previous takes must not disable recording');
      el(mode+'Start').onclick();await flush();
      assert.equal(ui.record.title,'停止录制');
    },
    tick(ms){
      now+=ms;
      for(const timer of timers){
        if(timer.at>now)continue;
        if(timer.repeat)timer.at=now+timer.repeat;else timers.delete(timer);
        timer.fn();
      }
    },
    silence(seconds){
      const block=new Int16Array(4096);
      let samples=seconds*ctx.sampleRate+tail;
      while(samples>=block.length){port.onmessage({data:block});samples-=block.length;}
      tail=samples; // Delivered only when the worklet receives its end message.
    }};
}

test('the recording follows the live caption while earlier lines are on screen and respects the caption switch',async()=>{
  let words='你　刚才那句话呢？';
  const source={captions:true,liveCaption:()=>words};
  const page=recorderPage(source);
  page.ui.captions={hidden:false};
  page.ui.captionText={textContent:'正在回看的旧字幕'};
  await page.start('film');
  assert.equal(page.frame.caption,words);
  words='Astra　往上翻就能看见。';
  page.recorder.sourceChanged();assert.equal(page.frame.caption,words);
  source.captions=false;page.recorder.sourceChanged();assert.equal(page.frame.caption,'');
  source.captions=true;page.ui.captions.hidden=true;page.recorder.sourceChanged();assert.equal(page.frame.caption,'');
  await page.recorder.end();
});

test('a fast native pickup still uses the preloading audio worklet for automatic recording',async()=>{
  const page=recorderPage({hybrid:false});
  let ready;
  page.ctx.audioWorklet.addModule=()=>new Promise(resolve=>ready=resolve);
  page.ctx.createScriptProcessor=()=>assert.fail('worklet should be ready within the startup grace period');
  page.recorder.prepare(page.ctx);
  page.recorder.startOnAnswer('audio');
  page.tick(8);ready();await flush();
  assert.equal(page.ui.record.title,'停止录制');
  page.silence(1);page.tick(1000);
  await page.recorder.end();
  assert.equal(page.files.find(f=>f.type==='audio/wav').size,44+48000*2);
});

test('a full hour of video stays active past 160 MiB and old takes do not block another recording',async()=>{
  const page=recorderPage();
  await page.start('film');
  // Immutable Blob references reuse the same ~1 second of encoded-size data.
  // One small silent PCM fixture is enough to check the separate WAV here.
  const chunk=new Blob([new Uint8Array(304000)],{type:'video/mp4'});
  page.silence(1);
  for(let i=0;i<3600;i++){
    page.video.ondataavailable({data:chunk});page.tick(1000);
    assert.equal(page.video.state,'recording');
  }
  assert.match(page.ui.recordLabel.textContent,/^(60:00|0?1:00:00)$/);
  assert.equal(page.files.length,0);
  page.ui.record.onclick();await flush();
  assert.equal(page.files.find(f=>f.type==='video/mp4').size,3600*chunk.size);
  assert.equal(page.files.find(f=>f.type==='audio/wav').size,44+48000*2);
  page.ui.recordClose.onclick();
  await page.start('sound');
  page.silence(1);page.tick(1000);
  assert.equal(page.ui.record.title,'停止录制');
  await page.recorder.end();
  assert.equal(page.files.filter(f=>f.type==='audio/wav').length,2);
});

test('the WAV sample count includes every silent block and the last partial worklet buffer',async()=>{
  const page=recorderPage();
  await page.start('sound');
  page.silence(45);page.tick(45000); // 527 blocks of 4096 and a 1408-sample tail.
  await page.recorder.end();
  const wav=page.files.find(f=>f.type==='audio/wav');
  const header=Buffer.from(await wav.slice(0,44).arrayBuffer());
  assert.equal(header.toString('ascii',0,4),'RIFF');
  assert.equal(header.readUInt32LE(4),wav.size-8);
  assert.equal(header.readUInt32LE(24),48000);
  assert.equal(header.readUInt32LE(40),45*48000*2);
  assert.equal(wav.size,44+45*48000*2);
});

test('an encoder error keeps the partial video and the independent WAV keeps recording',async()=>{
  const page=recorderPage();
  await page.start('film');
  const part=new Blob([new Uint8Array(1024)],{type:'video/mp4'});
  page.video.ondataavailable({data:part});
  page.video.state='inactive';page.video.onerror();
  // A final dataavailable event may arrive between error and stop.
  const tail=new Blob([new Uint8Array(23)],{type:'video/mp4'});
  page.video.ondataavailable({data:tail});page.video.onstop();
  page.silence(2);page.tick(2000);
  assert.equal(page.ui.record.title,'停止录制');
  await page.recorder.end();
  assert.equal(page.files.find(f=>f.type==='video/mp4')?.size,part.size+tail.size);
  assert.equal(page.files.find(f=>f.type==='audio/wav')?.size,44+2*48000*2);
  const notes=page.ui.recordList.children[0].children.filter(n=>n.className==='takeNote');
  assert.match(notes.map(n=>n.textContent).join(''),/视频.*(不完整|中断)/);
});

test('an indexed MP4 replaces the raw take only after the last chunk and keeps its WAV',async()=>{
  const page=recorderPage();
  let received;
  page.window.AstraSeekableMp4=async video=>{
    received=await video.text();
    return new Blob(['indexed'],{type:video.type});
  };
  await page.start('film');
  assert.equal(page.video.options.videoKeyFrameIntervalDuration,1000);
  const send=data=>page.video.ondataavailable({data:new Blob([data],{type:'video/mp4;codecs=avc1,mp4a'})});
  send('init');
  page.video.stop=()=>queueMicrotask(()=>{send('tail');page.video.onstop();});
  page.silence(1);
  await page.recorder.end();
  assert.equal(received,'inittail');
  assert.equal(await page.files.find(f=>f.type==='video/mp4').text(),'indexed');
  assert.equal(page.files.find(f=>f.type==='audio/wav').size,44+2*48000);
});

test('an indexing error preserves the raw MP4 with a notice, and WebM bypasses the MP4 step',async()=>{
  for(const type of ['video/mp4','video/webm']){
    const page=recorderPage();let attempts=0;
    page.window.AstraSeekableMp4=async()=>{attempts++;throw Error('unsupported');};
    await page.start('film');
    page.video.ondataavailable({data:new Blob(['original'],{type})});
    page.silence(1);
    await page.recorder.end();
    assert.equal(attempts,type==='video/mp4'?1:0);
    assert.equal(await page.files.find(f=>f.type===type).text(),'original');
    assert.ok(page.files.some(f=>f.type==='audio/wav'));
    const notes=page.ui.recordList.children[0].children.filter(n=>n.className==='takeNote');
    assert.equal(notes.some(n=>n.textContent.includes('进度条')),type==='video/mp4');
  }
});

for(const device of ['desktop','phone']){
  test(device+' keeps a running take in the background but never starts another there',async()=>{
    const page=recorderPage({},device);
    await page.start('sound');
    page.silence(1);page.hide();page.tick(10000);await flush();
    assert.equal(page.files.length,0);
    assert.equal(page.ui.record.title,'停止录制');
    await page.recorder.end();
    assert.equal(page.files.length,1);
    assert.equal(page.files[0].size,44+48000*2);
    page.recorder.startOnAnswer('video');page.ui.filmStart.onclick();await flush();
    assert.equal(page.video,undefined);
    assert.equal(page.files.length,1);
    const pending=recorderPage({},device);
    pending.recorder.startOnAnswer('video');pending.hide();pending.show();await flush();
    assert.equal(pending.video,undefined,'hiding also cancels pending starts');
  });

  test(device+' keeps the chosen picture and closes stale frames on change, return and hangup',async()=>{
    let stops=0,closed=0;
    const source={sharing:true,track:{clone:()=>({stop(){stops++;}})}};
    const page=recorderPage(source,device);
    const queue=[];
    page.window.MediaStreamTrackProcessor=class {
      constructor(){
        this.readable={getReader:()=>({
          read:()=>new Promise(resolve=>queue.push(resolve)),cancel:async()=>{}
        })};
      }
    };
    await page.start('film');page.hide();
    assert.equal(page.wide,device==='desktop');
    assert.equal(page.video.state,'recording');
    assert.equal(page.frame.sharing,true);
    const value={close(){closed++;}};
    queue.shift()({value});await flush();
    assert.equal(page.frame.frame,value);
    source.sharing=false;
    page.recorder.sourceChanged();
    assert.equal(page.frame.sharing,false);assert.equal(page.frame.frame,null);
    assert.equal(stops,1);assert.equal(closed,1);
    queue.shift()({value});await flush();
    assert.equal(closed,2);assert.equal(page.frame.frame,null);
    source.sharing=true;page.recorder.sourceChanged();
    queue.shift()({value});await flush();
    page.show();
    assert.equal(page.frame.frame,null);assert.equal(page.frame.sharing,true);
    assert.equal(stops,2);assert.equal(closed,3);
    queue.shift()({done:true});page.hide();
    queue.shift()({value});await flush();
    await page.recorder.end();
    assert.equal(stops,3);assert.equal(closed,4);
    assert.equal(page.video.state,'inactive');
  });

  test(device+' automatic video continues in the background without a track processor and finalizes on hangup',async()=>{
    const page=recorderPage({},device);
    page.recorder.startOnAnswer('video');await flush();
    assert.equal(page.wide,device==='desktop');
    assert.equal(page.frame.sharing,true);
    page.video.ondataavailable({data:new Blob(['fixture'],{type:'video/mp4'})});
    page.ui.preview.dataset.facing=device==='desktop'?'screen':'user';
    page.hide();page.tick(10000);
    assert.equal(page.frame.sharing,true);
    assert.equal(page.video.state,'recording');assert.equal(page.files.length,0);
    page.silence(1);
    await page.recorder.end();
    assert.equal(page.video.state,'inactive');assert.equal(page.files.length,2);
  });
}

test('audio drives background animation without a camera, but never repaints after stop',async()=>{
  const page=recorderPage({sharing:false});
  await page.start('film');
  const first=page.draws;
  page.silence(1);assert.equal(page.draws,first);
  page.hide();
  const hidden=page.draws;
  page.silence(1);
  assert.ok(page.draws>hidden);
  const last=page.draws;
  await page.recorder.end();
  assert.equal(page.draws,last);
});

test('temporary mobile audio suspension preserves the original take during return to the foreground',async()=>{
  for(const state of ['interrupted','suspended']){
    const page=recorderPage({},'phone');
    await page.start('sound');page.silence(1);
    page.hide();page.ctx.state=state;page.tick(10000);await flush();
    assert.equal(page.ui.record.title,'停止录制');
    page.show();page.tick(1000);page.ctx.state='running';page.tick(5000);await flush();
    assert.equal(page.files.length,0);
    page.silence(1);await page.recorder.end();
    assert.equal(page.files[0].size,44+2*48000*2);
  }
});

test('closed audio or a failed return still preserves the part that was captured',async()=>{
  for(const state of ['closed','interrupted']){
    const page=recorderPage({},'phone');
    await page.start('sound');page.silence(1);page.hide();
    page.ctx.state=state;page.tick(10000);await flush();
    if(state==='interrupted'){
      assert.equal(page.files.length,0);
      page.show();page.tick(2100);await flush();
    }
    assert.equal(page.files.length,1);assert.equal(page.files[0].size,44+48000*2);
  }
});

test('film chooses the visible call state, respects CC, mirror and camera off, stops only its own track',()=>{
  let frame,closeCount=0,draws=[],text=[],mirrors=0;
  const noop=()=>{};
  const ctx=new Proxy({createLinearGradient:()=>({addColorStop:noop}),createRadialGradient:()=>({addColorStop:noop}),
    drawImage:im=>draws.push(im),fillText:s=>text.push(s),scale:(a,b)=>{if(a===-1&&b===1)mirrors++;},
    measureText:t=>({width:t.length*31})},{get:(x,p)=>x[p]??noop});
  const track={readyState:'live',stop(){closeCount++;}};
  const canvas=()=>({getContext:()=>ctx,captureStream:()=>({getVideoTracks:()=>[track]})});
  let now=0;
  const global={window:{},document:{createElement:canvas},performance:{now:()=>now},setInterval:fn=>(frame=fn,1),clearInterval:()=>{}};
  runInNewContext(file('live-film.js'),global);
  const avatar={naturalWidth:1180,naturalHeight:490,complete:true},preview={videoWidth:720,videoHeight:1280,readyState:2,dataset:{facing:'user'}};
  const live={sharing:false,level:.1,elapsed:10,clock:'00:10',caption:'',muted:false};
  const film=global.window.AstraCallFilm({avatar,preview,state:()=>live});
  film.start(()=>assert.fail('render failure'));
  assert.ok(draws.includes(avatar));assert.ok(!draws.includes(preview));
  live.sharing=true;live.caption='你　什么颜色？\nAstra　是蓝色的。';frame();
  assert.ok(draws.includes(preview));assert.ok(text.includes('是蓝色的。'));assert.equal(mirrors,1);
  preview.dataset.facing='environment';live.caption='';text=[];frame();
  assert.ok(!text.includes('是蓝色的。'));assert.equal(mirrors,1);
  // Phone calls cannot record a display, even with a stale facing value.
  preview.dataset.facing='screen';draws=[];frame();
  assert.ok(draws.includes(avatar));assert.ok(!draws.includes(preview));
  live.sharing=false;live.muted=true;draws=[];frame();
  assert.ok(!draws.includes(preview));assert.ok(text.includes('麦克风已静音'));
  global.document.visibilityState='hidden';
  draws=[];frame();
  const n=draws.length;assert.ok(n);
  film.redraw(true);frame();assert.equal(draws.length,n,'audio, picture and timer pulses coalesce');
  now+=50;film.redraw(true);assert.equal(draws.length,2*n);
  film.redraw();assert.equal(draws.length,3*n,'source changes bypass the pace limit');
  film.close();assert.equal(closeCount,1);
});

function callFilm(t,desktop=true){
  const canvases=[],draws=[],text=[],noop=()=>{};
  let mirrors=0;
  const ctx=new Proxy({
    createLinearGradient:()=>({addColorStop:noop}),createRadialGradient:()=>({addColorStop:noop}),
    drawImage:(img,...args)=>{if(img.closed)throw Error('expired frame');draws.push([img,...args]);},
    fillText:(value,x,y)=>text.push({value,x,y}),measureText:value=>({width:value.length*32}),
    scale:(x,y)=>{if(x===-1&&y===1)mirrors++;}
  },{get:(obj,key)=>obj[key]??noop});
  const document={createElement(){
    const canvas={getContext:()=>ctx,captureStream:()=>({getVideoTracks:()=>[{stop:noop}]})};
    canvases.push(canvas);return canvas;
  }};
  const window={};
  runInNewContext(file('live-film.js'),{window,document,clearInterval:noop});
  const avatar={complete:true,naturalWidth:1180,naturalHeight:490};
  const preview={readyState:2,videoWidth:1920,videoHeight:1080,dataset:{facing:'screen'}};
  const live={sharing:true,elapsed:10,clock:'00:10',muted:false,level:.1,caption:''};
  const film=window.AstraCallFilm({avatar,preview,desktop,state:()=>live});
  t.after(()=>film.close());
  return {preview,live,canvas:canvases[0],draw(){
    draws.length=text.length=mirrors=0;film.redraw();
    assert.deepEqual(draws[0],[canvases[1],0,0],'erase the previous source before drawing a new frame');
    return {sources:draws.slice(1).filter(([img])=>img!==avatar),text,mirrors,
      portrait:draws.some(([img,,,width])=>img===avatar&&width>720)};
  }};
}

test('an animated portrait can accompany a desktop screen and never covers its edges',t=>{
  const dragon={width:370,height:420};
  const normal=callFilm(t,false);
  normal.live.dragon=dragon;
  normal.live.frame={displayWidth:1920,displayHeight:1080};
  const regular=normal.draw();
  assert.ok(regular.sources.some(([src])=>src===dragon));
  assert.ok(!regular.sources.some(([src])=>src===normal.live.frame||src===normal.preview));
  const {preview,live,draw}=callFilm(t);
  live.dragon=dragon;
  const {sources}=draw();
  const [,x,y,w,h]=sources.find(([src])=>src===preview);
  assert.equal(w/h,16/9);assert.ok(x>=0&&y>=0&&y+h<=972);
  assert.ok(sources.some(([src])=>src===dragon));
  const panel=sources.find(([src])=>src!==preview&&src!==dragon);
  assert.ok(panel&&panel[1]>=x+w);
  live.sharing=false;
  assert.ok(!draw().sources.some(([src])=>src===preview));
  live.dragon=null;
  assert.equal(draw().portrait,true);
});

test('only a desktop call draws the full selected screen, with captions outside it and no mirroring',t=>{
  for(const value of [false,'true']){
    const normal=callFilm(t,value);
    normal.live.frame={displayWidth:1920,displayHeight:1080};
    assert.deepEqual([normal.canvas.width,normal.canvas.height],[720,1280]);
    assert.deepEqual(normal.draw().sources,[]);
  }
  const {preview,canvas,live,draw}=callFilm(t);
  assert.deepEqual([canvas.width,canvas.height],[1920,1080]);
  live.caption='你　看这里\nAstra　最后一行';
  const screen=draw();
  assert.deepEqual(screen.sources,[[preview,96,0,1728,972]]);
  assert.equal(screen.mirrors,0);
  for(const value of ['看这里','最后一行']){
    const row=screen.text.find(line=>line.value===value);
    assert.ok(row&&row.y>972&&row.y<1080);
  }
  live.caption='你　看这里\nAstra　'+'长'.repeat(44)+'尾';
  assert.ok(draw().text.some(row=>row.value==='…'+'长'.repeat(42)+'尾'));
  live.caption='';
  preview.readyState=0; // A backgrounded preview can pause while an authorized frame is available.
  live.frame={displayWidth:1000,displayHeight:1000};
  const square=draw();
  assert.deepEqual(square.sources,[[live.frame,474,0,972,972]]);
  assert.equal(square.mirrors,0);
  assert.ok(!square.text.some(line=>line.value==='最后一行'));
  live.frame={width:2560,height:960};
  assert.deepEqual(draw().sources,[[live.frame,0,126,1920,720]]);
});

test('desktop recording switches between one active source and Astra, never reusing a revoked or unavailable frame',t=>{
  const {preview,live,draw}=callFilm(t);
  live.frame={width:1280,height:720};
  assert.equal(draw().sources[0][0],live.frame);
  function expectPortrait(){
    const view=draw();
    assert.deepEqual(view.sources,[]);
    assert.ok(view.portrait);
  }
  live.sharing=false;expectPortrait();
  live.sharing=true;live.frame.closed=true;expectPortrait();
  live.frame=null;preview.readyState=1;expectPortrait();
  preview.readyState=2;preview.dataset.facing='user';
  const face=draw();
  assert.equal(face.mirrors,1);
  assert.ok(face.portrait);
  assert.deepEqual(face.sources,[[preview,1504,40,376,212]]);
  preview.dataset.facing='environment';assert.equal(draw().mirrors,0);
  delete preview.dataset.facing;expectPortrait();
  preview.dataset.facing='screen';assert.equal(draw().mirrors,0);
  live.sharing=false;expectPortrait();
});

test('the camera stays in the top right without shrinking the character in either orientation',t=>{
  for(const desktop of [false,true]){
    const {live,preview,canvas,draw}=callFilm(t,desktop);
    preview.dataset.facing='user';
    live.caption='你　看得见我吗？\nAstra　当然。';
    for(const shot of ['portrait','full']){
      live.dragon={width:530,height:610,dataset:{shot}};
      live.sharing=false;
      const main=draw().sources.find(([img])=>img===live.dragon);
      assert.ok(main);
      live.sharing=true;
      for(const [w,h] of [[1920,1080],[720,1280],[1024,1024]]){
        preview.videoWidth=w;preview.videoHeight=h;
        const {sources,mirrors,text}=draw();
        assert.equal(mirrors,1);
        assert.deepEqual(sources.find(([img])=>img===live.dragon),main);
        const [image,left,top,width,height]=sources.at(-1);
        assert.equal(image,preview);
        assert.ok(left>=canvas.width*.68&&left+width<canvas.width&&top>0);
        assert.ok(top+height<canvas.height*.35);
        assert.ok(Math.abs(width/height-w/h)<.01);
        assert.ok(text.some(row=>row.value==='当然。'&&row.y>top+height));
        assert.ok(!text.some(row=>row.x>=left&&row.y<top+height));
      }
    }
    preview.dataset.facing='environment';
    live.frame={displayWidth:720,displayHeight:1280};
    const rear=draw();
    assert.equal(rear.mirrors,0);
    assert.equal(rear.sources.at(-1)[0],live.frame);
    live.sharing=false;
    assert.ok(!draw().sources.some(([src])=>src===preview||src===live.frame));
  }
});
