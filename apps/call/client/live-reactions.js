'use strict';
// A face is a bounded stream of animation cues. No raw transcript is retained
// in a cue, returned to the model, logged, or used to operate the call UI.
(()=>{
  const input='session.input_transcript.delta',output='session.output_transcript.delta';
  const decisionWait=350,auxWait=750;
  const expressions=['neutral','happy','tender','smug','shy','annoyed','amused','concerned','surprised'];
  const gestures=['none','tilt','look_away','lean','nod','shake'];
  const strengths={low:.48,medium:.77,high:1};
  const idOK=id=>typeof id==='string'&&id.length>0&&id.length<=160;
  const cue=(expression,gesture='none',power=.68)=>({expression,gesture,power});
  function choice(value,allowed){
    const {expression,gesture,intensity}=value??{};
    if(allowed?.expression.has(expression)&&allowed.gesture.has(gesture)&&
      typeof intensity==='string'&&Object.hasOwn(strengths,intensity))
      return cue(expression==='rest'?'neutral':expression,gesture==='rest'?'none':gesture,strengths[intensity]);
  }
  function unpack(event,allowed){
    const answers=event?.decision?.answers;
    if(!allowed||event?.type!=='decision.completed'||!Array.isArray(answers)||answers.length>8)return;
    const read=name=>{
      const a=answers.find(x=>x?.type==='choice'&&x.name===name);
      return typeof a?.choice==='string'?a.choice:'';
    };
    return choice({expression:read('expression'),gesture:read('gesture'),intensity:read('intensity')},allowed);
  }
  function local(text,hearing,tone){
    if(/难过|难受|生病|委屈|别怕|心疼|好累|糟了|つらい|苦し|悲し|心配|痛い|疲れ|lost my|hurt|exhausted/i.test(text))return cue('concerned','lean');
    if(/真漂亮|可爱|你(?:真|很|太|挺|这么|那么)?好看|好喜欢你|喜欢我|好乖|脸红|害羞|かわいい|可愛い|照れ|恥ずかし|cute|beautiful/i.test(text))return cue('shy','look_away',.88);
    if(/哈哈|笑死|好笑|有意思|笑了|ふふ|あはは|面白|笑っ|haha|funny/i.test(text))return cue('amused','tilt',.82);
    if(/笨蛋|坏蛋|过分|才没有|不许|バカ|ひどい|もうっ/i.test(text))return cue('annoyed','shake');
    if(/我赢|厉害吧|当然|本龙|哼|私の勝ち|でしょ|さすが/.test(text)||tone==='tease')return cue('smug','tilt');
    if(/晚安|好梦|没事|抱抱|陪你|我在呢|别担心|大丈夫|おやすみ|そばに|good night/i.test(text)||tone==='soft')return cue('tender','nod');
    if(/居然|真的假的|真的嘛|吓|まさか|えっ|本当に|wow|what\?!/i.test(text))return cue('surprised','lean');
    if(/谢谢|开心|太好|恭喜|成功|好耶|太棒|早安|你好|やった|嬉し|ありがと|おはよ|great|thank/i.test(text)||tone==='bright')return cue('happy','nod');
    if(/[？?]/.test(text))return cue('neutral','tilt',.57);
    if(!hearing&&tone==='warm')return cue('tender','none',.44);
  }
  function bounded(map,key,value,max){
    if(map.size>=max)map.delete(map.keys().next().value);
    map.set(key,value);
  }

  window.AstraReactions=function({now=()=>performance.now(),specials=[],bindings}={}){
    const motions=gestures.concat(['tail_wag','spread_wings','bristle'].filter(id=>Array.isArray(specials)&&specials.includes(id)));
    const base={expression:new Set(expressions),gesture:new Set(motions)};
    const allowed=new Map();
    let replyOptions,relaySource,activeClip;
    const pendingClips=new Map(),relaySides=new Set();
    function optionsFor(options){
      if(!Array.isArray(options?.expression)||!Array.isArray(options?.gesture))return;
      const keys=(name,pattern,map)=>new Set(options[name].slice(0,255).filter(k=>
        base[name].has(k)||k==='rest'||typeof k==='string'&&pattern.test(k)&&Object.hasOwn(map??{},k)));
      return {expression:keys('expression',/^face_[1-9]\d{0,2}$/,bindings?.expressions),
        gesture:keys('gesture',/^move_[1-9]\d{0,2}$/,bindings?.gestures)};
    }
    function enable(value,ids,replyIds){
      live=value===true;
      pendingClips.clear();relaySides.clear();relaySource=activeClip=null;
      replyOptions=live?undefined:optionsFor(replyIds);
      allowed.clear();
      if(!live)return;
      for(const side of [input,output]){
        const options=ids?optionsFor(ids[side]):base;
        if(options)allowed.set(side,options);
      }
    }
    const sources=new Map(),early=new Map(),latest=new Map(),tails=new Map();
    const waiting=new Map(),lastLocal=new Map();
    let live=false,serial=0,visible=null,gesture=null,lastMotion=-Infinity,lastGesture='',lastReply;
    let heard=-Infinity,speaking=-Infinity,thinking=-Infinity,spokenIds=null,clipFallback=null;
    function show(value,side,origin,at){
      if(!value)return;
      if(side===input&&(spokenIds||at-speaking<240))return;
      if(origin==='local'&&(allowed.has(side)||replyOptions)){
        const options=allowed.get(side)??replyOptions;
        value=cue(options.expression.has(value.expression)?value.expression:'neutral',
          options.gesture.has(value.gesture)?value.gesture:'none',value.power);
      }
      // A fresh online decision can correct a timeout, including back to
      // neutral. Keep smoothing between successive online expressions.
      if(visible&&visible.expression!=='neutral'&&!(visible.origin==='local'&&origin==='live')){
        const age=at-visible.at,same=visible.expression===value.expression;
        if(visible.origin==='live'&&age<1100&&origin!=='live'&&side===visible.side)return;
        if(value.expression==='neutral'&&age<1050&&value.gesture==='none')return;
        if(!same&&age<420&&side===visible.side&&!value.expression.startsWith('face_')&&!value.gesture.startsWith('move_'))return;
      }
      visible={...value,origin,side,at};
      if(origin==='live'&&gesture?.origin==='local'&&gesture.side===side&&at-gesture.at<1280){
        if(gesture.name===value.gesture){gesture.origin='live';gesture.power=value.power;return;}
        // A corrected fallback must not spend the next real gesture's cooldown.
        lastMotion=gesture.priorAt;lastGesture=gesture.priorName;gesture=null;
      }
      if(value.gesture!=='none'&&at-lastMotion>(lastGesture===value.gesture?4700:1550)){
        gesture={name:value.gesture,power:value.power,side,origin,at,priorAt:lastMotion,priorName:lastGesture};
        lastMotion=at;lastGesture=value.gesture;
      }
    }
    function current(source,at){
      if(source.relay&&source!==relaySource)return false;
      const newer=latest.get(source.side);
      if(newer&&(newer.ms>source.ms||newer.ms===source.ms&&newer.order>source.order))return false;
      if(source.queued)return spokenIds?.has(source.id);
      return at-source.at<=2100&&!(source.side===output&&heard>source.at+350&&at-speaking>300);
    }
    // Keep a short suffix for split words. Do not run the local classifier
    // until the matching decision fails or its grace period actually expires.
    function fallback(source,at){
      const part=waiting.get(source);
      if(!part)return;
      waiting.delete(source);
      if(at-source.at>=Math.max(1000,(source.wait??0)+300)||!current(source,at))return;
      const side=source.side,hearing=side===input,prev=lastLocal.get(side);
      if(latest.get(hearing?output:input)?.order>source.order)return;
      let hint=local(part.text,hearing);
      if(!hint&&part.prefix){
        const joined=local(part.prefix+part.text,hearing);
        if(joined&&joined.expression!==local(part.prefix,hearing)?.expression)hint=joined;
      }
      if(!hint&&part.nod)hint=cue('neutral','nod',.33);
      lastLocal.set(side,{at:source.at,expression:hint?.expression});
      if(!hint||prev&&prev.expression===hint.expression&&source.at-prev.at<900)return;
      latest.set(side,source);
      show(hint,side,'local',at);
    }
    function fallbackClip(at){
      if(!clipFallback)return;
      const {start,text,tone}=clipFallback;
      if(activeClip&&at-start<auxWait)return;
      // Time spent synthesizing the clip already counts. A delayed transcript
      // can still arrive via WebRTC after playback starts on the local channel.
      if(live&&at-start<decisionWait){
        for(const id of spokenIds){
          const src=sources.get(id);
          if(!src||src.queued&&!src.failed&&at-src.at<decisionWait)return;
        }
      }
      clipFallback=null;
      if(at-start>=1000)return;
      const hint=local(text,false,tone);
      if(hint&&visible?.side===output)visible=null;
      show(hint,output,'local',at);
    }
    function accept(source,choice,at){
      if(source.choice||at-source.at>3500)return;
      if(!choice){
        source.failed=true;
        if(!source.queued)fallback(source,at);
        else if(spokenIds?.has(source.id))fallbackClip(at);
        return;
      }
      source.choice=choice;
      // Local TTS can batch the actual line with a trailing punctuation
      // delta. Its neutral result must not displace the reaction to the words.
      source.filler=source.punctuation&&choice.expression==='neutral'&&choice.gesture==='none';
      waiting.delete(source);
      // Compare source time, not completion time. Simultaneous input and
      // output have independent timelines. A rejected stale cue never fires.
      if(!current(source,at))return;
      if(source.filler&&visible?.side===output&&visible.origin==='live')return;
      if(source.queued&&clipFallback){
        clipFallback=null;
        if(visible?.side===output)visible=null;
      }
      if(!source.filler)latest.set(source.side,source);
      show(choice,source.side,'live',at);
    }
    function event(e,route='native'){
      if(!e||typeof e!=='object')return;
      const at=now();
      if(e.type==='decision.event'){
        if(!live||![input,output].includes(e.source_event_type)||!idOK(e.source_event_id))return;
        const choice=unpack(e.event,allowed.get(e.source_event_type));
        if(!choice&&e.event?.type!=='decision.failed')return;
        const src=sources.get(e.source_event_id);
        if(src){
          if(src.side===e.source_event_type)accept(src,choice,at);
        }else if(choice||!early.has(e.source_event_id)){
          bounded(early,e.source_event_id,{choice,at,side:e.source_event_type},16);
        }
        return;
      }
      const side=e.type,hearing=side===input,queued=side===output&&route==='tts';
      if(!hearing&&(side!==output||route==='deep'))return;
      if(typeof e.delta!=='string'||!e.delta||e.delta.length>1800)return;
      const id=idOK(e.event_id)?e.event_id:null;
      if(id&&sources.has(id))return;
      const src={side,id,at,queued,punctuation:queued&&/^[\s\p{P}]+$/u.test(e.delta),
        ms:Number.isFinite(e.end_ms)?e.end_ms:at,order:++serial};
      const tracked=live&&id;
      if(tracked)bounded(sources,id,src,128);
      let nod=false;
      if(hearing&&/[\p{L}\p{N}]/u.test(e.delta)&&!spokenIds&&at-speaking>320){
        nod=at-heard>2200&&at-lastMotion>3600;
        heard=at;thinking=-Infinity;
      }
      if(!queued){
        const prev=tails.get(side);
        const prefix=prev&&at-prev.at<900?prev.text:'';
        tails.set(side,{at,text:(prefix+e.delta).slice(-10)});
        if(e.delta.trim()){
          if(replyOptions){
            // The server uses settled speech, not each partial transcript.
            if(!/[\p{L}\p{N}]/u.test(e.delta))return;
            waiting.delete(relaySource);
            src.relay=true;relaySource=src;relaySides.add(side);
            // Subscription streams can pause briefly before a sentence ends.
            src.wait=route==='deep'||/[。！？?!]$/u.test(e.delta.trim())?auxWait:1250;
          }
          bounded(waiting,src,{prefix,text:e.delta.slice(-42),nod},32);
          if(!tracked&&!src.relay)fallback(src,at);
        }
      }
      const held=early.get(id);
      if(held&&live){
        early.delete(id);
        if(at-held.at<1200&&held.side===side)accept(src,held.choice,at);
      }
    }
    function applyReply(reply,at){
      activeClip=null;
      if(!reply)return fallbackClip(at);
      clipFallback=visible=null;
      // An earlier listening nod must not block this clip's gesture. A
      // matching fallback, however, should finish rather than start again.
      if(gesture?.side===output&&gesture.origin==='local'&&gesture.name===reply.gesture&&at-gesture.at<1280){
        gesture.origin='reply';gesture.power=reply.power;
        lastReply=gesture;
      }else gesture=null;
      lastMotion=lastReply?.at??-Infinity;lastGesture=lastReply?.name??'';
      show(reply,output,'reply',at);
      if(gesture)lastReply=gesture;
    }
    function auxiliary(m){
      if(!replyOptions||!m||!['input','output'].includes(m.side))return;
      const at=now(),reply=choice(m.reaction,replyOptions);
      if(m.side==='output'&&idOK(m.id)){
        // An encrypted cue can arrive either side of synthesis and decode.
        if(m.ageMs>6000)return;
        if(activeClip?.id===m.id){
          if(at-activeClip.at<=2100)applyReply(reply,at);
        }else if(!pendingClips.has(m.id))bounded(pendingClips,m.id,{reply,at:at-(m.ageMs??0)},12);
        return;
      }
      // Native speech and listening use the most recent transcript only.
      // Never revive an old reaction after the other speaker has taken over.
      const source=relaySource,side=m.side==='input'?input:output;
      if(m.id!==''||m.ageMs>2100||spokenIds)return;
      // A subscription may deliver transcripts to the host only. Once this
      // side has browser transcripts, always require a matching fresh one.
      if(!source||at-source.at>2100){
        if(!relaySides.has(side)&&m.ageMs<=2100)show(reply,side,'live',at);
        return;
      }
      if(source.side!==side||m.ageMs>at-source.at+700)return;
      accept(source,reply,at);
    }
    function start(m){
      const at=now();
      thinking=-Infinity;speaking=at;clipFallback=null;
      waiting.delete(relaySource);relaySource=activeClip=null;
      spokenIds=new Set(Array.isArray(m?.cues)?m.cues.slice(-24).filter(idOK):[]);
      if(replyOptions&&m.aux!==false&&idOK(m.id)){
        const pending=pendingClips.get(m.id);
        pendingClips.delete(m.id);
        if(pending?.reply&&at-pending.at<6000)return applyReply(pending.reply,at);
        if(!pending)activeClip={id:m.id,at};
      }
      let best,padding,voiced;
      for(const id of spokenIds){
        const src=sources.get(id);
        if(!src?.queued||!src.choice||at-src.at>=30000)continue;
        if(id===m?.toneCue&&!src.filler)voiced=src.choice;
        if(src.filler)padding=src;
        else if(!best||best.order<src.order)best=src;
      }
      best??=padding;
      // A fresh audio clip owns its first expression, even when two short
      // replies are closer together than the per-fragment smoothing window.
      if(best){
        if(visible?.side===output)visible=null;
        if(!best.filler)latest.set(output,best);
        // Start with the same expressive beat that colored this clip.
        // Keep the latest motion and allow a newer custom face to win.
        const sameBeat=voiced&&voiced.expression!=='neutral'&&expressions.includes(voiced.expression)&&
          expressions.includes(best.choice.expression)&&(best.choice.expression==='neutral'||voiced.power>best.choice.power);
        show(sameBeat?{...voiced,gesture:best.choice.gesture}:best.choice,output,'live',at);
      }else{
        clipFallback={start:at,text:typeof m?.zh==='string'?m.zh.slice(0,240):'',tone:m?.tone};
        fallbackClip(at);
      }
    }
    function phase(type){
      const at=now();
      if(type==='listening'){
        // Subscription input may already have arrived over WebRTC before
        // this playback cancellation arrives over the local voice channel.
        pendingClips.clear();activeClip=null;
        if(relaySource?.side===output)relaySource=null;
        spokenIds=clipFallback=null;heard=at;speaking=thinking=-Infinity;
        if(visible?.side===output)visible=null;
        if(gesture?.side===output)gesture=null;
        for(const src of waiting.keys())if(src.side===output)waiting.delete(src);
        for(const [id,src] of sources)if(src.side===output)sources.delete(id);
        for(const [id,src] of early)if(src.side===output)early.delete(id);
        tails.delete(output);latest.delete(output);lastLocal.delete(output);
      }
      if(['thinking','rendering','frame'].includes(type))thinking=at;
      if(['idle','error','stop'].includes(type)){thinking=-Infinity;spokenIds=clipFallback=activeClip=null;}
    }
    function sample(voiced=false){
      const at=now();
      if(voiced){speaking=at;thinking=-Infinity;}
      for(const src of waiting.keys())if(at-src.at>=(src.wait??(live?decisionWait:0)))fallback(src,at);
      fallbackClip(at);
      for(const [side,suffix] of tails)if(at-suffix.at>950)tails.delete(side);
      if(visible&&at-visible.at>3800)visible=null;
      if(gesture&&at-gesture.at>1280)gesture=null;
      const talking=at-speaking<235,listen=!talking&&at-heard<1040;
      const think=!talking&&!listen&&(at-thinking<4000||at-heard>=1040&&at-heard<2260&&heard>speaking);
      const power=visible?visible.power*Math.min(1,(3800-(at-visible.at))/1300):0;
      return {expression:visible?.expression??'neutral',origin:visible?.origin??'idle',power,
        gesture:gesture?.name??'none',progress:gesture?(at-gesture.at)/1280:0,strength:gesture?.power??0,
        listen,think,talking};
    }
    return {event,start,phase,sample,enable,auxiliary,clear(){
      allowed.clear();sources.clear();early.clear();latest.clear();tails.clear();lastLocal.clear();waiting.clear();
      pendingClips.clear();relaySides.clear();relaySource=activeClip=null;
      visible=gesture=spokenIds=clipFallback=null;
      lastMotion=heard=speaking=thinking=-Infinity;lastGesture='';live=false;replyOptions=lastReply=undefined;
    }};
  };
})();
