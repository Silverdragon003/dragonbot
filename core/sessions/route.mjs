import {createVoiceContract} from '../audio/voice-contract.mjs';
import {conversation} from './live-hybrid.mjs';
import {liveConversation} from './live-japanese.mjs';

// Native playback bypasses this path entirely. For local playback the client
// only advertises what it can consume. Preferences come from the call owner.
export function createSpeechSession({
  route,voice,signal,language,remember,client,preferences={},delegate,translate,
  reactions,faces,duration,topics,context,sight,resetThread,now
},{audio=createVoiceContract(),textSession=conversation,transcriptSession=liveConversation}={}){
  if(!['transcript','delegate','local'].includes(route))throw new TypeError('speech route');
  const streaming=audio.usePcm(voice,preferences.audioStreaming!==false,language,client);
  const common={language,streaming,voice,signal,remember,faces,duration};
  if(route==='transcript')return transcriptSession({...common,translate,reactions},{audio});
  const local=route==='local';
  return textSession({...common,delegate,topics,topicContext:context,
    ...(now?{now}:{}),...(local?{sight,modelStreaming:preferences.modelStreaming===true,
      settleMs:40,fullContext:true,resetThread}:{})},{audio});
}
