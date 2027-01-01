import {randomUUID} from 'node:crypto';
import {sessionBudget} from './call-options.mjs';
import {voiceFeed,mandarinLine,speechIssue,streamPcm,phraseBoundary} from './live-hybrid.mjs';
import {networkFailure} from '../subscription/network.mjs';
import {speechGate,waitForTranslation} from './live-interruption.mjs';
import {createPlayback,speechSegment} from './live-playback.mjs';
import {bindVoice,renderSpeech,voiceCapabilities} from './voice-contract.mjs';
import {createCaptionContext} from './caption-context.mjs';
import {sensitive,restorable} from '../memory/memory.mjs';

const textOK=(s,max)=>typeof s==='string'&&s.trim().length&&s.length<=max&&
  !/[\x00-\x1f<>\[\]\\]|https?:|trycloudflare\.com|data:(?:image|audio)/i.test(s)&&!sensitive(s);
const paired=p=>textOK(p.user,1350)&&textOK(p.assistant,9200)&&restorable(p,'call');
const kana=/[ぁ-んァ-ヿ]/u;
const spoken=/[\p{L}\p{N}]/u;
const finalMark=/[。！？!?]|[.](?=\s|$)/u;
const tone=s=>/[!！]/.test(s)?'bright':/ふふ|でしょ|だぞ|じゃん/.test(s)?'tease':
  /大丈夫|おやすみ|安心/.test(s)?'soft':'warm';

// Direct Live can start a clause before a matching expression arrives.
// Use a local reading of that clause only, without holding up the audio.
function mandarinTone(line){
  if(/别怕|别担心|没关系|辛苦了|抱抱|陪着你/.test(line))return 'soft';
  if(/晚安|好梦|嘘|小声|轻一点|睡吧/.test(line))return 'quiet';
  if(/嘿嘿|嘻嘻|哼哼|才没有|我可没|逗你的|骗你的/.test(line))return 'tease';
  return /[!！]|太好啦|哇塞/.test(line)?'bright':'warm';
}

// Reuse the already requested Live2D decisions for this phrase. The audio
// worker only receives one of its established styles, never a rule name,
// visual cue, or arbitrary string from a model.
const deliveryStyles={
  neutral:'warm',happy:'bright',amused:'tease',smug:'tease',shy:'quiet',
  concerned:'soft',annoyed:'tease',surprised:'bright',tender:'warm'
};
function phraseDelivery(){
  const choices=new Map();
  function decision(e,allowed){
    const id=e?.source_event_id,answers=e?.event?.decision?.answers;
    if(e?.type!=='decision.event'||e.source_event_type!=='session.output_transcript.delta'||
        e.event?.type!=='decision.completed'||typeof id!=='string'||!id||id.length>160||
        choices.has(id)||!Array.isArray(answers)||answers.length>8)return;
    const read=name=>answers.find(a=>a?.type==='choice'&&a.name===name)?.choice;
    const expression=read('expression'),gesture=read('gesture'),intensity=read('intensity');
    if(!allowed?.expression?.includes(expression)||!allowed.gesture?.includes(gesture)||
        !['low','medium','high'].includes(intensity))return;
    if(choices.size>=128)choices.delete(choices.keys().next().value);
    choices.set(id,{expression,intensity,at:performance.now()});
  }
  function select(ids){
    let best;
    const now=performance.now();
    for(const id of ids){
      const c=choices.get(id);
      if(!c||now-c.at>30000)continue;
      // A custom face has no implied vocal meaning. Never infer one
      // from its display name or the author's free-form trigger text.
      if(!Object.hasOwn(deliveryStyles,c.expression)){best=undefined;continue;}
      const {expression,intensity}=c;
      const rank=expression==='neutral'?0:intensity==='low'?1:intensity==='medium'?2:3;
      if(best&&rank<best.rank)continue;
      let style=deliveryStyles[expression];
      if(style==='bright'&&intensity==='low')style='warm';
      if(expression==='annoyed'&&intensity==='high')style='quiet';
      if(expression==='tender'&&intensity==='high')style='soft';
      best={id,rank,style};
    }
    return best;
  }
  return {decision,select,clear:()=>choices.clear()};
}

// Live both sees and answers. Its audio track stays silent on the phone.
// The sideband gives timed text fragments, with no "turn complete" marker.
// Keep the next sentence rendering while this one plays, but never replace
// a speech packet on the wire before the phone has acknowledged it.
export function liveJapanese(options){return liveConversation({...options,language:'ja'});}
export function liveConversation({voice,signal,translate,language='ja',streaming=false,remember=false,reactions=false,faces,settleMs=720,waitMs=9500,captionGrace=225,duration}){
  const maxSegments=sessionBudget(250,duration);
  if(!['ja','zh'].includes(language))throw new Error('unsupported language');
  voice=bindVoice(voice);
  const chinese=language==='zh';
  const tones=voiceCapabilities(voice).tones;
  const expressiveChinese=chinese&&tones.length>0;
  const delivery=reactions&&tones.length?phraseDelivery():null;
  const captions=chinese?null:createCaptionContext();
  let captionTurn,observer,assessed=false;
  const feed=voiceFeed(waitMs),seen=new Set(),history=[],queue=[],gate=speechGate(language);
  const playback=createPlayback(feed.publish,control);
  // Track fragment boundaries alongside the pending text. Local TTS can be
  // multiple utterances behind Live, including two phrases in one delta.
  const spans=[];
  let ended=false,started=false,latestInput=-1,lastOutput=-1;
  let request='',pending='',timer,rendering=null,shown=null,continuation=null;
  let epoch=new AbortController(),minute=Date.now(),count=0,total=0;
  function accept(e,side){
    if(ended||typeof e?.delta!=='string'||!e.delta||e.delta.length>1800||
       !Number.isFinite(e.start_ms)||!Number.isFinite(e.end_ms)||e.start_ms<0||e.end_ms<e.start_ms)return false;
    const id=side+':'+(e.event_id||[e.start_ms,e.end_ms,e.delta].join('/'));
    if(seen.has(id))return false;
    seen.add(id);
    if(seen.size>4096)seen.delete(seen.values().next().value);
    return true;
  }
  function stopPending(){
    clearTimeout(timer);playback.clear();
    delivery?.clear();
    captionTurn=undefined;
    epoch.abort();pending='';spans.length=queue.length=0;shown=null;continuation=null;
  }
  function stop(){
    if(ended)return;
    ended=true;stopPending();gate.clear();request='';seen.clear();observer=null;
    captions?.close();feed.close();voice.close();
    signal.removeEventListener('abort',stop);
  }
  signal.addEventListener('abort',stop,{once:true});
  if(signal.aborted)stop();

  function start(){
    if(ended||started)return;
    started=true;pump();
  }
  function listen(e){
    if(!accept(e,'in')||e.end_ms<latestInput||!e.delta.trim())return;
    const busy=!!(pending||queue.length||rendering&&!rendering.signal.aborted);
    const next=gate.push(e,{busy,voiceText:queue[0]?.line||queue[0]?.raw||pending});
    if(next)return acceptSpeech(next);
  }
  function acceptSpeech(e){
    // Ignore trailing punctuation delivered after the first word of a reply.
    if(!spoken.test(e.delta)){
      if(request){request=(request+e.delta).slice(-1350);observer?.('user',e.delta);}
      return;
    }
    if(pending||queue.length||shown||rendering&&!rendering.signal.aborted){
      stopPending();epoch=new AbortController();
      request='';
    }
    continuation=null;
    if(latestInput>=0&&e.start_ms-latestInput>3200)request='';
    latestInput=Math.max(latestInput,e.end_ms);
    assessed=false;
    request=(request+e.delta).slice(-1350);
    observer?.('user',e.delta);
    if(feed.type!=='listening')feed.publish({type:'listening',heard:request.trim().slice(-110),end:latestInput});
    return e;
  }
  function output(e){
    if(!accept(e,'out')||e.end_ms<latestInput||e.end_ms<lastOutput-400)return;
    if(e.start_ms-lastOutput>(splitWord()?1500:950)){
      if(pending)flush();
      continuation=null;captionTurn=undefined;
      if(e.start_ms-lastOutput>3200)assessed=false;
    }
    // A new Live sentence can arrive while the previous local clip is
    // still playing. Keep both in order when the caller asked a short question.
    if(!pending&&!request&&queue.length&&spoken.test(e.delta)){
      const follow=gate.atBoundary();
      if(follow){
        request=follow.delta;latestInput=Math.max(latestInput,follow.end_ms);continuation=null;
        observer?.('user',follow.delta);
      }
    }
    lastOutput=Math.max(lastOutput,e.end_ms);
    const part=e.delta.replace(/[\r\n\t]+/g,' ');
    pending+=part;
    if(reactions)spans.push({size:part.length,id:typeof e.event_id==='string'&&e.event_id.length<=160?e.event_id:''});
    clearTimeout(timer);
    // Delimit complete spoken phrases. A pause is the fallback for
    // unpunctuated speech. Never accumulate an unbounded spoken backlog.
    for(;;){
      let n=phraseBoundary(pending,chinese);
      if(!n&&pending.length>=86)n=Array.from(pending).slice(0,70).join('').length;
      if(!n)break;
      flush(n);
    }
    if(pending.trim())timer=setTimeout(flush,splitWord()?settleMs*2:settleMs);
    else{pending='';spans.length=0;}
  }
  // Live sometimes sends "。宝" or "。この" and pauses briefly before
  // "物" or "まま". Protect the fragment, never delay a finished sentence.
  function splitWord(){
    const word=pending.trim();
    return word.length>0&&word.length<=3&&!finalMark.test(word)&&!!(shown||queue.length);
  }
  function flush(n=pending.length){
    clearTimeout(timer);
    const segment=pending.slice(0,n),raw=segment.trim();
    pending=pending.slice(n);
    const cues=[],words=delivery?new Set():null;
    for(let left=n;left>0&&spans.length;){
      const s=spans[0],used=Math.min(left,s.size);
      if(s.id){
        cues.push(s.id);
        // A delta can end one line and start the next ("。でも").
        // Only let the words actually spoken in this clip color it.
        if(words&&spoken.test(segment.slice(n-left,n-left+used)))words.add(s.id);
      }
      left-=used;s.size-=used;
      if(!s.size)spans.shift();
    }
    if(ended||!spoken.test(raw))return;
    const user=request.trim();request='';
    if(!textOK(raw,110)||queue.length>=5){continuation=null;return;}
    const now=Date.now();
    if(now-minute>60000){minute=now;count=0;}
    if(++count>32||++total>maxSegments){
      if(!queue.length)feed.publish({type:'error',kind:'pace'});
      return;
    }
    // The second sentence often carries the answer. Group only contiguous
    // speech after an explicit question, and only commit acknowledged clips.
    if(user||!continuation)continuation={utteranceId:randomUUID(),pair:null};
    if(captions&&(user||!captionTurn))captionTurn=captions.begin(user);
    // Skipping one clip cancels just that translation, expression and sound.
    // Interrupting the utterance also cancels everything prefetched behind it.
    const cancel=new AbortController();
    const job={...speechSegment(continuation.utteranceId),user,raw,cues:cues.slice(-24),
      turn:remember?continuation:null,captionTurn,end:latestInput,cancel,signal:AbortSignal.any([epoch.signal,cancel.signal])};
    if(words)job.toneIds=job.cues.filter(id=>words.has(id));
    if(faces){
      // The same utterance can span several short TTS clips. Charge only
      // for the first and bind its decision to that exact audio packet.
      job.aux=!assessed||!!user;
      if(job.aux)faces.decide('output',raw,job.id,job.signal);
      assessed=true;
    }
    queue.push(job);
    pump();
  }
  function caption(job){
    if(ended||job.signal.aborted||shown!==job||!job.started||!job.zh||job.sentText===job.zh)return;
    job.sentText=job.zh;
    feed.publish({type:'subtitle',id:job.id,zh:job.zh});
  }
  function header(job){
    return {id:job.id,end:job.end,zh:job.zh||job.line,
      ...(job.toneCue?{tone:job.tone,toneCue:job.toneCue}:{}),
      ...(job.aux===false?{aux:false}:{}),
      ...(job.cues.length?{cues:job.cues}:{})};
  }
  function deliveryTone(job){
    // Never wait for Decisions. Reuse only events already received for
    // the words in this clip, even when rendering ahead of playback.
    const choice=delivery?.select(job.toneIds);
    if(choice&&tones.includes(choice.style)){job.tone=choice.style;job.toneCue=choice.id;}
    return job.tone??(expressiveChinese?mandarinTone(job.line):tone(job.line));
  }
  async function synthesize(job,translated){
    const {line,signal}=job,style=deliveryTone(job);
    const request={id:job.segmentId,utteranceId:job.utteranceId,line,language,tone:style,signal,streaming};
    if(streaming){
      return streamPcm(voice,request,header(job),clip=>{
        job.clip=clip;
        if(playback.current===job)playback.offer(job,clip);
        else if(queue[0]===job)pump();
      });
    }
    const clip=await renderSpeech(voice,request);
    if(signal.aborted)return;
    // Only whole clips have a subtitle grace period.
    if(translated&&!job.zh&&captionGrace>0)await waitForTranslation(translated,signal,captionGrace);
    if(!signal.aborted)job.clip=clip;
  }
  async function render(job){
    const {raw,signal}=job;
    if(chinese){
      // The spoken line is already its own caption. Never request a translation
      // or use the native Live audio as a second speaker.
      job.zh=job.line=mandarinLine(raw);
      return synthesize(job);
    }
    const needJapanese=!kana.test(raw);
    const translated=(async()=>{
      if(signal.aborted)return;
      // One clip can be rendering ahead of playback. Include the preceding
      // clause in this reply only, without committing an unheard clip.
      const head=queue[0];
      const prefix=head&&head!==job&&job.captionTurn&&head.captionTurn===job.captionTurn?head.line||head.raw:'';
      const r=await translate?.(raw,{signal,needJapanese,...captions.forTranslation(job.captionTurn,prefix)});
      if(signal.aborted)return;
      if(textOK(r?.out,240)){job.zh=r.out.trim();caption(job);}
      if(needJapanese&&textOK(r?.ja,110))job.line=r.ja.trim();
    })().catch(error=>{
      // A missing optional caption cannot interrupt Japanese speech. When
      // the model replied in another language we need a translation first.
      if(signal.aborted||!needJapanese)return;
      const issue=networkFailure(error);
      job.failed=issue?'translation-'+issue:'translation';
    });
    if(needJapanese)await waitForTranslation(translated,signal);
    if(signal.aborted)return;
    const line=needJapanese?job.line:raw;
    if(!line){job.failed??='translation';return;}
    job.line=line;
    return synthesize(job,translated);
  }
  function pump(){
    if(ended||!started)return;
    while(queue[0]?.failed){
      const job=queue.shift();
      const sent=playback.current===job;
      if(sent)playback.clear();
      job.cancel.abort();
      if(shown===job)shown=null;
      if(sent||!queue.length)feed.publish({type:'error',kind:job.failed});
    }
    const first=queue[0];
    if(!first)return;
    if(first.clip&&playback.current!==first){
      first.sentText=first.zh||first.line;
      shown=first;
      // A translation may have arrived during synthesis or prefetch.
      if(first.clip.type==='pcm')first.clip.header.zh=first.sentText;
      playback.offer(first,first.clip.type==='pcm'?first.clip:{...first.clip,type:'speak',...header(first)});
    }
    if(rendering)return;
    const next=queue.slice(0,2).find(j=>!j.clip&&!j.failed);
    if(!next)return;
    rendering=next;
    render(next).catch(error=>{next.failed=speechIssue(error);}).finally(()=>{rendering=null;pump();});
  }
  function control(d,ending=false){
    const first=queue[0];
    if(ended||!first||playback.current!==first)return false;
    const action=playback.receipt(d,ending);
    if(!action)return false;
    if(action==='duplicate')return true;
    if(action==='began'){
      faces?.cancel('input');
      caption(first);return true;
    }
    queue.shift();
    if(action==='played'){
      gate.rememberVoice(first.line);
      observer?.('assistant',first.line);
      captions?.append(first.captionTurn,first.line);
      if(remember&&first.turn){
        const answer=first.zh||first.line,prior=first.turn.pair;
        if(first.user){
          const pair={user:first.user,assistant:answer};
          if(paired(pair)){
            first.turn.pair=pair;
            history.push(pair);
          }
        }else if(prior&&prior===history.at(-1)&&paired({...prior,assistant:prior.assistant+answer})){
          prior.assistant+=answer;
        }
      }
    }else{
      shown=null;
      first.cancel.abort();
    }
    // A late translation may still update the visible line after playback.
    first.clip=null;
    if(ending)return true;
    if(!queue.length&&!pending){
      const follow=gate.atBoundary();
      if(follow){acceptSpeech(follow);return true;}
    }
    // A translation can finish while the device is still decoding. A skip
    // must retire the unstarted packet even if that caption is waiting.
    if(action==='played'&&first.sentText!==first.zh&&first.zh)caption(first);
    // Don't wake a pending poll with idle just before publishing a ready
    // PCM prefix. The replaced idle packet would cost another round trip.
    else if(queue[0]?.clip?.type!=='pcm'||queue[0].failed)feed.publish({type:'idle'});
    pump();return true;
  }
  function resume(){
    if(!remember)return [];
    return history.filter(paired).map(p=>({...p}));
  }
  return {kind:chinese?'live-zh':'live-ja',start,listen,output,control,poll:feed.poll,stop,resume,
    ...(delivery?{decision:delivery.decision}:{}),
    // Subscription vision must follow playback, not text queued for TTS.
    observeSpeech(listener){observer=listener;},
    // Video travels directly on WebRTC. No stills are requested or decoded.
    image:()=>false,get version(){return feed.version;}};
}
