'use strict';

// A hint for the ordinary topic timer. The model still decides whether to speak.
window.AstraScene=function({now=()=>performance.now()}={}){
  const w=40,h=24,cells=w*h/16,motionPause=12000;
  let ctx,source,sampled,settled,candidate,stable,cuts,lastChange,holdUntil,recent;
  function reset(){
    ctx=source=settled=candidate=null;
    sampled=lastChange=holdUntil=-Infinity;stable=cuts=0;recent=[];
  }
  reset();

  // Immediately discard the tiny canvas pixels. Retain just 60 quantized
  // local brightness and color differences, insensitive to overall exposure.
  function signature(view){
    if(!ctx){
      const canvas=document.createElement('canvas');
      canvas.width=w;canvas.height=h;
      ctx=canvas.getContext('2d',{alpha:false,willReadFrequently:true});
    }
    let pixels;
    try{
      ctx.drawImage(view,0,0,w,h);
      pixels=ctx.getImageData(0,0,w,h).data;
    }finally{ctx.clearRect(0,0,w,h);}
    const bins=new Int16Array(cells*3);
    let mean=0,detail=false;
    for(let y=0,i=0;y<h;y+=4)for(let x=0;x<w;x+=4){
      let r=0,g=0,b=0;
      for(let row=y;row<y+4;row++)for(let p=4*(row*w+x),end=p+16;p<end;p+=4){
        r+=pixels[p];g+=pixels[p+1];b+=pixels[p+2];
      }
      const l=(r+2*g+b)>>6,rb=(r-b)>>5,green=(2*g-r-b)>>6;
      if(i&&Math.max(Math.abs(l-bins[0]),Math.abs(rb-bins[1]),Math.abs(green-bins[2]))>=12)detail=true;
      mean+=l;bins[i++]=l;bins[i++]=rb;bins[i++]=green;
    }
    pixels.fill(0);
    if(!detail)return null; // Empty or protected surface.
    mean=Math.round(mean/cells);
    for(let i=0;i<bins.length;i+=3)bins[i]-=mean;
    for(let i=0;i<bins.length;i++)bins[i]=Math.round(bins[i]/4)*4;
    return bins;
  }

  // Distinguish small jitter, motion still in progress and a major change.
  function difference(a,b){
    let sum=0,changed=0;
    for(let i=0;i<a.length;i+=3){
      const d=Math.max(Math.abs(a[i]-b[i]),Math.abs(a[i+1]-b[i+1]),Math.abs(a[i+2]-b[i+2]));
      sum+=Math.min(d,80);
      if(d>=24)changed++;
    }
    if(changed<=4&&sum<7*cells)return 0;
    return changed>=cells/5&&sum>=13*cells?2:1;
  }

  function sample(preview,track){
    let t;
    try{
      const tracks=preview?.srcObject?.getVideoTracks();
      if(track?.readyState!=='live'||track.muted||track.enabled===false||tracks?.length!==1||
         tracks[0]!==track||preview.paused||!(preview.readyState>=2&&preview.videoWidth&&preview.videoHeight)){
        reset();return false;
      }
      t=now();
      if(source!==track||t<sampled||t-sampled>5000){reset();source=track;}
      if(t-sampled<1000)return false;
      sampled=t;
      while(recent.length&&t>=recent.at(-1).expires)recent.pop();
      const next=signature(preview);
      if(!next){stable=0;return false;}
      const change=candidate&&difference(candidate,next);
      if(!candidate||change){
        // Let a single deliberate change through promptly. Fast motion or a
        // second shot soon afterwards suggests playback. Keep sliding the
        // quiet window on every major cut, including across blank transitions.
        if(change===2){
          cuts++;
          if(cuts>=4||t-lastChange<motionPause||t<holdUntil)holdUntil=t+motionPause;
        }
        candidate=next;stable=1;return false;
      }
      if(++stable<3||t<holdUntil)return false;
      cuts=0;
      const old=settled;settled=next;
      if(!old||difference(old,next)!==2)return false;
      lastChange=t;
      const repeat=recent.some(s=>difference(s.bins,next)!==2);
      recent.unshift({expires:t+45000,bins:old});if(recent.length>3)recent.pop();
      return !repeat;
    }catch{
      // A blocked canvas or disappearing track must not interrupt the call.
      reset();
      if(Number.isFinite(t)){source=track;sampled=t;}
      return false;
    }
  }
  return {sample,reset,get isStable(){return stable>=3&&sampled>=holdUntil;}};
};
