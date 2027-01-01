import {createConnection,createServer} from 'node:net';
import {createHmac,randomBytes} from 'node:crypto';
import {speechPlan} from './live-speech.mjs';
import {voiceCaps,parseVoiceCaps} from './voice-contract.mjs';
import {legacyTones} from './tts-adapters.mjs';

// The panel passes the same ephemeral secret to its workers and speech host
// on stdin. Pipe names may be listed, so authenticate both ends before any
// voice identifier, text or audio crosses a pipe. No TCP listener or key file.
const nonce=()=>randomBytes(16).toString('hex');
const validNonce=value=>typeof value==='string'&&/^[a-f0-9]{32}$/.test(value);
const validId=value=>typeof value==='string'&&/^[a-zA-Z0-9_-]{1,96}$/.test(value);
const validSegment=(segment,utterance)=>segment===undefined&&utterance===undefined||
  validId(segment)&&validId(utterance);
function channel(secret){
  if(typeof secret!=='string'||!/^[a-f0-9]{64}$/.test(secret))throw Error('speech session');
  const sign=data=>createHmac('sha256',secret).update(data).digest('hex');
  const name='DragonBot-tts-'+sign('pipe').slice(0,32);
  const path=process.platform==='win32'?'\\\\.\\pipe\\'+name:
    process.platform==='linux'?'\0'+name:'/tmp/'+name+'.sock';
  return {path,sign};
}
function write(socket,packet){
  if(socket.destroyed||socket.writableEnded)return;
  if(socket.writableLength>8*1024*1024)return socket.destroy();
  socket.write(JSON.stringify(packet)+'\n');
}
function packets(socket,max,receive){
  let tail='';
  socket.setEncoding('utf8');
  socket.on('data',part=>{
    tail+=part;
    try{
      let end;
      while((end=tail.indexOf('\n'))>=0){
        if(end>max)return socket.destroy();
        const packet=JSON.parse(tail.slice(0,end));
        tail=tail.slice(end+1);
        if(!packet||typeof packet!=='object'||socket.destroyed)return socket.destroy();
        receive(packet);
      }
      if(tail.length>max)socket.destroy();
    }catch{socket.destroy();}
  });
}

// One connection represents one lease, not a companion account. An abrupt
// exit releases just that connection's jobs and model reference.
export function speechServer(secret,pool){
  const {path,sign}=channel(secret),peers=new Set();
  const server=createServer(socket=>{
    peers.add(socket);
    let challenge,voice,ready=false;
    const jobs=new Map();
    socket.setTimeout(5000,()=>socket.destroy());
    socket.on('error',()=>socket.destroy());
    socket.once('close',()=>{
      peers.delete(socket);
      voice?.close();
    });
    function fail(error){
      if(socket.destroyed||socket.writableEnded)return;
      write(socket,{type:'closed',timeout:error?.code==='speech_timeout'});
      socket.end();
    }
    packets(socket,4096,m=>{
      if(!challenge){
        if(!validNonce(m.nonce))return socket.destroy();
        const salt=nonce();
        challenge=m.nonce+salt;
        return write(socket,{nonce:salt,proof:sign('host'+challenge)});
      }
      if(!voice){
        if(m.proof!==sign('client'+challenge)||!['ja','zh'].includes(m.language)||
          typeof m.voiceId!=='string'||!/^[a-z][a-z0-9_-]{0,30}$/.test(m.voiceId)||
          typeof m.accelerated!=='boolean')return socket.destroy();
        socket.setTimeout(0);
        voice=pool.acquire({key:m.key,language:m.language,voiceId:m.voiceId,
          accelerated:m.accelerated,call:m.call===true},fail);
        voice.ready.then(clip=>{
          ready=true;
          write(socket,{type:'ready',clip:clip??null,streaming:voice.streaming,capabilities:voice.capabilities});
        },fail);
        return;
      }
      if(m.cancel!==undefined){
        jobs.get(m.cancel)?.abort();
        return;
      }
      if(!ready||!Number.isSafeInteger(m.id)||m.id<1||jobs.has(m.id)||jobs.size>=16||
        !validSegment(m.segmentId,m.utteranceId)||
        typeof m.text!=='string'||!m.text||m.text.length>512||
        (m.tone!=null&&(typeof m.tone!=='string'||m.tone.length>32))||
        (m.stream!==undefined&&typeof m.stream!=='boolean')||
        (m.stream&&(!voice.streaming||m.call!==true)))return socket.destroy();
      const ctl=new AbortController(),id=m.id;
      jobs.set(id,ctl);
      const send=packet=>{if(!ctl.signal.aborted)write(socket,{id,...packet});};
      const chunk=m.stream?pcm=>send({type:'pcm',pcm}):undefined;
      voice.speak({text:m.text,tone:m.tone,call:m.call===true,
        segmentId:m.segmentId,utteranceId:m.utteranceId},ctl.signal,chunk)
        .then(clip=>send({type:'reply',clip}),()=>send({type:'failed'}))
        .finally(()=>jobs.delete(id));
    });
  });
  return {
    listen(){return server.listen(path);},
    close(){
      server.close();
      for(const socket of peers)socket.destroy();
      pool.close();
    }
  };
}

export function sharedSpeech(secret,requestHost,resolve=speechPlan){
  const {path,sign}=channel(secret);
  let nextStart=0;
  return function open({signal,language='ja',voiceId,accelerated=true,call=true}){
    signal?.throwIfAborted();
    const {key,model,dynamicTone}=resolve({language,voiceId,accelerated});
    let socket,retry,closed=false,capabilities,id=0;
    const pending=new Map(),ready=Promise.withResolvers(),ended=Promise.withResolvers();
    ready.promise.catch(()=>{});
    const deadline=setTimeout(()=>close('timeout'),90000);
    function close(reason){
      if(closed)return;
      closed=true;
      clearTimeout(deadline);clearTimeout(retry);
      signal?.removeEventListener('abort',close);
      socket?.destroy();
      const error=reason==='timeout'?Object.assign(Error('speech timeout'),{code:'speech_timeout'}):Error('speech closed');
      ready.reject(error);
      for(const job of pending.values())job.reject(error);
      pending.clear();
      ended.resolve();
    }
    const started=Date.now();
    function connect(){
      if(closed)return;
      let connected=false,retryable=false,authenticated=false,warmed=false;
      const hello=nonce();
      socket=createConnection(path);
      socket.on('connect',()=>{
        connected=true;
        write(socket,{nonce:hello});
      });
      socket.on('error',error=>{
        retryable=!connected&&['ENOENT','ECONNREFUSED','EBUSY'].includes(error.code);
      });
      socket.once('close',()=>{
        if(closed)return;
        const now=Date.now();
        if(!retryable||now-started>8000)return close();
        // Several leases can open together before the panel's next UI tick.
        // Keep polling the pipe without flooding the panel with start events.
        if(now>=nextStart){
          nextStart=now+1000;
          requestHost();
        }
        retry=setTimeout(connect,100);
      });
      packets(socket,3400000,m=>{
        if(!authenticated){
          if(!validNonce(m.nonce)||m.proof!==sign('host'+hello+m.nonce))return close();
          authenticated=true;
          return write(socket,{proof:sign('client'+hello+m.nonce),key,language,voiceId,accelerated,call});
        }
        if(m.type==='closed')return close(m.timeout?'timeout':undefined);
        if(!warmed){
          if(m.type!=='ready'||(!m.clip&&m.clip!==null))return close();
          clearTimeout(deadline);
          warmed=true;
          // Old hosts sent only "streaming". A malformed or unknown explicit
          // declaration must never reactivate PCM through that fallback.
          capabilities=m.capabilities===undefined
            ?voiceCaps({streaming:m.streaming===true,tones:legacyTones({model,dynamicTone})})
            :parseVoiceCaps(m.capabilities)??voiceCaps();
          ready.resolve(m.clip??undefined);
          return;
        }
        const job=pending.get(m.id);
        if(!job)return; // A cancelled stream can have bytes in transit.
        if(m.type==='pcm'){
          try{job.chunk(m.pcm);}catch(error){job.cancel(error);}
          return;
        }
        pending.delete(m.id);
        if(m.type==='reply')job.resolve(m.clip);
        else job.reject(Error('speech failed'));
      });
    }
    async function request(text,tone,cancel,chunk,{id:segmentId,utteranceId=segmentId}={}){
      if(!validSegment(segmentId,utteranceId))throw Error('invalid speech segment');
      if(closed||cancel?.aborted)throw Error('cancelled');
      const seq=++id,job=Promise.withResolvers();
      job.chunk=chunk;
      job.cancel=error=>{
        if(!pending.delete(seq))return;
        if(job.sent)write(socket,{cancel:seq});
        job.reject(error);
      };
      const abort=()=>job.cancel(Error('cancelled'));
      cancel?.addEventListener('abort',abort,{once:true});
      pending.set(seq,job);
      try{
        // A caller can leave while other companions are still warming the
        // shared model. No request or cancel belongs on an unopened lease.
        if(!capabilities)await Promise.race([ready.promise,job.promise]);
        if(pending.has(seq)){
          job.sent=true;
          write(socket,{id:seq,text,tone,call,stream:!!chunk,segmentId,utteranceId});
        }
        return await job.promise;
      }
      finally{pending.delete(seq);cancel?.removeEventListener('abort',abort);}
    }
    signal?.addEventListener('abort',close,{once:true});
    connect();
    return {model,dynamicTone,ready:ready.promise,ended:ended.promise,close,get closed(){return closed;},
      setCalling(value){call=value;},
      get capabilities(){return capabilities;},
      get stream(){return capabilities?.audioOutput==='clip-and-pcm24'?request:undefined;},
      speak(text,tone,cancel,_language,segment){return request(text,tone,cancel,undefined,segment);}};
  };
}
