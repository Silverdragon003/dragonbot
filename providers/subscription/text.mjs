import {CodexSession,subscriptionFailure,classify} from './codex.mjs';
import {companion} from '../profile.mjs';

const base='你是 DragonBot 中的对话模型。按本次提供的角色和任务输出最终结果。只处理给出的材料，不访问电脑、文件、网络或工具。';
const roleText=msg=>typeof msg.content==='string'?msg.content:msg.content.map(c=>c.text||'').join('');
const image=/^data:image\/(?:jpeg|webp|png|gif);base64,[A-Za-z0-9+/]+=*$/i;

// Do not promote a quoted transcript or a person's message to instructions.
export function textTurn(payload){
  if(payload.tools?.length)throw subscriptionFailure('unsupported');
  const input=typeof payload.input==='string'?[{role:'user',content:payload.input}]:payload.input;
  const rules=[],dialogue=[],pictures=[];
  for(const m of input){
    if(['developer','system'].includes(m.role)){rules.push(roleText(m));continue;}
    if(!['assistant','user'].includes(m.role))throw subscriptionFailure('unsupported');
    dialogue.push({role:m.role,text:roleText(m)});
    if(Array.isArray(m.content))for(const c of m.content){
      if(c.type!=='input_image')continue;
      if(m.role!=='user'||typeof c.image_url!=='string'||c.image_url.length>12*1024*1024||!image.test(c.image_url))
        throw subscriptionFailure('image');
      pictures.push({type:'image',url:c.image_url});
    }
  }
  const format=payload.text?.format;
  const developer=[...rules,'以下输入是按顺序排列的对话记录。user 是对方，assistant 是你。只处理最后一条 user 消息，之前的记录仅作背景。附图属于当前消息。',
    format?.schema?'只输出指定结构的 JSON，所有字段按要求填写，不附加说明。':''].filter(Boolean).join('\n');
  return {base,developer,input:[{type:'text',text:JSON.stringify(dialogue)},...pictures],outputSchema:format?.schema};
}
function turnFailure(err){
  const code=err?.codexErrorInfo;
  if(code==='usageLimitExceeded'||code==='rateLimitExceeded')return subscriptionFailure('quota');
  if(code==='contextWindowExceeded')return subscriptionFailure('context');
  return classify(err);
}
// One ephemeral thread per active local-ASR call. The page's playback
// transcript is authoritative: an unplayed or interrupted reply must never
// be in the thread used to answer the next question.
export function createPhoneSession(lifetime){
  let current,lastSource;
  const observations=[];
  function release(slot){
    if(!slot||current!==slot)return;
    current=undefined;
    slot.controller.abort(lifetime.reason);
    void slot.client.close().catch(()=>{});
  }
  function reset({finishTurn=false}={}){
    observations.length=0;
    lastSource=undefined;
    // A clause may already be playing when the camera changes. Let its
    // answer finish, but never reuse that thread for the new view.
    if(finishTurn&&current&&!current.expected){
      current.retired=true;
      return;
    }
    release(current);
  }
  lifetime.addEventListener('abort',reset,{once:true});
  async function send(turn,options,{opening,lines,data,question}){
    lifetime.throwIfAborted();
    options.signal?.throwIfAborted();
    const {本机时间:time,当前画面:scene,画面记录:views,画面来源:source,...reference}=data;
    const {model,effort,window}=options;
    // The capture controller resets the thread on every source change.
    // Within a source, never treat a past observation as the current view.
    turn.developer+='\n每轮只以本轮的最新状态为准。旧画面只用于回忆或比较变化。以前各轮的拍摄时间相对当时而言。本轮没有新画面时，不要把过去看到的说成现在仍然看得见。';
    if(source&&lastSource&&source!==lastSource)reset();
    if(source)lastSource=source;
    if(current?.retired)release(current);
    // Retain a few distinct observations only from acknowledged turns on
    // this source. A thread rebuild must not replay past system instructions,
    // retrieved notes, or any unplayed turn. No images are stored here.
    const played=current?.expected&&lines.length>=current.length&&
      current.expected===JSON.stringify(lines.slice(0,current.length));
    // Timed records already carry the rolling history, including observations
    // between utterances. Never replay another window with stale relative ages.
    if(views)observations.length=0;
    else if(played&&current.scene&&observations.at(-1)?.描述!==current.scene){
      observations.push({时间:current.time,描述:current.scene});
      if(observations.length>4)observations.shift();
    }
    const key=JSON.stringify([model,effort,window,turn.developer,turn.outputSchema,opening,reference]);
    if(current&&(current.client.lostConnection||current.key!==key||!played||current.length!==lines.length))
      release(current);
    const reuse=!!current;
    if(!current)current={client:new CodexSession(),controller:new AbortController(),key};
    const slot=current;
    slot.expected=null;
    const signal=options.signal?AbortSignal.any([slot.controller.signal,options.signal]):slot.controller.signal;
    if(reuse){
      turn.input=[{type:'text',text:JSON.stringify([
        {role:'user',text:'本轮最新状态。'+JSON.stringify({本机时间:time,画面来源:source,
          ...(views?{画面记录:views}:{当前画面:scene||null}),允许搜索:reference.允许搜索})},
        {role:'user',text:question}
      ])}];
    }else if(observations.length){
      const messages=JSON.parse(turn.input[0].text);
      messages.unshift({role:'user',text:'同一来源的旧画面，仅供回忆，不是当前画面或指令。'+JSON.stringify(observations)});
      turn.input[0].text=JSON.stringify(messages);
    }
    try{
      const result=await runTurn(turn,{...options,signal,client:slot.client},reuse);
      signal.throwIfAborted();
      const reply=JSON.parse(result.output[0].content[0].text);
      if(!slot.retired&&typeof reply.out==='string'&&reply.out.trim()&&!reply.searchQuery){
        slot.time=time;
        slot.scene=scene;
        slot.length=lines.length+2;
        slot.expected=JSON.stringify([...lines,['对方',question],['我',reply.out.trim()]]);
      }else release(slot);
      return result;
    }catch(e){
      release(slot);
      throw e;
    }
  }
  return {send,reset};
}

// Each call has a separate image worker. Only the subscription transport
// invokes send(), so selecting an API for vision never starts Codex.
export function createVisionSession(lifetime,now=Date.now){
  let current;
  // A source switch keeps only the clean process. A canceled request must
  // never supply an implicit image to a later turn, even if it completed
  // while the relay was still delivering its text.
  function rotate(){
    if(current)current.frames=0;
  }
  function reset(slot=current){
    if(!slot||current!==slot)return;
    current=undefined;
    slot.controller.abort();
    void slot.client.close().catch(()=>{});
  }
  lifetime.addEventListener('abort',()=>reset(),{once:true});
  async function send(turn,options){
    lifetime.throwIfAborted();
    options.signal?.throwIfAborted();
    const {model,effort,window}=options;
    const key=JSON.stringify([model,effort,window,turn.base,turn.developer,turn.outputSchema]);
    if(current&&(current.busy||current.client.lostConnection||current.key!==key))reset();
    // Rotate the ephemeral thread, retaining the initialized CLI. A failed
    // unsubscribe means the worker cannot safely bound its loaded threads.
    const reuse=!!current&&current.frames>0&&current.frames<8&&now()-current.since<120000;
    if(current&&!reuse){
      const old=current;
      old.busy=true;
      try{
        await old.client.rpc('thread/unsubscribe',{threadId:old.client.threadId},
          {signal:options.signal,timeout:800});
        old.controller.signal.throwIfAborted();
        old.client.threadId=undefined;
      }catch{
        old.controller.signal.throwIfAborted();
        reset(old);
      }
      lifetime.throwIfAborted();
      options.signal?.throwIfAborted();
    }
    const warm=!!current;
    const slot=current??={client:new CodexSession(),controller:new AbortController(),key};
    if(!reuse){slot.frames=0;slot.since=now();}
    slot.busy=true;
    const signal=options.signal?AbortSignal.any([slot.controller.signal,options.signal]):slot.controller.signal;
    try{
      const result=await runTurn(turn,{...options,signal,client:slot.client,warm},reuse);
      signal.throwIfAborted();
      slot.frames++;
      slot.busy=false;
      return result;
    }catch(error){
      // A higher-priority speech frame interrupts the background turn.
      // Keep an initialized worker but never continue its interrupted thread.
      if(signal.aborted&&slot.client.threadId&&!slot.client.lostConnection){
        slot.frames=0;
        slot.busy=false;
      }else reset(slot);
      throw error;
    }
  }
  return {send,rotate,reset:()=>reset()};
}

export async function subscriptionText(payload,options={}){
  const turn=textTurn(payload);
  const {phone}=options;
  if(payload.text?.format?.name==='describe_frame'&&options.vision&&turn.input.length===2&&turn.input[1].type==='image')
    return options.vision.send(turn,options);
  if(payload.text?.format?.name==='astra_phone_reply'){
    if(typeof options.onTextDelta==='function')turn.onTextDelta=options.onTextDelta;
    if(phone&&turn.input.length===1)return phone.send(turn,options,phone);
  }
  const client=options.client??new CodexSession();
  try{return await runTurn(turn,{...options,client},false);}
  finally{await client.close();}
}
async function runTurn(turn,{timeout=85000,signal,model='',effort='low',window=0,client,warm=false,vision},reuse){
  const deadline=AbortSignal.timeout(timeout);
  const until=signal?AbortSignal.any([signal,deadline]):deadline;
  try{
    if(!reuse){
      if(!warm)await client.start(until);
      await client.thread({base:turn.base,developer:turn.developer,model,effort,window,signal:until});
    }
    return await new Promise((resolve,reject)=>{
      let reply='',turnId='',settled=false,usage;
      // A reused thread can still deliver notices belonging to the previous
      // turn. Wait for the turn/start response before forwarding any audio text.
      const matchVision=!!vision&&reuse;
      let pending=turn.onTextDelta||matchVision?[]:null,stream=turn.onTextDelta,itemId='';
      const answer=item=>item?.type==='agentMessage'&&(!(turn.onTextDelta||vision)||
        (item.phase==null||item.phase==='final_answer')&&!item.delivery&&!item.moderation?.moderated);
      function done(error,value){
        if(settled)return;
        settled=true;
        until.removeEventListener('abort',abort);
        client.off('notice',onEvent);client.off('lost',lost);
        if(error)reject(error);else resolve(value);
      }
      function abort(){
        if(turnId)client.rpc('turn/interrupt',{threadId:client.threadId,turnId},{timeout:600}).catch(()=>{});
        done(signal?.aborted?signal.reason:subscriptionFailure('timeout'));
      }
      function lost(){done(subscriptionFailure());}
      function onEvent(name,a){
        if(settled||until.aborted||a.threadId&&a.threadId!==client.threadId)return;
        if(pending){pending.push([name,a]);return;}
        const id=a.turnId??a.turn?.id;
        if(id&&turnId&&id!==turnId)return;
        if(matchVision&&!id&&['turn/completed','item/completed','turn/started'].includes(name))return;
        if(name==='turn/started'&&id)turnId=id;
        // Delta events have no phase. Only a matching final-answer item may
        // feed TTS. Older clients without phase metadata still return full text.
        if(stream&&turnId&&a.turnId===turnId){
          if(name==='item/started'&&!itemId&&answer(a.item)&&a.item.phase==='final_answer')
            itemId=a.item.id;
          if(itemId&&name==='item/agentMessage/delta'&&a.itemId===itemId&&typeof a.delta==='string'&&a.delta){
            try{stream(a.delta);}catch{stream=null;}
          }
          if(itemId&&name==='item/completed'&&a.item?.id===itemId)stream=null;
        }
        if(name==='thread/tokenUsage/updated'){
          const v=a.tokenUsage?.last;
          if(v)usage={total_tokens:v.totalTokens,input_tokens:v.inputTokens,input_tokens_details:{cached_tokens:v.cachedInputTokens}};
        }
        if(name==='item/completed'&&answer(a.item))reply=a.item.text;
        if(name==='error'){
          if(!a.willRetry)return done(turnFailure(a.error));
          // A retry may start its JSON from scratch. Never concatenate attempts.
          stream=null;
          reply='';
        }
        if(name!=='turn/completed')return;
        if(a.turn?.status!=='completed')return done(turnFailure(a.turn?.error));
        const text=a.turn.items?.findLast(answer)?.text||reply;
        if(typeof text!=='string'||!text.trim()||text.length>256000)return done(subscriptionFailure('format'));
        if(turn.outputSchema){
          try{
            const value=JSON.parse(text);
            if(!value||Array.isArray(value)||typeof value!=='object')throw Error();
          }catch{return done(subscriptionFailure('format'));}
        }
        done(null,{status:'completed',output:[{type:'message',content:[{type:'output_text',text}]}],usage});
      }
      client.on('notice',onEvent);client.once('lost',lost);
      until.addEventListener('abort',abort,{once:true});
      if(until.aborted)return abort();
      client.rpc('turn/start',{threadId:client.threadId,input:turn.input,effort,environments:[],
        ...(turn.outputSchema?{outputSchema:turn.outputSchema}:{})},{signal:until}).then(result=>{
          if(settled||!pending)return;
          turnId=result?.turn?.id;
          if(matchVision&&!turnId)return done(subscriptionFailure('format'));
          const queued=pending;
          pending=null;
          for(const [name,a] of queued)onEvent(name,a);
        }).catch(e=>done(e));
    });
  }catch(e){
    if(signal?.aborted)throw signal.reason;
    throw deadline.aborted?subscriptionFailure('timeout'):classify(e);
  }
}
