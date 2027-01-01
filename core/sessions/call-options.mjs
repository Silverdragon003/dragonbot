// The two sources have independent settings, with the same pixel limits.
const edgeRange=Object.freeze({min:320,max:1728,unit:'像素'});
export const callRanges=Object.freeze({
  callMinutes:Object.freeze({min:1,max:60}),
  inviteMinutes:Object.freeze({min:1,max:1440}),
  asrPauseMs:Object.freeze({min:100,max:5000,unit:'毫秒'}),
  sightActive:Object.freeze({min:1,max:300,decimals:1}),
  sightIdle:Object.freeze({min:1,max:300,decimals:1}),
  sightCameraEdge:edgeRange,sightScreenEdge:edgeRange,
  topicQuiet:Object.freeze({min:3,max:60}),
  topicInterval:Object.freeze({min:15,max:300}),
  topicCooldown:Object.freeze({min:0,max:600})
});
export const defaults=Object.freeze({
  callMinutes:15,inviteMinutes:5,callTiming:false,modelStreaming:false,audioStreaming:true,
  topicsEnabled:true,topicIdeas:false,topicQuiet:6,topicInterval:30,topicCooldown:30,
  sightActive:2.5,sightIdle:6,sightCameraEdge:720,sightScreenEdge:1728,
  asrPauseMs:600
});
export const defaultInviteMs=defaults.inviteMinutes*60000;
export const maxInviteMs=callRanges.inviteMinutes.max*60000;
export const defaultDuration=defaults.callMinutes*60000;
export const longestDuration=callRanges.callMinutes.max*60000;

// Keep per-minute limits. Longer sessions get proportionally more room for
// completed turns, translated subtitles and local speech segments.
export const sessionBudget=(standard,duration=defaultDuration)=>
  Math.ceil(standard*Math.max(1,Math.min(duration,longestDuration)/defaultDuration));

export function acceptsPolicyOption(name,value){
  if(typeof name!=='string')return false;
  if(Object.hasOwn(callRanges,name)){
    const {min,max,decimals=0}=callRanges[name];
    return Number.isFinite(value)&&value>=min&&value<=max&&Number.isSafeInteger(value*10**decimals);
  }
  if(['callTiming','modelStreaming','audioStreaming','topicsEnabled','topicIdeas'].includes(name))return typeof value==='boolean';
  return false;
}
const valueFor=(prefs,name)=>acceptsPolicyOption(name,prefs?.[name])?prefs[name]:defaults[name];

export function sightPolicy(prefs){
  const ms=key=>Math.round(valueFor(prefs,key)*1000);
  return {activeMs:ms('sightActive'),idleMs:ms('sightIdle')};
}

const retryMs=Object.freeze([30000,90000,180000]);
export function topicPolicy(prefs={},duration=defaultDuration){
  const [topicsEnabled,topicIdeas,topicQuiet,topicInterval,topicCooldown]=
    ['topicsEnabled','topicIdeas','topicQuiet','topicInterval','topicCooldown'].map(key=>valueFor(prefs,key));
  const intervalMs=topicInterval*1000;
  return {enabled:topicsEnabled,ideas:topicIdeas,quietMs:topicQuiet*1000,intervalMs,cooldownMs:topicCooldown*1000,retryMs,sceneGapMs:60000,
    limit:Math.ceil(Math.min(duration,longestDuration)/intervalMs)};
}
