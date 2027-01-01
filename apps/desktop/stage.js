'use strict';
// This preload is always sandboxed. Browser callers cannot opt in via the URL.
const {contextBridge,ipcRenderer}=require('electron');
const argument=key=>process.argv.find(x=>x.startsWith('--db-'+key+'='))?.split('=')[1];
const role=argument('role');
const send=value=>ipcRenderer.send('dragon:stage',value);
if(process.isMainFrame&&(role==='pet'||role==='call')){
  contextBridge.exposeInMainWorld('dragonDesktopCall',true);
  addEventListener('click',event=>{
    if(!event.isTrusted)return;
    const share=event.target?.closest?.('#shareScreen');
    if(share&&share.getAttribute('aria-pressed')!=='true')ipcRenderer.send('dragon:share-click');
  },true);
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
