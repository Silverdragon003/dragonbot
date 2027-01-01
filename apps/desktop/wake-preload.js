'use strict';
// The blank document gets no bridge. All media and IPC stay in the isolated
// preload, and the only destination for samples is the private detector.
const {ipcRenderer}=require('electron');
const events='dragonbot:wake:packet';
let closed=false,stream,ctx,source,processor;
function release(){
  if(closed)return;
  closed=true;
  for(const track of stream?.getTracks()??[])track.stop();
  navigator.mediaDevices?.removeEventListener('devicechange',devices);
  processor?.port?.close();
  processor?.disconnect();
  source?.disconnect();
  ctx?.close().catch(()=>{});
}
function fail(reason){
  if(closed)return;
  release();
  ipcRenderer.send(events,'error',reason);
}
async function devices(){
  try{
    const all=await navigator.mediaDevices.enumerateDevices();
    if(!closed)ipcRenderer.send(events,'devices',all.filter(d=>d.kind==='audioinput'&&d.deviceId)
      .slice(0,64).map(d=>({id:d.deviceId,label:d.label.slice(0,256)})));
  }catch{/* Keep the selected input working when enumeration is unavailable. */}
}
function transfer(buffer,at){
  if(closed)return;
  const bytes=new Uint8Array(buffer);
  try{
    if(ctx.currentTime-at>1)return fail('microphone');
    ipcRenderer.send(events,'pcm',bytes,Date.now());
  }finally{bytes.fill(0);}
}
async function encoder(){
  if(ctx.audioWorklet){
    try{
      await ctx.audioWorklet.addModule(new URL('./wake-pcm.js',location.href).href);
      if(closed)return;
      const node=new AudioWorkletNode(ctx,'wake-pcm',{channelCount:1,channelCountMode:'explicit'});
      node.port.onmessage=({data})=>transfer(data.buffer,data.at);
      node.onprocessorerror=()=>fail('microphone');
      return node;
    }catch{/* Some Chromium builds block worklet modules on file: pages. */}
  }
  if(closed)return;
  const node=ctx.createScriptProcessor(1024,1,1);
  node.onaudioprocess=event=>{
    const samples=event.inputBuffer.getChannelData(0);
    const block=new DataView(new ArrayBuffer(2048));
    for(let i=0;i<samples.length;i++)
      block.setInt16(i*2,Math.max(-32768,Math.min(32767,Math.round(samples[i]*32768))),true);
    transfer(block.buffer,event.playbackTime);
  };
  return node;
}
ipcRenderer.once('dragonbot:wake:stop',()=>{
  release();
  ipcRenderer.send(events,'stopped');
});
window.addEventListener('pagehide',release,{once:true});
ipcRenderer.once('dragonbot:wake:start',async(_event,id)=>{
  if(closed||typeof id!=='string')return;
  try{
    const audio={channelCount:1,echoCancellation:true,noiseSuppression:true,...(id&&{deviceId:{exact:id}})};
    stream=await navigator.mediaDevices.getUserMedia({audio,video:false});
    if(closed){for(const track of stream.getTracks())track.stop();return;}
    const mic=stream.getAudioTracks()[0];
    if(!mic||mic.readyState!=='live')return fail('microphone');
    mic.addEventListener('ended',()=>fail('device'),{once:true});
    navigator.mediaDevices.addEventListener('devicechange',devices);
    void devices();
    ctx=new AudioContext({sampleRate:16000});
    if(ctx.sampleRate!==16000)return fail('microphone');
    source=ctx.createMediaStreamSource(stream);
    processor=await encoder();
    if(closed)return;
    source.connect(processor);
    processor.connect(ctx.destination);
    await ctx.resume();
  }catch(e){fail(e?.name==='OverconstrainedError'||e?.name==='NotFoundError'?'device':'microphone');}
});
