'use strict';
// The Electron preload marks only its dedicated loopback call window.
// Selection is local to this invitation and never enters a call request.
(()=>{
  if(window.dragonDesktopCall!==true||window.top!==window||location.protocol!=='http:'||
    location.hostname!=='127.0.0.1'||location.pathname!=='/')return;
  const media=navigator.mediaDevices;
  if(!media?.enumerateDevices)return;
  const el=id=>document.getElementById(id);
  const panel=el('desktopDevices'),mic=el('callMic'),camera=el('callCamera');
  const listMics=el('listMics'),start=el('start');
  let phase='checking',version=0,videoOn=false,unavailable=false,anonymous=false,probing=false;
  function hint(){
    el('deviceHint').textContent=unavailable?'暂时读不到设备列表，可使用系统默认设备。':
      phase==='active'?(videoOn?'先关镜头再换摄像头。麦克风只能在接听前更换。':'再次开镜头时使用所选摄像头。麦克风只能在接听前更换。'):
      anonymous?'授权后才能看到更多设备信息。选择设备不会打开麦克风或镜头。':'仅本次通话使用，选择设备不会开启采集。';
  }
  function fill(select,items,kind,label){
    const selected=select.value;
    const choices=new Map([['','系统默认']]);
    let n=0;
    for(const {deviceId:id,kind:type,label:name} of items){
      if(type!==kind||id==='default')continue;
      if(!id||!name)anonymous=true;
      if(!id||choices.has(id))continue;
      n++;
      choices.set(id,name?.trim()||label+' '+n);
    }
    // A device removed after selection must not silently redirect capture to
    // a different microphone or camera. Keep its exact ID until reselected.
    if(!choices.has(selected))choices.set(selected,'原设备已断开');
    select.replaceChildren(...Array.from(choices,([value,name])=>new Option(name,value)));
    select.value=selected;
  }
  async function refresh(){
    const own=++version;
    if(!panel.open||panel.hidden)return;
    try{
      const items=await media.enumerateDevices();
      if(own!==version)return;
      anonymous=unavailable=false;
      fill(mic,items,'audioinput','麦克风');
      fill(camera,items,'videoinput','摄像头');
    }catch{
      if(own!==version)return;
      unavailable=true;
    }
    hint();
  }
  panel.addEventListener('toggle',refresh);
  media.addEventListener('devicechange',refresh);
  function mode(next){
    phase=next;
    panel.hidden=phase!=='ready'&&phase!=='active';
    panel.open=false;
    version++;
    if(phase==='ended'){
      media.removeEventListener('devicechange',refresh);
      panel.removeEventListener('toggle',refresh);
      mic.replaceChildren();camera.replaceChildren();
    }
    if(panel.hidden)return;
    mic.disabled=phase==='active';
    el('micProbe').hidden=phase==='active';
    camera.disabled=false;
    videoOn=false;
    el(phase==='active'?'cameraNote':'backgroundHint').before(panel);
    hint();
  }
  const constraint=select=>select.value?{deviceId:{exact:select.value}}:{};
  // Chromium can conceal device IDs as well as labels until access has
  // been granted. Listing inputs is a separate, explicit local action.
  listMics.onclick=async event=>{
    if(!event.isTrusted||probing||phase!=='ready'||document.visibilityState!=='visible'||!panel.open)return;
    probing=true;
    mic.disabled=listMics.disabled=start.disabled=true;
    let stream,ok=false;
    try{
      stream=await media.getUserMedia({video:false,audio:constraint(mic)});
      ok=true;
    }catch{/* Keep the default input usable after a denial. */}
    finally{
      for(const track of stream?.getTracks()??[])track.stop();
      probing=false;
      mic.disabled=listMics.disabled=start.disabled=false;
    }
    if(phase!=='ready')return;
    if(ok)void refresh();
    else el('deviceHint').textContent='未能列出麦克风，请检查所选设备和系统权限。';
  };
  window.AstraDevices={
    mode,get busy(){return probing;},audio:()=>constraint(mic),video:()=>constraint(camera),
    camera(available,pending,on){
      camera.disabled=!available||pending||on;
      if(videoOn!==on){videoOn=on;hint();void refresh();}
    }
  };
})();
