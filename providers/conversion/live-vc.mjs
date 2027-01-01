import {WebSocketServer} from 'ws';
import {reflectedAudio as frames,conversionSession as session} from '../../core/sessions/live-vc.mjs';
export {liveSubtitles} from '../../core/sessions/live-vc.mjs';

// Never pass the microphone leg to voice conversion.
function outputOnly(flow){
  const {audio}=flow;
  return {...flow,audio(e){if(e?.type==='session.output_audio.delta')return audio(e);}};
}
export const reflectedAudio=(...args)=>outputOnly(frames(...args));
export const conversionSession=options=>outputOnly(session(options,openRelay(options)));

// One authenticated receiver per call. The relay uses the existing ephemeral
// ECDH/AES-GCM box. Neither the capability nor PCM is placed in a URL.
function openRelay({server,origin,authorize,box,signal}){
  const relay=new WebSocketServer({noServer:true,clientTracking:true,perMessageDeflate:false,maxPayload:160});
  const host=new URL(origin).host;
  let client,seq=0,ended=false,pending=0,serial=Promise.resolve(),handlers;
  const fail=()=>handlers.fail();
  function send(value){
    const peer=client;
    if(ended||signal.aborted||!peer||peer.readyState!==1)return;
    if(peer.bufferedAmount>320000||pending>=36)return fail();
    const n=++seq;
    pending++;
    serial=serial.then(async()=>{
      if(ended||peer!==client||peer.readyState!==1)return;
      const packet=await box.seal(value,'vc:'+n);
      if(!ended&&peer===client&&peer.readyState===1)peer.send(JSON.stringify({n,packet}));
    }).catch(fail).finally(()=>pending--);
  }
  function upgrade(req,socket,head){
    if(ended||signal.aborted||req.url!=='/vc'||req.headers.origin!==origin||req.headers.host!==host||
       (origin.startsWith('https:')&&req.headers['x-forwarded-proto']!=='https')||
       relay.clients.size>=3||req.headers['sec-websocket-protocol'])return socket.destroy();
    try{
      relay.handleUpgrade(req,socket,head,ws=>{
        const timer=setTimeout(()=>ws.terminate(),4000);timer.unref();
        ws.on('error',()=>{});
        ws.on('close',()=>{clearTimeout(timer);if(ws===client)client=null});
        ws.once('message',(bytes,binary)=>{
          clearTimeout(timer);
          if(ended||binary||!authorize(bytes.toString('utf8')))return ws.terminate();
          client?.terminate();client=ws;
          // Only this call's authenticated receiver may change the route.
          // No microphone data, model names or arbitrary commands are accepted.
          ws.on('message',(data,isBinary)=>{
            const command=!isBinary&&data.toString('utf8');
            if(ended||client!==ws||(command!=='original'&&command!=='converted'))return ws.terminate();
            handlers.source(command==='original');
          });
          handlers.ready();
        });
      });
    }catch{socket.destroy()}
  }
  function close(failed){
    if(ended)return;
    ended=true;
    if(failed&&client?.readyState===1)client.close(1011,'converter unavailable');
    server.off('upgrade',upgrade);
    for(const peer of relay.clients)if(peer.readyState!==2)peer.terminate();
    relay.close();client=null;
  }
  return {listen(actions){handlers=actions;server.on('upgrade',upgrade);},send,close};
}
