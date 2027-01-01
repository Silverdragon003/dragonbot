// The converter accepts reflected assistant audio only, in 40 ms mono
// frames at 24 kHz. The output is interleaved with captions at 48 kHz.
import {Buffer} from 'node:buffer';
import {sessionBudget} from './call-options.mjs';
import {sensitive} from '../memory/memory.mjs';
import {captionSideLimit,createCaptionContext} from './caption-context.mjs';

const bytesPerMs=48,frameBytes=bytesPerMs*40;
export function reflectedAudio(feed,{tailMs=94,original=false}={}){
  let high=-1,tail,closed=false,reset=true,remainder=Buffer.alloc(0);
  function write(raw){
    const chunk=remainder.length?Buffer.concat([remainder,raw]):raw;
    let i=0;
    while(i+frameBytes<=chunk.length){
      const end=i+frameBytes;
      if(!feed(chunk.subarray(i,end),reset,false,original)){close();return}
      reset=false;i=end;
    }
    remainder=chunk.subarray(i);
  }
  function finishSource(){
    if(!reset&&!original&&!closed){
      // Only the converter needs a guard to release its last 80 ms of speech.
      const silence=Buffer.alloc(frameBytes);
      if(!feed(silence,false,false,false)||!feed(silence,false,true,false))close();
    }
    reset=true;
  }
  function drain(){
    clearTimeout(tail);
    if(closed)return;
    if(remainder.length)write(Buffer.alloc(frameBytes-remainder.length));
    finishSource();
  }
  function setOriginal(value){
    if(closed||typeof value!=='boolean'||value===original)return;
    // Finish at the last whole frame. Carry partial samples across the
    // switch without a gap, and keep the Live replay watermark intact.
    finishSource();
    original=value;
  }
  function close(){closed=true;clearTimeout(tail);remainder=Buffer.alloc(0)}
  function audio(e){
    if(closed||typeof e?.delta!=='string'||!e.delta.length||e.delta.length>128000)return;
    let raw=Buffer.from(e.delta,'base64');
    if(!raw.length||raw.length%2)return;
    const start=e.start_ms,end=e.end_ms;
    // The sideband may replay the last three seconds when it reconnects.
    // Audio doesn't have an event ID. Deduplicate by its own timeline.
    if(Number.isFinite(start)&&Number.isFinite(end)&&start>=0&&end>start){
      if(end<=high)return;
      if(high>=0){
        const gap=Math.round((start-high)*24);
        if(gap<0)raw=raw.subarray(Math.min(-2*gap,raw.length));
        if(gap>0&&(!reset||remainder.length)){
          if(gap<=2880)write(Buffer.alloc(gap*2));
          // Live may skip a timestamp while delivering adjacent full blocks.
          // A single skipped range should not reset the speaker mid-vowel.
          else if(gap>raw.length/2)drain();
        }
      }
      high=end;
    }
    if(!raw.length||closed)return;
    const ms=raw.length/bytesPerMs;
    // Live normally sends a continuous stream of 200 ms packets, even in
    // silence. Keep the filter state through network jitter. Skip only entire
    // digital-zero blocks, never quiet breaths or low-energy consonants.
    if(ms>=120&&!raw.some(Boolean)){drain();return true}
    write(raw);
    if(closed)return;
    clearTimeout(tail);
    tail=setTimeout(drain,Math.max(tailMs,ms>=100?Math.min(1200,ms*4.5):ms+48));tail.unref();
    return true;
  }
  return {audio,drain,setOriginal,close};
}

// Decide per phrase, never from the voice or an earlier turn. Han-only
// fragments stay verbatim. Kana, Hangul and other scripts need translation,
// while a name or an acronym inside Chinese normally doesn't.
function needsTranslation(text){
  if(!/\p{Script=Han}/u.test(text))return /\p{L}/u.test(text);
  if(/\p{L}/u.test(text.replace(/[\p{Script=Han}\p{Script=Bopomofo}\p{Script=Latin}]/gu,'')))return true;
  // Look for a phrase ("Good morning"), not unrelated terms separated
  // by Chinese words ("用 python 处理 wav") or a label like Audio Live.
  return /\p{Script=Latin}\s+\p{Ll}/u.test(text);
}

// Translation runs separately from conversion. A late subtitle cannot delay
// sound, replace a newer turn, or retransmit a replayed speech fragment.
export function liveSubtitles({send,translate,signal,settle=1450,duration}){
  const maxCaptions=sessionBudget(300,duration);
  const captions=createCaptionContext();
  let turn,caller='',callerStart=Infinity;
  let group=0,pending='',last=-1,lastUser=-1,timer,minute=Date.now(),count=0,total=0;
  let rows=[],running=0,ended=false,segment=0;
  const ids=new Set();
  // Send a stable phrase ID so the call page can update translations in
  // place, even after a long reply has left the short translation window.
  function paint(row){
    if(ended||signal.aborted||!send)return;
    const text=row.zh||row.source;
    if(text)send({type:'subtitle',group,segment:row.id,text,revision:!!row.zh});
  }
  function flush(){
    clearTimeout(timer);
    const raw=pending.trim();pending='';
    if(ended||signal.aborted||!raw||!/\p{L}|\p{N}/u.test(raw))return;
    const row=rows.at(-1);
    if(!row||row.done)return;
    row.done=true;
    // Snapshot before dispatch. The next speaker may already have taken a
    // turn by the time a pending translator runs. Keep Chinese originals too.
    if(Date.now()-minute>60000){minute=Date.now();count=0}
    const receiver=send;
    const eligible=receiver&&translate&&running<3&&raw.length<=110&&!sensitive(raw)&&needsTranslation(raw)&&
      count<36&&total<maxCaptions;
    const context=eligible?captions.forTranslation(turn):null;
    captions.append(turn,raw);
    if(!eligible)return;
    count++;total++;running++;
    Promise.resolve().then(()=>ended||signal.aborted||send!==receiver?null:translate(raw,{
      signal,needJapanese:false,vcSubtitle:true,...context
    })).then(r=>{
      if(ended||signal.aborted||!rows.includes(row)||typeof r?.out!=='string'||!r.out.trim()||r.out.length>240||sensitive(r.out))return;
      row.zh=r.out.trim();paint(row);
    }).catch(()=>{}).finally(()=>running--);
  }
  function input(e){
    if(ended||signal.aborted||!Number.isFinite(e?.end_ms)||e.end_ms<lastUser||
       typeof e.delta!=='string'||!e.delta)return;
    const key=e.event_id?'in:'+e.event_id:null;
    if(key&&ids.has(key))return;
    if(key){ids.add(key);if(ids.size>1024)ids.delete(ids.values().next().value);}
    const speech=/[\p{L}\p{N}]/u.test(e.delta);
    if(speech&&(!caller||lastUser<=last||e.start_ms-lastUser>3200)){
      caller='';callerStart=Number.isFinite(e.start_ms)?e.start_ms:e.end_ms;
    }
    if(speech||caller){
      // Keep an over-limit sentinel. Never ship a truncated secret.
      if(caller.length<=captionSideLimit)caller+=e.delta.slice(0,captionSideLimit+1-caller.length);
    }
    if(speech)lastUser=e.end_ms;
  }
  function output(e){
    if(ended||signal.aborted||!Number.isFinite(e?.end_ms)||!Number.isFinite(e.start_ms)||e.end_ms<last-300||
       typeof e.delta!=='string'||!e.delta||e.delta.length>500)return;
    const key=e.event_id||[e.start_ms,e.end_ms,e.delta].join(':');
    if(ids.has(key))return;
    ids.add(key);if(ids.size>1024)ids.delete(ids.values().next().value);
    // Live can begin replying just before the caller's final syllable ends.
    // Only advance on an overlapping fragment that reaches that boundary.
    const followsCaller=lastUser>last&&(e.start_ms>=lastUser||e.start_ms-last>=700||
      (e.start_ms>=callerStart&&e.end_ms>=lastUser));
    if(last<0||e.start_ms-last>1700||followsCaller){
      clearTimeout(timer);pending='';rows=[];group++;
      turn=captions.begin(lastUser>last?caller:'');caller='';callerStart=Infinity;
    }
    last=Math.max(last,e.end_ms);
    if(!pending){
      rows.push({id:++segment,source:'',done:false});if(rows.length>3)rows.shift();
    }
    pending+=e.delta.replace(/[\r\n\t]/g,' ');
    rows.at(-1).source=pending;
    paint(rows.at(-1));clearTimeout(timer);
    // Live can stream "3." and "14" separately. Keep decimal points and
    // partial words together when preparing a translation in spaced scripts.
    const boundary=/[。！？!?]\s*$|[^\d]\.\s*$/u.test(pending);
    const long=pending.length>=80&&(/[\s,;:，、\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]$/u.test(pending)||pending.length>=104);
    if(boundary||long)flush();
    else timer=setTimeout(flush,/\d\.\s*$/.test(pending)?Math.min(settle,450):settle);
  }
  // Keep original turns across converter warm-up, disconnects and re-attachment.
  // Without a receiver, neither translate nor send any previous captions.
  function setSender(next){
    if(ended||send===next)return;
    send=undefined;
    if(pending)flush();
    if(rows.length){rows=[];group++;}
    send=next;
  }
  function close(){
    ended=true;clearTimeout(timer);rows=[];ids.clear();pending=caller='';turn=undefined;
    send=undefined;
    captions.close();signal.removeEventListener('abort',close);
  }
  if(signal.aborted)close();else signal.addEventListener('abort',close,{once:true});
  return {input,output,setSender,close};
}

// The relay handles authentication and wire details. The session owns the
// selected source and stops both audio and captions on failure or hangup.
export function conversionSession({voice,captions,signal,onFailure,original=false},relay){
  let ended=false,firstMedia=false,watch;
  const audio=reflectedAudio((pcm,reset,final,dry)=>voice.feed(pcm,reset,final,dry),{original});
  function send(packet){
    if(!ended&&!signal.aborted)relay.send(packet);
  }
  function stop(failed){
    if(ended)return;
    ended=true;clearTimeout(watch);captions.setSender(undefined);audio.close();
    signal.removeEventListener('abort',close);
    try{relay.close(failed);}finally{voice.close();}
  }
  const close=()=>stop(false);
  function fail(){
    if(ended||signal.aborted)return;
    stop(true);onFailure();
  }
  function start(){
    signal.addEventListener('abort',close,{once:true});
    captions.setSender(send);
    relay.listen({
      ready(){send({type:'ready',hz:48000,...(original?{original:true}:{})});},
      source(value){
        if(ended||typeof value!=='boolean')return;
        original=value;
        audio.setOriginal(original);
        send({type:'source',original});
      },
      fail
    });
    if(ended)return;
    voice.listen((pcm,dry)=>{
      firstMedia=true;clearTimeout(watch);
      send({type:'pcm',pcm,...(dry?{original:true}:{})});
    },fail);
  }
  if(signal.aborted)close();
  else try{start();}catch(error){stop(true);throw error;}
  return {audio:audio.audio,input(e){if(!ended)return captions.input(e);},
    output(e){
      if(ended)return;
      captions.output(e);
      if(!firstMedia&&!watch){watch=setTimeout(fail,6000);watch.unref();}
    },close};
}
