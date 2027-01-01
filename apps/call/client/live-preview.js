'use strict';

// A window or monitor can contain this page at any time. Keep the track
// live for WebRTC, recording and scene detection, but never display that
// moving image inside itself. Only a separate tab gets a live local mirror.
window.AstraSharePreview=function(){
  const el=id=>document.getElementById(id);
  const box=el('viewfinder'),video=el('preview'),still=el('previewStill'),button=el('screenPreview');
  const handle='astra-call';
  let marked=false,track=null,live=false,folded=true;
  try{
    // A constant, origin-scoped marker. Never expose the URL or a call token.
    navigator.mediaDevices.setCaptureHandleConfig({handle,permittedOrigins:[location.origin],exposeOrigin:false});
    marked=true;
  }catch{} // Without a reliable tab check, offer a single frame only.
  function separateTab(){
    try{
      return marked&&track.getSettings().displaySurface==='browser'&&
        typeof track.getCaptureHandle==='function'&&track.getCaptureHandle()?.handle!==handle;
    }catch{return false;}
  }
  function discard(){
    still.hidden=true;
    still.width=still.height=1;
  }
  function render(){
    if(!track)return;
    if(folded||live)discard();
    box.toggleAttribute('data-folded',folded);
    box.toggleAttribute('data-still',!live&&!folded);
    video.setAttribute('aria-hidden',String(folded||!live));
    button.hidden=false;
    button.disabled=track.muted||track.readyState!=='live'||(!live&&folded&&video.readyState<2);
    button.setAttribute('aria-expanded',String(!folded));
    button.textContent=folded?(live?'显示预览':'预览一帧'):'收起预览';
    button.title=live?'只切换本机预览，屏幕共享仍在继续':'本机只预览一帧，Astra 仍能实时看到共享画面';
  }
  function update(event){
    if(!track)return;
    const safe=separateTab();
    // Switching tabs in the browser picker must never open a mirror of
    // this call. Once collapsed, leave it closed until the caller asks.
    if(!safe&&(live||track.muted||event?.type==='capturehandlechange'||event?.type==='resize'))folded=true;
    live=safe;
    render();
  }
  button.onclick=()=>{
    if(!track||button.disabled||document.visibilityState!=='visible')return;
    if(folded&&!live){
      if(video.readyState<2||!video.videoWidth||!video.videoHeight)return;
      const scale=Math.min(1,1280/Math.max(video.videoWidth,video.videoHeight));
      still.width=Math.max(1,Math.round(video.videoWidth*scale));
      still.height=Math.max(1,Math.round(video.videoHeight*scale));
      try{
        still.getContext('2d',{alpha:false}).drawImage(video,0,0,still.width,still.height);
        still.hidden=false;
      }catch{discard();return;}
    }
    folded=!folded;render();
  };
  function clear(){
    track?.removeEventListener('capturehandlechange',update);
    track=null;
    box.removeAttribute('data-folded');box.removeAttribute('data-still');
    video.removeAttribute('aria-hidden');
    button.hidden=true;
    discard();
  }
  function use(next){
    clear();
    if(!next)return;
    track=next;
    track.addEventListener('capturehandlechange',update);
    live=separateTab();folded=!live;
    render();
  }
  video.addEventListener('loadeddata',update);
  video.addEventListener('resize',update);
  document.addEventListener('visibilitychange',()=>{
    if(!track)return;
    if(document.visibilityState==='hidden'&&!live)folded=true;
    update();
  });
  return {use,clear,update};
};
