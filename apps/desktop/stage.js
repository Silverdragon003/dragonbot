'use strict';
// This preload is always sandboxed. Browser callers cannot opt in via the URL.
const {contextBridge,ipcRenderer}=require('electron');
const argument=key=>process.argv.find(x=>x.startsWith('--db-'+key+'='))?.split('=')[1];
const role=argument('role');
const send=value=>ipcRenderer.send('dragon:stage',value);
if(process.isMainFrame&&(role==='pet'||role==='call')){
  contextBridge.exposeInMainWorld('dragonDesktopCall',true);
  // Only this isolated preload can report a physical click. Pet calls have
  // the same controls, but never start the camera when answering.
  const notify=action=>ipcRenderer.send('dragon:capture',action);
  addEventListener('click',event=>{
    if(!event.isTrusted||document.visibilityState!=='visible'||document.body?.dataset.device!=='desktop')return;
    const button=event.target?.closest?.('button');
    if(!button||button.disabled||button.closest('[hidden]'))return;
    const mode=document.body.dataset.mode;
    if(button.id==='shareScreen'&&button.getAttribute('aria-pressed')!=='true')ipcRenderer.send('dragon:share-click');
    if(mode==='active'&&button.id==='camera'&&button.getAttribute('aria-pressed')!=='true')notify('camera');
    if(mode!=='ready')return;
    if(button.id==='start'){
      const video=role==='call'&&document.getElementById('startIcon')?.getAttribute('href')==='#cam';
      notify(video?'answer-video':'answer');
    }
    if(button.id==='listMics'&&button.closest('#desktopDevices')?.open)notify('list');
  },true);
  addEventListener('DOMContentLoaded',()=>{
    new MutationObserver(()=>{
      const mode=document.body.dataset.mode;
      if(mode==='ended'||mode==='ready')notify(mode);
    }).observe(document.body,{attributes:true,attributeFilter:['data-mode']});
  },{once:true});
  document.addEventListener('visibilitychange',()=>{
    if(document.visibilityState!=='visible')notify('hidden');
  });
  addEventListener('pagehide',()=>notify('ended'));
}
if(process.isMainFrame&&(role==='idle'||role==='pet')){
  const callbacks=new Set();
  ipcRenderer.on('dragon:command',(_event,data)=>{
    for(const fn of callbacks)fn({data});
  });
  contextBridge.exposeInMainWorld('dragonPetBridge',{
    addEventListener:(kind,callback)=>{
      if(kind==='message'&&typeof callback==='function'&&callbacks.size<2)callbacks.add(callback);
    },
    postMessage:value=>{
      if(role==='pet'&&typeof value?.type==='string'&&/^pet-(?:menu|drag|lock|zoom|opacity|state|caption|close|dock|picker-closed)$/.test(value.type))
        send(value);
    }
  });
  if(role==='pet'){
    contextBridge.exposeInMainWorld('__dragonPet',true);
    contextBridge.exposeInMainWorld('__dragonPortrait',argument('portrait')==='yes');
    contextBridge.exposeInMainWorld('__dragonOpacity',Number(argument('opacity')));
  }
  addEventListener('pointerdown',e=>{
    if(!e.isTrusted||e.button!==0||!e.isPrimary)return;
    if(role==='pet'&&!e.target?.closest?.('#petStage,#petDrag'))return;
    e.target?.setPointerCapture?.(e.pointerId);
    if(role==='idle')send({type:'idle-down'});
  },true);
  const up=()=>send({type:'drag-end'});
  for(const kind of ['pointerup','pointercancel','lostpointercapture','blur'])addEventListener(kind,up,true);
  if(role==='idle'){
    addEventListener('contextmenu',e=>{e.preventDefault();if(e.isTrusted)send({type:'pet-menu'});});
    addEventListener('wheel',e=>{
      const delta=e.deltaY||(e.shiftKey&&e.deltaX);
      if(!e.isTrusted||e.buttons||e.ctrlKey||!delta)return;
      e.preventDefault();
      const unit=e.deltaMode===1?3:e.deltaMode===2?1:100;
      send({type:e.shiftKey?'pet-opacity':'pet-zoom',steps:Math.max(-4,Math.min(4,-delta/unit))});
    },{passive:false});
    ipcRenderer.on('dragon:opacity',(_event,opacity)=>{
      if(document.body&&Number.isInteger(opacity)&&opacity>=20&&opacity<=100)
        document.body.style.opacity=String(opacity/100);
    });
  }
}
