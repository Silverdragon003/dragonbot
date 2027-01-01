import {createVoiceContract,voiceCaps} from '../../core/audio/voice-contract.mjs';
import {legacyTones} from './tts-adapters.mjs';
export {voiceCaps,parseVoiceCaps} from '../../core/audio/voice-contract.mjs';

// 2.x speakers validate their own packets and expose callbacks. Keep their
// own queues, deadlines and cancellation behavior while a lease is active.
const legacy={
  capabilities(voice){
    if(!voice||typeof voice.synthesize==='function')return;
    return voiceCaps({streaming:this.canStream(voice),tones:legacyTones(voice)});
  },
  canStream:voice=>typeof voice?.stream==='function',
  async render(voice,{line,tone,signal,language,id,utteranceId,onChunk}){
    const ids={id,utteranceId};
    if(!onChunk||typeof voice.stream!=='function')return voice.speak(line,tone,signal,language,ids);
    let open=true;
    try{
      const packet=await voice.stream(line,tone,signal,chunk=>{
        if(open&&!signal.aborted)onChunk(chunk);
      },ids);
      signal.throwIfAborted();
      return packet;
    }finally{open=false;}
  }
};

export const audio=createVoiceContract(legacy);
export const {voiceCapabilities,bindVoice,renderSpeech}=audio;

export function usePcm(voice,enabled,language,client){
  // Older Chinese receivers predate the engine-neutral PCM flag.
  const pcmPlayback=client?.pcmPlayback??(client?.pcmPlayback===undefined&&language==='zh'&&client?.breezeStreaming===true);
  return audio.usePcm(voice,enabled,language,{pcmPlayback});
}
