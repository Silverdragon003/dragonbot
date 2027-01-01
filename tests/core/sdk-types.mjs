// @ts-check
// Compile as a consumer of the ESM package. This file is never run as a
// provider and relies on no Electron, browser application or Node typings.
import {createCompanion} from '../../core/index.mjs';
import {createMockVoice,verifyVoiceContract} from '../../sdk/audio/testing.mjs';

export async function usePublicInterfaces(){
  /** @type {Record<string,unknown> | undefined} */
  let storage;
  const profile=createCompanion({
    id:'sample',
    storage:{load:()=>storage,save:value=>{storage=value;}},
    async ask(_history,text,context){
      context.signal.throwIfAborted();
      return {out:context.viewDescription??text};
    },
    async reviewCall({turns,signal}){
      signal.throwIfAborted();
      return {summary:turns[0].user,notes:[]};
    },
    outreach:{available:()=>true,async deliver(_text,{valid}){return valid();}}
  });
  profile.start();
  const native=await profile.openCall();
  native.transcript({type:'session.input_transcript.delta',start_ms:10,end_ms:100,delta:'早上好'});
  // @ts-expect-error Native media does not acknowledge local speech packets.
  native.control({action:'played',id:'wrong-route'});
  await native.close();
  const local=await profile.openCall({voice:createMockVoice()});
  local.listen({start_ms:100,end_ms:200,delta:'能听到吗'});
  // @ts-expect-error A voice alone never grants an input device.
  local.hear({seq:1,phrase:1,more:false},()=>new Uint8Array(3200));
  await local.close();
  const media=await profile.openCall({voice:createMockVoice(),recognizer:{
    async recognize(buffer,signal){signal.throwIfAborted();return String(buffer.length);},
    close(){}
  },async describeFrame(_image,capture){return capture.source;}});
  media.setView({version:1,on:true});
  await media.hear({seq:1,phrase:1,more:false},()=>new Uint8Array(3200));
  const event=await media.poll(-1);
  if(event?.value.sightTicket)await media.frame({version:1,ticket:event.value.sightTicket},()=>new Uint8Array(256));
  // @ts-expect-error ASR and raw transcript input are mutually exclusive.
  media.listen({start_ms:100,end_ms:200,delta:'不能重复提交'});
  await media.close();
  await profile.waitForReviews();
  await profile.checkIn();
  await profile.stop();
  return verifyVoiceContract(createMockVoice);
}
