import {sensitive} from '../memory/guards.mjs';

// A transcript belongs to one call, independent of the post-call memory option.
// Match the live conversation's limits per utterance, not per session.
export const captionSideLimit=1350;
const replyLimit=9200,blockSize=8;
function safeSide(text,limit=captionSideLimit){
  if(typeof text!=='string'||text.length>limit||!text.isWellFormed()||
     sensitive(text)||/\.trycloudflare\.com\b|data:(?:image|audio)\/|[\x00-\x08\x0b\x0c\x0e-\x1f]/i.test(text))return '';
  return text.replace(/\s+/gu,' ').trim();
}
function pair(row,full=true){
  if(row?.omit)return;
  const user=safeSide(row?.user,full?captionSideLimit:256);
  const assistant=safeSide(row?.assistant,full?replyLimit:256);
  if((row?.user&&!user)||(row?.assistant&&!assistant))return;
  return {user,assistant};
}

// Recheck the boundary before sending. Compatible endpoints and the more
// expensive fallback retain the earlier two-exchange scope.
export function captionWindow(value,full=false){
  if(!value)return;
  const current=pair(value.current,full);
  if(!current)return;
  const rows=Array.isArray(value.recent)?value.recent:[];
  const recent=(full?rows:rows.slice(-2)).map(row=>pair(row,full)).filter(p=>p?.assistant&&(full||p.user));
  if(current.user||current.assistant||recent.length)return {recent,current};
}

export function createCaptionContext(){
  const turns=[];
  let closed=false,requests=0,prefixTurns=0;
  function begin(user=''){
    if(closed)return;
    const clean=safeSide(user);
    const turn={index:turns.length,user:clean,assistant:'',omit:!!user&&!clean};
    turns.push(turn);
    return turn;
  }
  function append(turn,text){
    if(!turn||turns[turn.index]!==turn||turn.omit)return;
    const joined=safeSide(turn.assistant+text,replyLimit);
    if(!joined){turn.omit=true;turn.user=turn.assistant='';return;}
    turn.assistant=joined;
  }
  function forTranslation(turn,preceding=''){
    if(!turn||turns[turn.index]!==turn||turn.omit)return {};
    const current=pair({user:turn.user,assistant:turn.assistant+preceding});
    if(!current)return {};
    const recent=[];
    for(let i=0;i<turn.index;i++){
      const {user,assistant,omit}=turns[i];
      if(!omit&&assistant)recent.push({user,assistant});
    }
    // Count translation requests, not transcript deltas or Chinese subtitles.
    if(requests++%blockSize===0)prefixTurns=recent.length;
    if(!recent.length&&!current.user&&!current.assistant)return {};
    return {captionContext:{recent,current},captionPrefix:prefixTurns};
  }
  function close(){
    closed=true;
    for(const turn of turns)turn.user=turn.assistant='';
    turns.length=requests=prefixTurns=0;
  }
  return {begin,append,forTranslation,close};
}
