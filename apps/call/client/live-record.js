'use strict';
// A recording never leaves the browser unless the caller saves or shares it.
// The page, not the call server, owns the temporary blobs and object URLs.
window.AstraRecorder=function(read){
  const el=id=>document.getElementById(id);
  const main=el('record'),modal=el('recordModal'),sheet=el('recordSheet'),list=el('recordList');
  const label=el('recordLabel'),hint=el('recordHint'),videoButton=el('filmStart'),audioButton=el('soundStart');
  const takes=[],modules=new WeakMap(),readyModules=new WeakSet();
  const videoPossible=!!(window.MediaRecorder&&window.AstraCallFilm&&window.HTMLCanvasElement?.prototype.captureStream);
  let active,starting,stopping,seq=0,noticeTimer,markTimer,view='list',focusBefore;
  const pad=n=>String(n).padStart(2,'0');
  const stamp=ms=>pad(Math.floor(ms/60000))+':'+pad(Math.floor(ms/1000)%60);
  const onCall=()=>document.body.dataset.mode==='active';
  const completed=()=>document.body.dataset.mode==='ended';
  const desktop=()=>document.body.dataset.device==='desktop';
  function notify(message){
    clearTimeout(noticeTimer);
    const toast=el('recordNotice');toast.textContent=message;toast.hidden=false;
    noticeTimer=setTimeout(()=>toast.hidden=true,3400);
  }
  function mark(show){
    clearTimeout(markTimer);el('syncMark').hidden=!show;
    if(show)markTimer=setTimeout(()=>el('syncMark').hidden=true,620);
  }
  function update(){
    const busy=!!(starting||stopping);
    main.hidden=!onCall()&&!(completed()&&(takes.length||busy||!modal.hidden));
    main.disabled=busy;
    main.classList.toggle('recording',!!active);
    const text=active?stamp(performance.now()-active.at):starting?'准备中':stopping?'整理中':takes.length?(completed()?'保存':'录制')+' '+takes.length:'录制';
    if(label.textContent!==text)label.textContent=text;
    main.title=active?'停止录制':takes.length?'查看录制':'录制通话';
    main.setAttribute('aria-label',main.title);
    if(!modal.hidden){
      el('recordModes').hidden=busy||!onCall()||view==='take';
      videoButton.hidden=!videoPossible||!read().ctx?.createMediaStreamDestination;
      el('recordHeading').textContent=busy?'正在整理':view==='take'?'保存录制':onCall()?'录制通话':'通话录制';
    }
  }
  function clearPlayers(){
    list.querySelectorAll('audio,video').forEach(p=>{p.pause();p.removeAttribute('src');p.load();});
    list.replaceChildren();
  }
  function dismiss(){
    if(modal.hidden)return;
    modal.hidden=true;clearPlayers();
    document.querySelector('main').removeAttribute('inert');
    if(!main.hidden)(focusBefore||main).focus({preventScroll:true});
    update();
  }
  function element(tag,text,cls){
    const n=document.createElement(tag);if(text)n.textContent=text;if(cls)n.className=cls;
    return n;
  }
  function saveRow(t,kind){
    const file=t[kind],url=t[kind+'Url']||=URL.createObjectURL(file);
    const row=element('div',null,'saveRow');
    const name=kind==='video'?'视频':'音频';
    const mb=file.size/1048576;
    const title=element('span',name+' · '+(mb<.1?'<0.1':mb.toFixed(1))+' MB');
    const direct=element('a','下载'+name,'recordDownload');
    direct.href=url;direct.download=file.name;
    row.append(title,direct);
    try{
      if(navigator.share&&navigator.canShare?.({files:[file]})){
        const share=element('button','保存 / 分享','recordShare');share.type='button';
        share.setAttribute('aria-label','保存或分享'+name);
        share.onclick=async()=>{
          try{await navigator.share({files:[file]});}
          catch(e){if(e.name!=='AbortError')hint.textContent='未能打开分享菜单，请点「下载'+name+'」。';}
        };
        row.append(share);
      }
    }catch{}
    return row;
  }
  function renderList(){
    clearPlayers();
    for(const t of takes){
      const card=element('div',null,'recordTake'),top=element('div',null,'recordHeading');
      top.append(element('b','片段 '+t.id+'　'+stamp(t.duration)));
      const remove=element('button','移除','removeTake');
      remove.type='button';let deleteTimer;
      remove.onclick=()=>{
        clearTimeout(deleteTimer);
        if(remove.dataset.confirm!=='yes'){
          remove.dataset.confirm='yes';remove.textContent='确认移除？';
          deleteTimer=setTimeout(()=>{remove.dataset.confirm='';remove.textContent='移除';},3300);return;
        }
        takes.splice(takes.indexOf(t),1);
        for(const url of [t.audioUrl,t.videoUrl])if(url)URL.revokeObjectURL(url);
        if(!takes.length&&!onCall()){dismiss();update();return;}
        openSheet(takes.length?'片段还在本页，保存后再退出。':'可以开始新的录制。');
      };
      top.append(remove);card.append(top);
      if(t.note)card.append(element('p',t.note,'takeNote'));
      if(t.video)card.append(saveRow(t,'video'));
      if(t.audio)card.append(saveRow(t,'audio'));
      // Never play the preview back into the current call.
      if(completed()){
        const player=document.createElement(t.video?'video':'audio');
        player.controls=true;player.playsInline=true;player.preload='metadata';
        player.src=t.videoUrl||t.audioUrl;
        card.append(player);
      }
      list.append(card);
    }
  }
  function openSheet(message='',detail=false){
    if(modal.hidden)focusBefore=document.activeElement;
    modal.hidden=false;view=detail?'take':'list';
    document.querySelector('main').setAttribute('inert','');
    update();
    const detailHint=videoButton.hidden?'当前浏览器可以单独录音。':desktop()?
      '镜头在右上角。共享时改录所选画面。':'镜头在右上角，关掉后只显示 Astra。';
    hint.textContent=message||(!onCall()?'通话已结束，记得保存喜欢的片段。':
      detailHint+(desktop()?'切到后台继续录制。':'手机系统可能暂停后台录制。'));
    renderList();sheet.scrollTop=0;sheet.focus({preventScroll:true});
  }
  el('recordClose').onclick=dismiss;
  modal.onclick=e=>{if(e.target===modal)dismiss();};
  modal.onkeydown=e=>{
    if(e.key==='Escape'){dismiss();return;}
    if(e.key!=='Tab')return;
    const buttons=[...sheet.querySelectorAll('a,button,video,audio')].filter(b=>!b.disabled&&b.getClientRects().length);
    if(!buttons.length)return;
    if(e.shiftKey&&(document.activeElement===buttons[0]||document.activeElement===sheet)){
      buttons.at(-1).focus();e.preventDefault();
    }else if(!e.shiftKey&&document.activeElement===buttons.at(-1)){buttons[0].focus();e.preventDefault();}
  };
  function toWav(data,count,rate){
    const header=new ArrayBuffer(44),dv=new DataView(header);
    const letters=(offset,s)=>{for(let i=0;i<s.length;i++)dv.setUint8(offset+i,s.charCodeAt(i));};
    const u16=(p,x)=>dv.setUint16(p,x,true),u32=(p,x)=>dv.setUint32(p,x,true);
    letters(0,'RIFF');u32(4,36+count*2);letters(8,'WAVEfmt ');u32(16,16);u16(20,1);u16(22,1);
    u32(24,rate);u32(28,rate*2);u16(32,2);u16(34,16);letters(36,'data');u32(40,count*2);
    return new Blob([header,...data],{type:'audio/wav'});
  }

  async function support(ctx){
    if(!ctx.audioWorklet||!window.AudioWorkletNode)return false;
    if(!modules.has(ctx)){
      const attempt=ctx.audioWorklet.addModule('/pcm.js').then(()=>{readyModules.add(ctx);return true;},()=>false);
      modules.set(ctx,attempt);
    }
    return Promise.race([modules.get(ctx),new Promise(r=>setTimeout(()=>r(false),3000))]);
  }
  function pcm(job,worklet){
    const {ctx,output}=job;
    // Seal small batches into browser-managed blobs throughout the call. A
    // long recording no longer keeps every PCM array on the JS heap or
    // needs a second full-size buffer when the WAV is assembled.
    const parts=[],queue=[],silent=ctx.createGain();
    silent.gain.value=0;silent.connect(ctx.destination);
    let samples=0,bytes=0,loud=false,node,done;
    const collect=chunk=>{
      if(!chunk?.length)return;
      samples+=chunk.length;bytes+=chunk.byteLength;
      if(!loud)loud=chunk.some(x=>Math.abs(x)>28);
      queue.push(chunk);
      if(bytes>=1024*1024){
        parts.push(new Blob(queue));
        queue.length=0;bytes=0;
      }
      // Audio delivery also works with a static screen or no camera. Never
      // render after hangup, including the final partial PCM block.
      if(active===job&&job.redraw&&document.visibilityState==='hidden')job.redraw(true);
    };
    if(worklet){
      try{
        node=new AudioWorkletNode(ctx,'astra-pcm',{numberOfInputs:1,numberOfOutputs:1,processorOptions:{video:job.wantsVideo},
          outputChannelCount:[1],channelCount:1,channelCountMode:'explicit'});
        node.port.onmessage=e=>e.data===null?done?.():collect(e.data);
        node.onprocessorerror=()=>{if(active===job)void stop('录音引擎中断，已保留录到的部分。');};
      }catch{node=null;}
    }
    if(!node){
      if(!ctx.createScriptProcessor){silent.disconnect();throw Error('no pcm');}
      node=ctx.createScriptProcessor(2048,1,1);
      node.onaudioprocess=e=>{
        const f=e.inputBuffer.getChannelData(0),chunk=new Int16Array(f.length);
        for(let i=0;i<f.length;i++)chunk[i]=Math.round(Math.min(1,Math.max(-1,f[i]))*32767);
        collect(chunk);
      };
    }
    output.connect(node);node.connect(silent);
    return async()=>{
      if(node.port){
        await new Promise(resolve=>{
          const timer=setTimeout(resolve,330);
          done=()=>{clearTimeout(timer);resolve();};
          try{node.port.postMessage('end');}catch{done();}
        });
        node.port.onmessage=null;node.port.close();node.onprocessorerror=null;
      }else node.onaudioprocess=null;
      node.disconnect();silent.disconnect();
      if(queue.length)parts.push(new Blob(queue));
      const audio=samples?toWav(parts,samples,ctx.sampleRate):null;
      parts.length=queue.length=0;
      return {audio,loud,duration:Math.round(samples*1000/ctx.sampleRate)};
    };
  }
  function attach(job,node){
    if(!node||node===job.node)return;
    // Disconnect this branch only. Other connections are the earpiece and meter.
    if(job.node)try{job.node.disconnect(job.bot);}catch{}
    job.node=node;node.connect(job.bot);
  }
  function mix(job,s){
    const ctx=job.ctx;
    const mic=job.mic=ctx.createGain(),bot=job.bot=ctx.createGain();
    const input=job.input=ctx.createMediaStreamSource(s.localStream);
    const output=job.output=ctx.createDynamicsCompressor();
    output.channelCountMode='explicit';output.channelCount=1;
    output.threshold.value=-9;output.knee.value=6;output.ratio.value=4;
    output.attack.value=.004;output.release.value=.18;
    input.connect(mic);mic.gain.value=s.muted?0:1.12;mic.connect(output);
    bot.gain.value=.9;bot.connect(output);
    if(s.hybrid)attach(job,s.localAudio);
    else if(s.remote?.getAudioTracks().length)attach(job,ctx.createMediaStreamSource(s.remote));
    const meter=job.meter=ctx.createAnalyser();meter.fftSize=512;
    output.connect(meter);
    const wave=new Float32Array(meter.fftSize);
    job.level=()=>{
      meter.getFloatTimeDomainData(wave);
      let sum=0;for(const x of wave)sum+=x*x;
      return Math.min(1,Math.sqrt(sum/wave.length)*8);
    };
  }
  function unmix(job){
    if(job.node)try{job.node.disconnect(job.bot);}catch{}
    for(const n of [job.input,job.mic,job.bot,job.output,job.meter])try{n?.disconnect();}catch{}
    job.node=null;
  }
  // A hidden tab may pause its <video> or throttle the drawing timer. Read
  // only the track already selected for this call. Retain at most one frame
  // and close it on any change of source, visibility or recording state.
  function followTrack(job){
    job.unfollow?.();
    if(document.visibilityState!=='hidden')return;
    const {track,sharing}=read();
    if(!sharing||!track||!window.MediaStreamTrackProcessor)return;
    let reader,clone;
    try{
      clone=track.clone();
      const source=new window.MediaStreamTrackProcessor({track:clone,maxBufferSize:1});
      reader=source.readable.getReader();
    }catch{clone?.stop();return;} // Regular canvas rendering is still available.
    const release=job.unfollow=()=>{
      if(job.unfollow!==release)return;
      job.unfollow=null;
      job.frame?.close();job.frame=null;
      reader.cancel().catch(()=>{});clone.stop();
    };
    void (async()=>{
      try{
        while(job.unfollow===release){
          const {value,done}=await reader.read();
          if(done)break;
          const now=read();
          if(job.unfollow!==release||document.visibilityState!=='hidden'||!now.sharing||now.track!==track){
            value.close();break;
          }
          job.frame?.close();job.frame=value;
          job.redraw?.(true);
        }
      }catch{}finally{release();}
    })();
  }
  function video(job){
    const {ctx,output}=job;
    const film=window.AstraCallFilm({avatar:el('avatar'),preview:el('preview'),desktop:job.desktop,
      state:()=>{
        const s=read();
        const showing=s.sharing&&!el('viewfinder').hidden;
        return {sharing:showing,frame:showing?job.frame:null,dragon:s.actor?.film()??null,
          elapsed:(performance.now()-job.at)/1000,clock:el('clockText').textContent,muted:s.muted,level:job.level(),
          caption:s.captions&&!el('captions').hidden?s.liveCaption?.()||'':''};
      }});
    let sink,recorder,closed=false,stopped=false,complete;
    const chunks=[];
    const end=new Promise(r=>complete=r);
    function cleanup(){
      if(closed)return;
      closed=true;
      job.unfollow?.();
      job.redraw=null;
      film.close();
      if(sink){
        try{output.disconnect(sink);}catch{}
        for(const tr of sink.stream.getTracks())tr.stop();
      }
    }
    function fail(){
      if(closed)return;
      job.lostVideo=true;
      try{if(recorder?.state==='recording')recorder.stop();}catch{}
      // A final dataavailable can follow an error. Keep the chunks we
      // received and keep recording the independent audio track.
      cleanup();
      if(active===job)notify('视频中断，仍在录制双方声音');
    }
    try{
      sink=ctx.createMediaStreamDestination();output.connect(sink);
      const stream=new MediaStream([film.track,...sink.stream.getAudioTracks()]);
      const avc=job.desktop?'avc1.42E028':'avc1.42E01F';
      for(const type of ['video/mp4;codecs='+avc+',mp4a.40.2','video/mp4','video/webm;codecs=vp8,opus','video/webm','']){
        if(type&&MediaRecorder.isTypeSupported&&!MediaRecorder.isTypeSupported(type))continue;
        try{
          const options=type?{mimeType:type,videoBitsPerSecond:job.desktop?3400000:2300000,audioBitsPerSecond:128000}:{};
          // Shorter keyframe spacing keeps seeks responsive on longer takes.
          if(type.includes('codecs='))options.videoKeyFrameIntervalDuration=1000;
          const candidate=new MediaRecorder(stream,options);
          candidate.ondataavailable=e=>{if(e.data?.size)chunks.push(e.data);};
          candidate.onstop=()=>{if(!stopped)fail();complete();};
          candidate.onerror=fail;
          candidate.start(1000);
          recorder=candidate;break;
        }catch{}
      }
      if(!recorder)throw Error('video');
      film.start(fail);
      job.redraw=paced=>{try{film.redraw?.(paced);}catch{fail();}};
    }catch(e){fail();throw e;}
    return async()=>{
      stopped=true;
      job.unfollow?.();
      let timeout;
      try{
        if(recorder.state!=='inactive')recorder.stop();
        await Promise.race([end,new Promise(r=>timeout=setTimeout(()=>{job.lostVideo=true;r();},4300))]);
      }catch{job.lostVideo=true;}
      finally{
        clearTimeout(timeout);
        recorder.ondataavailable=recorder.onstop=recorder.onerror=null;
        cleanup();
      }
      if(!chunks.length)return null;
      const type=(chunks[0].type||recorder.mimeType||'video/mp4').split(';')[0].toLowerCase();
      const original=new Blob(chunks,{type});
      chunks.length=0;
      if(type!=='video/mp4'||job.lostVideo)return original;
      try{return await window.AstraSeekableMp4(original);}
      catch{job.unindexed=true;return original;}
    };
  }

  function save(job,audio,film,reason){
    const t=new Date(),id=++seq;
    const base='Astra-'+t.getFullYear()+pad(t.getMonth()+1)+pad(t.getDate())+'-'+pad(t.getHours())+pad(t.getMinutes())+pad(t.getSeconds())+'-'+id;
    const take={id,duration:audio?.duration||job.duration,video:null,audio:null,note:''};
    const notes=[];
    if(reason)notes.push(reason);
    if(film?.size>0){
      const ext=film.type.includes('webm')?'webm':'mp4';
      take.video=new File([film],base+'.'+ext,{type:film.type});
      if(job.lostVideo)notes.push('视频中断，文件可能不完整。请同时保存独立音频。');
      else if(job.unindexed)notes.push('已保留原视频。部分播放器可能无法拖动进度条。');
    }else if(job.wantsVideo)notes.push('视频未能录成，请保存独立音频。');
    if(audio?.audio?.size>44){
      take.audio=new File([audio.audio],base+'.wav',{type:'audio/wav'});
      if(!audio.loud)notes.push('没有检测到明显声音，请先试听。');
      else if(Math.abs(job.duration-audio.duration)>1400)notes.push('音频可能有中断，请先试听。');
    }else notes.push('没有生成独立音频。');
    if(!take.audio&&!take.video)return false;
    take.note=notes.join('');takes.unshift(take);return true;
  }
  function stop(reason=''){
    if(starting){starting.cancelled=true;starting=null;update();}
    if(stopping||!active)return stopping;
    const job=active;active=null;clearInterval(job.timer);mark(false);
    job.duration=performance.now()-job.at;
    stopping=(async()=>{
      const pendingVideo=job.stopVideo?.().catch(()=>null);
      const pendingAudio=job.stopAudio().catch(()=>null);
      unmix(job);
      const [audio,film]=await Promise.all([pendingAudio,pendingVideo]);
      return save(job,audio,film,reason);
    })().catch(()=>false).then(saved=>{
      stopping=null;
      if(saved)openSheet(onCall()?'录好了。关闭面板就能继续聊。':'录好了，离开本页前记得保存。',true);
      else openSheet('没能保存这段录制。请稍后再试，已有片段不受影响。');
      update();
    });
    update();
    return stopping;
  }
  async function begin(wantsVideo,automatic=false){
    if(active||starting||stopping||!onCall()||document.visibilityState!=='visible')return;
    const {ctx}=read();
    const unable=automatic?notify:openSheet;
    if(!ctx)return unable('当前浏览器无法录音，请换系统浏览器。');
    const ticket=starting={};dismiss();update();
    try{
      if(ctx.state!=='running')await ctx.resume();
      // A fast native connection can beat the worklet download by a few ms.
      // Allow at most one short frame before falling back to main-thread PCM.
      if(automatic&&ctx.createScriptProcessor&&!readyModules.has(ctx)&&modules.has(ctx))
        await Promise.race([modules.get(ctx),new Promise(resolve=>setTimeout(resolve,30))]);
      const worklet=readyModules.has(ctx)||(!(automatic&&ctx.createScriptProcessor)&&await support(ctx));
      const s=read();
      if(ticket.cancelled||starting!==ticket||!onCall()||ctx!==s.ctx||document.visibilityState!=='visible')return;
      if(ctx.state!=='running'||!s.localStream?.getAudioTracks().some(t=>t.readyState==='live'))throw Error('input');
      const job={ctx,wantsVideo,at:performance.now(),desktop:desktop(),resumeUntil:0};
      try{
        mix(job,s);job.stopAudio=pcm(job,worklet);
      }catch(e){unmix(job);throw e;}
      active=job;
      if(wantsVideo){
        try{job.stopVideo=video(job);}
        catch{job.lostVideo=true;notify('录不了画面，已开始录制双方声音');}
      }
      if(automatic&&!job.lostVideo)notify(wantsVideo?'已开始录制通话视频':'已开始录制双方声音');
      mark(!wantsVideo||job.lostVideo);
      job.timer=setInterval(()=>{
        if(active!==job)return;
        // A mobile browser may temporarily interrupt Web Audio while hidden.
        // Keep the take open and give the same context time to resume on return.
        const interrupted=job.ctx.state==='interrupted'||job.ctx.state==='suspended';
        if(job.ctx.state==='closed'||interrupted&&document.visibilityState==='visible'&&performance.now()>=job.resumeUntil)
          return void stop('设备音频中断，已自动停止录制。');
        update();
      },300);
    }catch{if(!ticket.cancelled)unable('录音未能启动。请保持通话在前台，允许麦克风后再试。');}
    finally{if(starting===ticket)starting=null;update();}
  }
  main.onclick=()=>{
    if(active){void stop();return;}
    if(starting||stopping)return;
    openSheet();
  };
  videoButton.onclick=()=>void begin(true);
  audioButton.onclick=()=>void begin(false);
  return {
    update,
    videoPossible,
    prepare(ctx){if(ctx)void support(ctx).catch(()=>{});},
    skipped(){notify('这次没有自动录制，需要时请点「录制」');},
    startOnAnswer(type){
      if(type!=='video'&&type!=='audio')return;
      void begin(type==='video',true);
    },
    tap(node){if(active)try{attach(active,node);}catch{void stop('没能接入 Astra 的声音。');}},
    remote(stream){if(active)try{attach(active,active.ctx.createMediaStreamSource(stream));}catch{void stop('没能接入 Astra 的声音。');}},
    mute(muted){if(active)active.mic.gain.value=muted?0:1.12;},
    sourceChanged(){
      if(active?.redraw){followTrack(active);active.redraw();}
    },
    visible(){
      if(!active)return;
      active.resumeUntil=performance.now()+2000;
      active.unfollow?.();active.redraw?.();
    },
    hidden(){
      // A background page can only continue an already-running recording.
      if(starting)void stop();
      else if(active?.redraw){followTrack(active);active.redraw();}
    },
    end(){
      if(!active&&!stopping&&!modal.hidden)queueMicrotask(()=>{
        if(takes.length)openSheet('通话已结束，记得保存喜欢的片段。',true);else dismiss();
      });
      return stop();
    }
  };
};
