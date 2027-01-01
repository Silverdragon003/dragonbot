// Shared between the local editor, the on-disk library and the call renderer.
// Only hand-written cue labels and conditions may become choice descriptions.
// Keep these separate from model resources and the public render profile.
export const emotions={neutral:'自然',happy:'开心',tender:'温柔',smug:'得意',shy:'害羞',annoyed:'嫌弃',amused:'憋笑',concerned:'担心',surprised:'惊讶'};
export const specials={tail_wag:'摇尾巴',spread_wings:'展开翅膀',bristle:'炸毛'};
export const gestures={nod:'点头',shake:'摇头',tilt:'歪头',look_away:'移开视线',lean:'凑近',...specials};
export const enabledSpecials=raw=>raw?.intensity===0?[]:Object.keys(specials).filter(k=>['param','motion'].includes(raw?.gestures?.[k]?.kind));
export const controls={
  ParamMouthOpenY:'张嘴',ParamMouthForm:'嘴角',ParamEyeLOpen:'左眼开合',ParamEyeROpen:'右眼开合',
  ParamEyeBallX:'左右看',ParamEyeBallY:'上下看',ParamAngleX:'转头',ParamAngleY:'抬头',ParamAngleZ:'歪头',
  ParamBrowLY:'左眉',ParamBrowRY:'右眉',ParamCheek:'脸红',ParamCheekPuff:'鼓脸'
};
export const cueLimits={count:128,name:24,when:160};
export const cueKeys={expressions:emotions,gestures};
const families=Object.keys(cueKeys);
const tags={expressions:'face_',gestures:'move_'};
export function customKey(tab,key){
  if(typeof key!=='string'||!Object.hasOwn(tags,tab)||!key.startsWith(tags[tab]))return false;
  const suffix=key.slice(tags[tab].length);
  return /^[1-9]\d*$/.test(suffix)&&Number(suffix)<=cueLimits.count;
}
export function nextCue(tab,rules){
  for(let i=1;i<=cueLimits.count;i++)if(!Object.hasOwn(rules,tags[tab]+i))return tags[tab]+i;
  return '';
}
const obj=v=>v&&typeof v==='object'&&!Array.isArray(v)?v:{};
const num=(value,min,max,fallback)=>Number.isFinite(value)?Math.min(max,Math.max(min,value)):fallback;
const param=value=>typeof value==='string'&&/^[\p{L}\p{N}_. -]{1,128}$/u.test(value)&&!Object.hasOwn(Object.prototype,value)?value:'';
const frame=(raw,full=false)=>{
  const v=obj(raw);
  return {zoom:num(v.zoom,40,full?100:230,100),x:num(v.x,-65,65,0),y:num(v.y,-65,65,0)};
};
const clean=s=>typeof s==='string'?s.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,' ').trim():'';
const comparable=s=>clean(s).normalize('NFKC').toLowerCase();
export function ruleProblem(tab,key,rule,rules={}){
  const custom=customKey(tab,key),n=clean(rule?.name),w=clean(rule?.when);
  if(!custom&&(!Object.hasOwn(cueKeys,tab)||!Object.hasOwn(cueKeys[tab],key)||key==='neutral'))return '未知的联动项';
  if(rule?.enabled!==undefined&&typeof rule.enabled!=='boolean')return '启用状态无效';
  if(custom){
    if(!n||n.length>cueLimits.name)return '请填写不超过 '+cueLimits.name+' 字的名称';
    if(Object.values(cueKeys[tab]).some(v=>comparable(v)===comparable(n))||
      Object.entries(rules).some(([k,r])=>k!==key&&comparable(r?.name)===comparable(n)))return '这个名称已经用过了';
  }
  if(!w||w.length>cueLimits.when)return '请填写不超过 '+cueLimits.when+' 字的触发条件';
  if(!['both','input','output'].includes(rule?.side))return '请选择听谁说话时触发';
  return '';
}
function mapActions(raw,tab,kind){
  const map={};
  for(const [key,value] of Object.entries(obj(raw))){
    const custom=customKey(tab,key);
    if(!custom&&!Object.hasOwn(cueKeys[tab],key))continue;
    const a=obj(value);
    if(a.kind==='param'&&param(a.id))map[key]={kind:'param',id:a.id,value:num(a.value,-10000,10000,1)};
    if(a.kind===kind&&Number.isSafeInteger(a.index)&&a.index>=0&&a.index<128)map[key]={kind,index:a.index};
    if(map[key]?.kind==='param'&&tab==='gestures'&&['swing','pulse'].includes(a.pattern))map[key].pattern=a.pattern;
    if(custom&&a.kind==='preset'&&typeof a.id==='string'&&Object.hasOwn(cueKeys[tab],a.id)&&!Object.hasOwn(specials,a.id)&&a.id!=='neutral')
      map[key]={kind:'preset',id:a.id};
    if(!custom&&a.kind==='off')map[key]={kind:'off'};
  }
  return map;
}
function cleanRules(raw,tab,actions){
  const rules={};
  for(const [key,rule] of Object.entries(obj(raw))){
    if(ruleProblem(tab,key,rule,rules))continue;
    const custom=customKey(tab,key);
    if(custom&&!actions[key])continue;
    rules[key]={name:custom?clean(rule.name):cueKeys[tab][key],when:clean(rule.when),side:rule.side,enabled:rule.enabled!==false};
  }
  return rules;
}
export function profile(raw){
  const v=obj(raw),links={};
  for(const key of Object.keys(controls)){
    const id=param(obj(v.links)[key]);
    if(id)links[key]=id;
  }
  const expressions=mapActions(v.expressions,'expressions','expression'),gestures=mapActions(v.gestures,'gestures','motion');
  const rules={expressions:cleanRules(v.rules?.expressions,'expressions',expressions),
    gestures:cleanRules(v.rules?.gestures,'gestures',gestures)};
  return {view:v.view==='full'?'full':'portrait',portrait:frame(v.portrait),full:frame(v.full,true),
    intensity:num(v.intensity,0,150,100),links,expressions,gestures,rules};
}
// Reject malformed edits instead of silently saving a partial rule set. Reading
// an older or damaged profile still falls back to validated bindings above.
export function savedProfile(raw){
  const result=profile(raw);
  for(const tab of families){
    for(const [key,rule] of Object.entries(obj(raw?.rules?.[tab]))){
      const problem=ruleProblem(tab,key,rule,result.rules[tab]);
      if(problem)throw Error(problem);
      if(!Object.hasOwn(result.rules[tab],key))throw Error('请为自定义项选择有效的表情、动作或参数');
    }
    for(const key of Object.keys(result[tab])){
      if(customKey(tab,key)&&!result.rules[tab][key])throw Error('自定义项缺少触发条件');
    }
  }
  return result;
}
// The call page only needs the bindings. Avoid copying rule text or labels to
// a phone, including via the authenticated invitation metadata.
export function renderProfile(raw){
  const {rules,...view}=profile(raw);
  for(const tab of families)for(const key of Object.keys(view[tab])){
    if(customKey(tab,key)&&!rules[tab][key]?.enabled)delete view[tab][key];
  }
  return view;
}
// Only explicitly configured rules can leave the loopback editor. No model
// filenames, imported labels, rig parameters, or browser-supplied rules.
export function activeRules(raw,mode){
  if(!['full','reduced'].includes(mode)||!raw?.rules)return;
  const settings=profile(raw),out={expressions:{},gestures:{}};
  if(settings.intensity===0)return;
  for(const tab of families){
    if(tab==='gestures'&&mode!=='full')continue;
    for(const [key,rule] of Object.entries(settings.rules[tab])){
      const binding=settings[tab][key];
      if(!rule.enabled||binding?.kind==='off'||(Object.hasOwn(specials,key)&&!binding))continue;
      out[tab][key]=rule;
    }
  }
  if(families.some(tab=>Object.keys(out[tab]).length))return out;
}
// This adapter is for the pinned LangCore renderer. Cubism reports its own
// parameter ranges and display names through the model API.
const langNames={...controls,ParamTailSway:'摆尾',ParamAhoge:'呆毛',ParamCatEarBounce:'耳朵弹动',ParamEyeStarry:'星星眼',
  ParamArmL:'左臂',ParamArmR:'右臂',ParamBodyAngleX:'转身',ParamBodyAngleY:'身体前后倾',ParamBodyAngleZ:'身体侧倾',
  ParamBodyPosZ:'凑近',ParamEyeLSmile:'左眼笑意',ParamEyeRSmile:'右眼笑意',ParamMouthTongueOut:'吐舌',
  ParamMouthPucker:'噘嘴',ParamBrowLAngle:'左眉角度',ParamBrowRAngle:'右眉角度',ParamBreath:'呼吸',
  ParamHairFront:'刘海',ParamSkirtSway:'裙摆',ParamRibbonSway:'丝带'};
export function langParameter(id){
  let min=-1,max=1;
  if(/^ParamAngle[XYZ]$/.test(id))max=30;
  else if(/^ParamBodyAngle[XYZ]$/.test(id))max={X:15,Y:10,Z:12}[id.at(-1)];
  else if(/^Param(Eye[LR]Open)$/.test(id)){min=0;max=1.25;}
  else if(id==='ParamCatEarGlow'){min=0;max=1.5;}
  else if(/^Param(Hair|Ahoge|CatEarBounce|EyeJelly|LashWiggle|SkirtSway|RibbonSway|TailSway|Bust)/.test(id))max=1.2;
  else if(/^Param(Eye[LR]Smile|EyeStarry|Mouth(?!X$|Form$)|NoseSneer|Cheek|Breath)/.test(id))min=0;
  return {id,name:langNames[id],min:min===0?0:-max,max,initial:max>5?max/2:1};
}
export const blend=(x,y,power)=>x+(y-x)*Math.min(1,Math.max(0,power));
export const pulse=s=>Math.sin(Math.PI*s.progress)**2*s.strength;
export function mapping(state,preset){
  const face=preset.expressions[state.expression],act=preset.gestures[state.gesture];
  return {face,act,state:{...state,expression:face?.kind==='preset'?face.id:face?'neutral':state.expression,
    gesture:act?.kind==='preset'?act.id:act?'none':state.gesture,
    strength:state.strength*preset.intensity/100,power:state.power*preset.intensity/100}};
}
export function overrides(state,settings,expressions,apply){
  const face=settings.expressions[state.expression],act=settings.gestures[state.gesture];
  const power=state.expression==='neutral'?1:state.power*settings.intensity/100;
  if(face?.kind==='expression')for(const p of expressions[face.index]?.params??[])apply(p.id,p.value,power,p.blend);
  if(face?.kind==='param')apply(face.id,face.value,power);
  if(act?.kind==='param'){
    const wag=act.pattern==='swing'||(!act.pattern&&state.gesture==='tail_wag'&&/sway|angle|swing|wag/i.test(act.id));
    apply(act.id,wag?act.value*Math.sin(state.progress*Math.PI*5):act.value,pulse(state)*settings.intensity/100);
  }
}
// A close portrait can be artistically cropped. Full-body offsets stay inside
// the free margins, even when the canvas changes aspect ratio mid-call.
export function placement(frame,view,w,h,fitW,fitH){
  const x=frame.x/100*w,y=frame.y/100*h;
  if(view!=='full')return [x,y];
  const gapX=Math.max(0,(w-fitW)/2-1),gapY=Math.max(0,(h-fitH)/2-1);
  return [Math.max(-gapX,Math.min(gapX,x)),Math.max(-gapY,Math.min(gapY,y))];
}
