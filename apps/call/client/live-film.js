'use strict';
// Use the invitation's device, not viewport dimensions. A narrow desktop
// window still records in landscape and only desktop calls accept a screen.
window.AstraCallFilm=function({avatar,preview,state,desktop=false}){
  const companion=document.body?.dataset?.companion||'Astra';
  const wide=desktop===true,W=wide?1920:720,H=wide?1080:1280;
  const stageH=H-108; // Leave a fixed caption rail so the shared view never jumps.
  const make=()=>Object.assign(document.createElement('canvas'),{width:W,height:H});
  const canvas=make(),sky=make(),g=canvas.getContext('2d',{alpha:false}),b=sky.getContext('2d',{alpha:false});
  if(!g||!b||!canvas.captureStream)throw Error('canvas');
  const fonts='"PingFang SC","Microsoft YaHei UI",system-ui,sans-serif';
  const light='#f5f4ff',accent='#c9ceff';
  const disc=(c,x,y,r)=>{c.beginPath();c.arc(x,y,r,0,2*Math.PI);};
  function star(c,x,y,r,color){
    c.save();c.translate(x,y);c.scale(r,r);c.beginPath();c.moveTo(0,-1);
    for(let i=0;i<4;i++){c.quadraticCurveTo(.07,-.07,1,0);c.rotate(Math.PI/2);}
    c.fillStyle=color;c.fill();c.restore();
  }
  function box(x,y,w,h,r){
    g.beginPath();g.moveTo(x+r,y);g.arcTo(x+w,y,x+w,y+h,r);g.arcTo(x+w,y+h,x,y+h,r);
    g.arcTo(x,y+h,x,y,r);g.arcTo(x,y,x+w,y,r);g.closePath();
  }
  function write(text,x,y,font,color=light,align='left'){
    g.fillStyle=color;g.font=font;g.textAlign=align;g.textBaseline='middle';g.fillText(text,x,y,text===companion?(wide?370:580):W);
  }
  function background(){
    const gradient=b.createLinearGradient(0,0,120,H);
    gradient.addColorStop(0,'#10142a');gradient.addColorStop(.5,'#272548');gradient.addColorStop(1,'#0c1228');
    b.fillStyle=gradient;b.fillRect(0,0,W,H);
    const glow=b.createRadialGradient(W/2-1,394,20,W/2+2,412,wide?1020:560);
    glow.addColorStop(0,'#9795d870');glow.addColorStop(1,'#4c4e9000');
    b.fillStyle=glow;b.fillRect(0,0,W,H);
    for(let i=0;i<143;i++){
      const x=(7+i*307.3+i*i*5.6)%W,y=(71+i*71.7+i*i*11.4)%H;
      disc(b,x,y,.55+(i%7)/5);b.fillStyle=i%3?'#d1ceff53':'#f9f8ff94';b.fill();
    }
    for(const [x,y,r] of [[611,171,9],[99,749,8],[62,304,5],[593,1094,7],[242,1207,4]]){
      star(b,x*W/720,y*H/1280,r,'#dedfffbd');
    }
    for(let n=0;n<4;n++){
      b.beginPath();b.ellipse(W/2-10,465,(wide?1240:875)+n*17,509+n*20,-.72,0,Math.PI*2);
      b.lineWidth=1;b.strokeStyle='#ccceff19';b.stroke();
    }
  }
  background();
  function face(x,y,r){
    g.save();disc(g,x,y,r);g.clip();g.fillStyle='#403d6c';g.fillRect(x-r,y-r,2*r,2*r);
    if(!avatar.hidden&&avatar.complete&&avatar.naturalWidth>0){
      const h=r*2*1.49,w=avatar.naturalWidth*h/avatar.naturalHeight;
      g.drawImage(avatar,x-r*4.18,y-r*1.10,w,h);
    }else star(g,x,y,.4*r,light);
    g.restore();disc(g,x,y,r);g.strokeStyle='#f2efffb5';g.lineWidth=2;g.stroke();
  }
  function portrait(time,level){
    const y=414;
    for(let i=0;i<4;i++){
      const radius=209+i*21+level*9;
      g.save();g.translate(360,y);g.rotate(time*.035*(i%2?1:-1)+i*.28);
      disc(g,0,0,radius);g.lineWidth=i===0?2:1;g.strokeStyle=i===0?'#e6e2ff72':'#dad7ff55';
      if(i%2)g.setLineDash([3,6]);
      g.stroke();
      if(i===0||i===3)star(g,0,-radius,i===0?15:8,light);
      if(i===2)star(g,-radius,0,11,light);
      g.restore();
    }
    face(360,y,180);
    write(companion,360,736,'normal 80px Georgia,serif',light,'center');
  }
  // Composite the same rendered frame (and only that frame) at the recorder's
  // cadence. Never start another WebGL context, audio stream or camera track.
  let layer,l;
  function dragon(canvas,x,top,width,height){
    if(!canvas?.width||!canvas.height)return false;
    if(!layer){
      layer=document.createElement('canvas');
      l=layer.getContext('2d');
    }
    if(!l)return false;
    if(layer.width!==width||layer.height!==height){
      layer.width=width;layer.height=height;
    }
    const full=canvas.dataset?.shot==='full';
    const w=height*canvas.width/canvas.height;
    l.clearRect(0,0,width,height);
    l.globalCompositeOperation='source-over';
    if(full){
      // The entire selected composition belongs in the recording, including
      // the feet. Do not apply the portrait mask or crop a narrow side panel.
      const fit=Math.min(width/canvas.width,height/canvas.height);
      const fw=canvas.width*fit,fh=canvas.height*fit;
      l.drawImage(canvas,(width-fw)/2,(height-fh)/2,fw,fh);
    }else{
      l.drawImage(canvas,(width-w)*.5,0,w,height);
      l.globalCompositeOperation='destination-in';
      const fade=l.createLinearGradient(0,height*.74,0,height);
      fade.addColorStop(0,'black');fade.addColorStop(1,'transparent');
      l.fillStyle=fade;l.fillRect(0,0,width,height);
      const edge=l.createLinearGradient(0,0,width,0);
      const start=Math.max(0,(width-w)/2/width);
      edge.addColorStop(start,'transparent');edge.addColorStop(start+.065,'black');
      edge.addColorStop(1-start-.065,'black');edge.addColorStop(1-start,'transparent');
      l.fillStyle=edge;l.fillRect(0,0,width,height);
    }
    g.save();
    const y=top+height*.46,r=Math.min(width*.44,height*.42);
    for(let i=0;i<3;i++){
      disc(g,x,y,r*(1+i*.065));
      g.lineWidth=1;g.strokeStyle=i===1?'#e1deff70':'#dbdeff35';g.stroke();
    }
    star(g,x-r*.94,y-r*.48,height*.018,'#edeaff');
    star(g,x+r*.82,y-r*.68,height*.012,'#dadaff');
    g.drawImage(layer,x-width/2,top);
    g.restore();return true;
  }
  // Background VideoFrames belong to the same selected source on both devices.
  function source({sharing,frame}){
    const facing=preview.dataset.facing;
    if(!sharing||!(facing==='user'||facing==='environment'||wide&&facing==='screen'))return null;
    if(!frame&&preview.readyState<2)return null;
    const width=frame?(frame.displayWidth??frame.width):preview.videoWidth;
    const height=frame?(frame.displayHeight??frame.height):preview.videoHeight;
    return width>0&&height>0?{image:frame??preview,width,height,facing}:null;
  }
  // The camera floats over the upper right, clear of the clock and captions.
  // Fit the whole frame even when a phone rotates during the call.
  function camera(view){
    if(!view||view.facing==='screen')return;
    const {image,width,height,facing}=view;
    const scale=Math.min((wide?376:190)/width,(wide?312:244)/height);
    const w=Math.max(1,Math.round(width*scale)),h=Math.max(1,Math.round(height*scale));
    const inset=wide?40:28,x=W-inset-w,y=inset,r=Math.min(w/4,h/4,wide?24:20);
    g.save();
    try{
      box(x,y,w,h,r);g.clip();
      if(facing==='user'){g.translate(2*x+w,0);g.scale(-1,1);}
      g.imageSmoothingQuality='high';
      g.drawImage(image,x,y,w,h);
      g.strokeStyle='#f6f3ff99';g.lineWidth=4;g.stroke();
    }catch{} // A closed frame should not interrupt the rest of the take.
    finally{g.restore();}
  }
  function sharedView(view,available){
    if(view?.facing!=='screen')return false;
    const {image,width,height}=view;
    const scale=Math.min(available/width,stageH/height);
    const w=Math.max(1,Math.round(width*scale)),h=Math.max(1,Math.round(height*scale));
    g.save();
    try{
      g.imageSmoothingQuality='high';
      g.drawImage(image,Math.round((available-w)/2),Math.round((stageH-h)/2),w,h);
      return true;
    }catch{return false;}
    finally{g.restore();}
  }
  // On a long live transcript, keep a full trailing line instead of showing
  // just the last few characters when the next line starts.
  function tailLine(text,width){
    let line='';
    for(const ch of Array.from(text).reverse()){
      if(g.measureText('…'+ch+line).width>width)break;
      line=ch+line;
    }
    return '…'+line;
  }
  // Only user-visible captions are eligible. Split by glyph width so Chinese,
  // Japanese and Latin names fit the same frame.
  let lastWords='',layout=[];
  function captions(text){
    if(text!==lastWords){
      lastWords=text;layout=[];
      const chunks=text.trim().split('\n').filter(Boolean).slice(-2);
      for(const block of chunks){
        const who=block.startsWith('你　')?'你':companion;
        const value=block.startsWith(who+'　')?block.slice(who.length+1):block;
        const font=(who==='你'?'400 31px ':'500 35px ')+fonts;
        const lines=[],width=wide?1420:535;let line='';g.font=font;
        for(const ch of value){
          if(line&&g.measureText(line+ch).width>width){lines.push(line);line='';}
          line+=ch;
        }
        if(line)lines.push(line);
        const max=(wide?2:6)/chunks.length;
        if(lines.length>max){
          if(wide){
            const head=lines.splice(0,lines.length-max+1).join('');
            lines.unshift(tailLine(head,width));
          }else{
            lines.splice(0,lines.length-max);
            lines[0]='…'+Array.from(lines[0]).slice(1).join('');
          }
        }
        if(lines.length)layout.push({who,lines,font});
      }
    }
    if(wide){
      const rows=layout.reduce((n,block)=>n+block.lines.length,0);
      let y=stageH+54-(rows-1)*23;
      for(const {who,lines,font} of layout){
        const mine=who==='你';
        write(who,258,y,'500 24px '+fonts,mine?'#9cdcde':'#c8c2ff');
        for(const line of lines){write(line,348,y,font,mine?'#d9dbea':light);y+=46;}
      }
      return;
    }
    const h=layout.reduce((n,{lines})=>n+lines.length*47+22,0);
    if(!h)return;
    let y=1038-h/2+21;
    box(33,y-41,654,h+24,28);g.fillStyle='#0b0e2680';g.fill();g.strokeStyle='#c2c7ff33';g.lineWidth=1;g.stroke();
    for(const {who,lines,font} of layout){
      const mine=who==='你';
      write(who,52,y,'500 22px '+fonts,mine?'#9cdcde':'#c8c2ff');
      for(const line of lines){write(line,135,y,font,mine?'#d9dbea':light);y+=47;}
      y+=22;
    }
  }
  function waveform(x,y,elapsed,level,count,step){
    g.lineCap='round';g.strokeStyle='#d8d8ff';g.lineWidth=5;
    for(let i=-count;i<=count;i++){
      const a=Math.abs(i)/(count+1),amp=Math.sin(elapsed*7.1+i*1.2);
      const h=1.5+(1-a*a)*(2+level*22)*(.62+.38*amp);
      g.beginPath();g.moveTo(x+i*step,y-h);g.lineTo(x+i*step,y+h);g.stroke();
    }
  }
  function landscape(s,view){
    const y=stageH+54;
    if(sharedView(view,s.dragon?W-464:W)){
      if(s.dragon){
        dragon(s.dragon,W-232,222,464,490);
        write(companion,W-232,735,'normal 57px Georgia,serif',light,'center');
      }
    }else if(!dragon(s.dragon,W/2,26,1120,930)){
      g.save();g.translate(W/2-360,stageH/2-450);
      portrait(s.elapsed,s.level);g.restore();
    }
    camera(view);
    g.fillStyle='#0c1028ed';g.fillRect(0,stageH,W,H-stageH);
    g.fillStyle='#c9ceff3d';g.fillRect(0,stageH,W,1);g.fillRect(229,y-30,1,60);
    face(60,y,36);
    write(companion,117,y-15,'normal 36px Georgia,serif');
    write(s.clock,119,y+22,'500 21px '+fonts,accent);
    if(s.muted)write('已静音',1840,y,'500 23px '+fonts,accent,'center');
    else waveform(1840,y,s.elapsed,s.level,6,8);
    captions(s.caption);
  }
  function render(s=state()){
    // Start every frame with a clean canvas, even while switching sources.
    g.drawImage(sky,0,0);
    const view=source(s);
    if(wide)return landscape(s,view);
    const {elapsed,clock,muted,caption,level}=s;
    if(dragon(s.dragon,360,102,720,s.dragon?.dataset?.shot==='full'?601:681)){
      write(companion,360,753,'normal 68px Georgia,serif',light,'center');
    }else portrait(elapsed,level);
    star(g,61,69,18,accent);
    if(view){
      write(clock,96,69,'500 27px '+fonts,accent);
      camera(view);
    }else{
      write(preview.dataset.facing==='screen'?'屏幕共享':'语音通话',96,69,'500 26px '+fonts,accent);
      write(clock,674,70,'500 27px '+fonts,accent,'right');
    }
    const y=caption?820:925;
    if(muted)write('麦克风已静音',360,y,'500 24px '+fonts,accent,'center');
    else waveform(360,y,elapsed,level,17,10);
    captions(caption);
  }
  const first=state(),fps=first.dragon?30:20;
  render(first);
  const stream=canvas.captureStream(fps);
  const [track]=stream.getVideoTracks();
  if(!track)throw Error('no video');
  let timer,raf,prev=-Infinity,stopped=false,nextFrame=-Infinity;
  const rafMode=fps===30&&typeof requestAnimationFrame==='function';
  function halt(){
    stopped=true;clearInterval(timer);
    if(raf!==undefined)cancelAnimationFrame(raf);
  }
  function redraw(paced=false){
    if(stopped)return;
    // Camera frames, existing audio blocks and the backup timer can all
    // arrive together. Coalesce them, but draw source changes immediately.
    if(paced){
      const now=performance.now(),period=1000/fps;
      if(now+3<nextFrame)return;
      nextFrame=Math.max(nextFrame+period,now+period*.75);
    }else nextFrame=-Infinity;
    render();track.requestFrame?.();
  }
  return {track,redraw,start(failed){
    render();
    function draw(){
      if(stopped)return;
      try{
        if(track.readyState==='ended')throw Error('ended');
        if(document.visibilityState==='hidden')redraw(true);
        else{
          render();
          if(rafMode)track.requestFrame?.();
        }
      }catch{halt();failed();}
    }
    function visibleFrame(now){
      if(stopped)return;
      if(document.visibilityState!=='hidden'&&now-prev>=1000/fps-2){
        prev=now;draw();
      }
      if(!stopped)raf=requestAnimationFrame(visibleFrame);
    }
    if(rafMode)raf=requestAnimationFrame(visibleFrame);
    // A background tab can suspend rAF. Keep drawing the same take.
    timer=setInterval(()=>{if(!rafMode||document.visibilityState==='hidden')draw();},1000/fps);
  },close(){
    halt();track.stop();
    sky.width=canvas.width=1;sky.height=canvas.height=1;layout=[];lastWords='';
    if(layer){layer.width=layer.height=1;layer=l=null;}
  }};
};
