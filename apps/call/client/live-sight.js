'use strict';

// A sampling loop belongs to one source of one call. Live tracks, transport
// credentials and audio controls stay with the caller.
window.AstraSight=(()=>{
  async function pictureBlob(view,track,screen,live,{sampled=true,sightEdges}={}){
    let bitmap;
    const canvas=document.createElement('canvas');
    try{
      // Background tabs can stop painting their preview. Read the selected
      // WebRTC video track directly rather than a cached or frozen thumbnail.
      if(screen||document.visibilityState==='hidden')bitmap=await grabStill(track);
      if(!live()||(!bitmap&&(view.readyState<2||view.paused)))return null;
      const w=bitmap?.width||view.videoWidth,h=bitmap?.height||view.videoHeight;
      if(!w||!h)return null;
      // Cap only the uploaded still. Leave preview, local recording and the
      // native Live track alone. Re-evaluate the source after every switch.
      const choice=sampled?sightEdges?.[screen?'screen':'camera']:undefined;
      const limit=Number.isInteger(choice)&&choice>=320&&choice<=1728?choice:(screen?1728:720);
      const attempts=sampled?[[limit,.90],[limit,.80],[1440,.74],[1080,.68],[720,.60]]:
        screen?[[1440,.85],[1280,.74],[1024,.66],[720,.56]]:[[720,.72]];
      // A long-edge limit alone would overspend pixels on square or 4:3 input.
      const longEdge=Math.max(w,h);
      const budget=sampled?Math.min(1,limit/longEdge,1300/Math.sqrt(w*h)):1;
      const round=sampled?Math.floor:Math.round;
      const maxBytes=sampled?1024*1024:160000;
      let drawn=false;
      for(const [edge,quality] of attempts){
        if(!live())return null;
        const scale=Math.min(budget,edge/longEdge);
        const width=Math.max(1,round(w*scale)),height=Math.max(1,round(h*scale));
        if(!drawn||canvas.width!==width||canvas.height!==height){
          canvas.width=width;canvas.height=height;
          const ctx=canvas.getContext('2d',{alpha:false});
          if(sampled)ctx.imageSmoothingQuality='high';
          ctx.drawImage(bitmap||view,0,0,width,height);
          drawn=true;
        }
        const blob=await new Promise(resolve=>canvas.toBlob(resolve,'image/jpeg',quality));
        if(blob&&blob.size>=128&&blob.size<=maxBytes&&live())return blob;
      }
      return null;
    }finally{bitmap?.close();canvas.width=canvas.height=0;}
  }
  // Some drivers never settle grabFrame while a tab is hidden. Let the caller
  // fall back to a playing preview and close any bitmap that turns up late.
  async function grabStill(track){
    if(!window.ImageCapture)return;
    let timer,expired=false;
    try{
      return await Promise.race([
        new ImageCapture(track).grabFrame().then(bitmap=>{
          if(expired)bitmap.close();
          else return bitmap;
        }),
        new Promise(resolve=>{timer=setTimeout(()=>{expired=true;resolve();},650);})
      ]);
    }catch{return;}finally{clearTimeout(timer);}
  }

  function create({source,livePicture,sendFrame,post,newControl,stopCamera,hint}){
    let job=null,epoch=0;
    function close(){epoch++;job?.close();job=null;}
    // Local ASR and subscription calls sample frames. The selected track stays in this
    // browser. Local ASR requests a fresh still when a transcript is ready.
    async function subscriptionView(version,on,screen,{activeMs=2500,idleMs=6000}={}){
      close();
      const revision=epoch;
      hint(on?'正在看画面…':'');
      const {serial:own,control,camTrack,preview}=source();
      const current=()=>{
        const now=source();
        return revision===epoch&&own===now.serial&&version===now.camEpoch&&now.active&&!!control&&control===now.control;
      };
      // A re-planned turn after switching sources can precede the /view reply.
      let ready=false,early;
      if(on)job={hear(ticket){early={ticket};},sample(){},close(){early=null;}};
      for(let i=0;i<2&&current()&&!ready;i++){
        const r=await post('view',{control,version,on,screen},3000).catch(()=>null);
        ready=r?.accepted;
      }
      if(!current()||!on)return;
      if(!ready)return stopCamera('没能分享画面，语音仍在继续');
      let cancel=new AbortController();
      const probe=document.createElement('canvas');
      probe.width=32;probe.height=18;
      const pen=probe.getContext('2d',{alpha:false,willReadFrequently:true});
      let timer,speechTimer,lastTicket,last=-Infinity,prior=null,busy=null,checked=-Infinity;
      const active=()=>current()&&!cancel.signal.aborted&&livePicture();
      function pixels(source){
        if(!pen)return null;
        try{
          pen.drawImage(source,0,0,32,18);
          return pen.getImageData(0,0,32,18).data;
        }catch{return null;}
      }
      async function fingerprint(speech){
        const v=preview;
        if(!pen)return null;
        let still;
        try{
          // Speech bypasses the change detector. Use only the cheap preview
          // for the next idle comparison, never wait for a second track grab.
          if(!speech&&(screen||document.visibilityState==='hidden'))still=await grabStill(camTrack);
          if(!active()||(!still&&(v.readyState<2||v.paused)))return null;
          return pixels(still||v);
        }catch{return null;}finally{still?.close();}
      }
      function changed(next,asked){
        if(!prior||!next)return true;
        let delta=0;
        for(let i=0;i<next.length;i++)delta+=Math.abs(next[i]-prior[i]);
        return delta/next.length>(asked?1.2:6);
      }
      async function refresh(asked,speech,ticket,signal){
        const interval=asked?activeMs:idleMs;
        if(!active()||(!speech&&performance.now()-checked<650)||(!ticket&&performance.now()-last<interval))return;
        checked=performance.now();
        const next=await fingerprint(speech);
        if(signal.aborted||!active()||(!speech&&!changed(next,asked)))return;
        clearTimeout(speechTimer);speechTimer=null;
        if(!ticket)last=performance.now();
        const result=await sendFrame({ticket:ticket||newControl(),version,sample:true,requested:!!ticket,signal},own);
        if(signal.aborted||!active())return;
        if(result?.accepted)prior=next;
        hint(result?.accepted?'':'这次没看清画面，稍后重试',true);
      }
      function sample(asked=false,speech=false,ticket){
        if(busy&&!ticket)return busy;
        if(ticket&&busy){
          cancel.abort();
          cancel=new AbortController();
        }
        const {signal}=cancel;
        return busy=refresh(asked,speech,ticket,signal).finally(()=>{
          if(!signal.aborted)busy=null;
        });
      }
      function hear(ticket){
        if(!active())return;
        // Only the server's completed local transcript carries a ticket.
        // It neither waits for nor consumes the automatic sampling interval.
        if(ticket){
          if(ticket===lastTicket)return;
          lastTicket=ticket;
          clearTimeout(speechTimer);speechTimer=null;
          return sample(true,true,ticket);
        }
        // GPT-Live subscription sends partial words. Keep coalescing them.
        if(speechTimer)return;
        const remaining=()=>Math.ceil(last+activeMs-performance.now());
        async function check(){
          const pending=speechTimer;
          if(busy)await busy;
          if(pending!==speechTimer)return;
          speechTimer=null;
          if(!active())return;
          const delay=remaining();
          if(delay>0){speechTimer=setTimeout(check,delay);return;}
          await sample(true,true);
        }
        speechTimer=setTimeout(check,Math.max(300,remaining()));
      }
      job={sample,hear,close(){
        clearTimeout(timer);clearTimeout(speechTimer);cancel.abort();prior=null;probe.width=probe.height=0;
      }};
      async function schedule(){
        if(!current()||cancel.signal.aborted)return;
        const before=last;
        await sample();
        if(!current()||cancel.signal.aborted)return;
        // Measure from the start of the last upload, not from the end of
        // inference. Recheck unchanged frames locally without a model request.
        const remaining=Math.ceil(last+idleMs-performance.now());
        const delay=remaining>0?remaining:last!==before?100:Math.min(5000,idleMs);
        timer=setTimeout(schedule,delay);
      }
      if(early)hear(early.ticket);
      timer=setTimeout(schedule,380);
    }
    return {get job(){return job;},setView:subscriptionView,close};
  }
  return {create,pictureBlob,grabStill};
})();
