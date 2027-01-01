import {liveConversation as session} from '../../core/sessions/live-japanese.mjs';
import {audio} from '../../providers/tts/voice-contract.mjs';
import {networkFailure} from '../../providers/subscription/network.mjs';

// Translate completed speech decisions, never arbitrary sideband events.
function readDecision(e){
  const id=e?.source_event_id,answers=e?.event?.decision?.answers;
  if(e?.type!=='decision.event'||e.source_event_type!=='session.output_transcript.delta'||
     e.event?.type!=='decision.completed'||!Array.isArray(answers)||answers.length>8)return;
  const read=name=>answers.find(a=>a?.type==='choice'&&a.name===name)?.choice;
  return {id,expression:read('expression'),gesture:read('gesture'),intensity:read('intensity')};
}
function translationIssue(error){
  const issue=networkFailure(error);
  return issue?'translation-'+issue:'translation';
}
export function liveJapanese(options){return liveConversation({...options,language:'ja'});}
export function liveConversation(options){
  return session(options,{audio,readDecision,translationIssue});
}
