import {profile,controls,specials,cueLimits,cueKeys,nextCue,customKey,ruleProblem} from '/avatar-options.js';

const $=id=>document.getElementById(id);
const each=(selector,fn)=>document.querySelectorAll(selector).forEach(fn);
const on=(id,fn)=>$(id).addEventListener('click',fn);
const pressed=(node,yes)=>node.setAttribute('aria-pressed',String(!!yes));
const token=location.hash.slice(1);
history.replaceState(null,'','/');
let list,selection,engines,current,draft,original,stage,abort,raf,pending=null,tab='frame',key='happy',busy=true;
let talk=false,listen=false,gestureAt=0,mark='idle';
const types={langcore:'LangCore',cubism:'Cubism'};
const errorText='请从电脑端重新打开「形象设置」';
function notice(text='',error=false){
  $('status').textContent=text;
  $('status').toggleAttribute('data-error',error);
}
function message(text=''){
  $('message').textContent=text;
  $('message').hidden=!text;
}
async function post(path,body={}){
  if(!/^[0-9a-f]{48}$/.test(token))throw Error(errorText);
  const binary=body instanceof Blob;
  const result=await fetch('/local/'+path,{method:'POST',cache:'no-store',redirect:'error',credentials:'omit',
    headers:{Authorization:'Bearer '+token,'Content-Type':binary?'application/octet-stream':'application/json'},
    body:binary?body:JSON.stringify(body)}).catch(()=>{throw Error(errorText)});
  if(!result.ok){
    const err=await result.json().catch(()=>({}));
    throw Error(err.message||errorText);
  }
  return path==='model'?result.arrayBuffer():result.json();
}
const saved=id=>list?.models.find(item=>item.id===id);
const missingWhale=()=>selection==='whale'&&!saved('whale');
const changed=()=>!!current&&!!draft&&(pending?.id===current.id||original!==JSON.stringify(profile(draft)));
function controlsState(updateNotice=true){
  const editing=!!stage&&!busy;
  const dirty=changed(),use=!selection&&!!current&&list.active!==current.id;
  $('save').disabled=!editing||(!dirty&&!use);
  $('save').querySelector('span').textContent=use?(dirty?'保存并使用':'使用此形象'):pending&&!saved(pending.id)?'添加到形象库':'保存设置';
  $('models').disabled=busy||!list?.models.length;
  $('import').disabled=busy||!engines||!(engines.langcore||engines.cubism);
  for(const id of ['talk','listen','restore'])$(id).disabled=!editing;
  document.querySelector('.pane').inert=!editing;
  document.body.classList.toggle('loading',!editing);
  if(updateNotice)notice(dirty?'修改尚未保存':use?'正在预览':'');
}
function refreshSelection(){
  const rows=[...list.models];
  if(pending&&!saved(pending.id))rows.push(pending);
  $('models').replaceChildren(...rows.map(m=>new Option(m.label,m.id)));
  if(current)$('models').value=current.id;
  else $('models').add(new Option(missingWhale()?'蓝鲸女仆未安装':'尚未导入形象','',true,true));
  $('badge').hidden=!current||current.id!==(selection||list.active);
  $('whaleInfo').hidden=current?.id!=='whale';
  if(selection)$('scope').textContent=selection===current?.id
    ?'当前伙伴已选用这个形象。保存只更新形象设置，形象库的默认选择不变。'
    :'这里可以预览和编辑形象。要更换当前伙伴的形象，请到伙伴设置中选择。';
}
on('whaleInfo',()=>$('whaleCredit').showModal());
function normal(){
  talk=listen=false;mark='idle';gestureAt=0;pressed($('talk'),false);pressed($('listen'),false);
  stage?.clear();
  each('#cues button',b=>pressed(b,false));
}
function loop(now){
  if(!stage||abort.signal.aborted)return;
  try{
    if(now-loop.last>32){
      const dt=Math.max(.001,Math.min(.06,(now-loop.last)/1000));
      loop.last=now;
      const progress=Math.min(1,(now-gestureAt)/1280);
      const state={expression:mark==='expressions'?key:'neutral',power:1,listen,think:false,talking:talk,
        gesture:mark==='gestures'&&progress<1?key:'none',progress,strength:1};
      const jaw=talk?Math.max(0,.42+.34*Math.sin(now*.021)+.19*Math.sin(now*.037)):0;
      const canvas=$('preview');canvas.dataset.shot=draft.view;
      stage.paint(dt,state,jaw,false,draft);
    }
    raf=requestAnimationFrame(loop);
  }catch{unload();message('这份形象暂时无法预览，可以换一个模型。');controlsState(false);notice('预览出错，原设置未改动',true);}
}
function unload(){
  abort?.abort();
  cancelAnimationFrame(raf);
  try{stage?.dispose();}catch{}
  const old=$('preview');
  if(stage)old.getContext('webgl2')?.getExtension('WEBGL_lose_context')?.loseContext();
  stage=null;
  const canvas=document.createElement('canvas');
  canvas.id='preview';old.replaceWith(canvas);
}
async function select(item){
  normal();unload();
  current=item;
  draft=profile(item?.settings);
  original=JSON.stringify(draft);
  busy=true;refreshSelection();controlsState(false);notice();
  $('meta').textContent='';
  tab='frame';buildFrame();
  if(!item){
    busy=false;controlsState(false);
    message(missingWhale()?'运行「安装环境.cmd」，选择「大肥鱼形象」，安装后重新打开形象设置。':
      engines.cubism||engines.langcore?'点「导入模型」，选择你的第一个形象。':'请先安装 Cubism 或 LangCore 组件。');
    return;
  }
  message('正在准备形象…');
  abort=new AbortController();
  const {signal}=abort;
  try{
    if(!engines[item.kind])throw Error('请先安装 '+types[item.kind]+' 组件');
    const bytes=await post('model',{id:item.id});
    const instance=await window.AstraStage($('preview'),item.kind,bytes,signal);
    if(signal.aborted){instance.dispose();return;}
    stage=instance;
    const info=stage.details;
    $('meta').textContent=[types[item.kind],info.parameters.length+' 个参数',
      info.expressions.length?info.expressions.length+' 个模型表情':'9 种基础表情',
      info.motions.length?info.motions.length+' 段模型动作':'5 种基础动作'].join(' · ');
    showTab('frame');message();loop.last=0;loop(performance.now());
    busy=false;controlsState();
  }catch(e){
    if(signal.aborted)return;
    busy=false;controlsState(false);
    message('预览失败。请确认模型文件完整，浏览器已开启硬件加速。');
    notice(/^[\u4e00-\u9fa5]/.test(e.message)?e.message:'模型加载失败，原形象已保留',true);
  }
}
function confirmDiscard(){
  if(!changed())return Promise.resolve(true);
  const d=$('discard');d.returnValue='';
  return new Promise(resolve=>{d.addEventListener('close',()=>resolve(d.returnValue==='ok'),{once:true});d.showModal();});
}
$('models').onchange=async e=>{
  const next=saved(e.target.value);
  if(!next||busy||!await confirmDiscard()){refreshSelection();return;}
  pending=null;
  await select(next);
};
on('save',async()=>{
  if(!stage||busy)return;
  busy=true;controlsState(false);notice('正在保存…');
  try{
    const id=current.id;
    list=await post('save',{id,label:current.label,settings:draft,activate:!selection,revision:list.revision});
    pending=null;current=saved(id);
    draft=profile(current.settings);original=JSON.stringify(draft);refreshSelection();
    notice(selection&&selection!==id?'已保存到形象库':'已保存，下次通话生效');
  }catch(e){notice(e.message,true);}
  finally{busy=false;controlsState(false);}
});
function slider(area,name,id,min,max,value,fn,suffix='%',step=1){
  const line=document.createElement('label'),input=document.createElement('input'),out=document.createElement('output');
  line.className='slider';line.htmlFor=id;
  input.type='range';input.id=id;input.min=min;input.max=max;input.step=step;input.value=value;
  input.setAttribute('aria-label',name);out.htmlFor.add(id);
  const render=()=>{out.textContent=Number(input.value)+suffix;input.setAttribute('aria-valuetext',out.textContent);};
  input.oninput=()=>{fn(Number(input.value));render();controlsState();};
  line.append(name,input,out);area.append(line);render();
}
function buildFrame(){
  each('[data-tab]',b=>pressed(b,b.dataset.tab===tab));
  $('frame').hidden=false;$('assign').hidden=$('parameters').hidden=true;
  each('[data-view]',b=>pressed(b,b.dataset.view===draft.view));
  const full=draft.view==='full',shape=draft[draft.view],sliders=$('sliders');
  sliders.replaceChildren();
  slider(sliders,'大小','zoom',40,full?100:230,shape.zoom,v=>shape.zoom=v);
  slider(sliders,'左右位置','moveX',-65,65,shape.x,v=>shape.x=v);
  slider(sliders,'上下位置','moveY',-65,65,shape.y,v=>shape.y=v);
  slider(sliders,'动作幅度','intensity',0,150,draft.intensity,v=>draft.intensity=v);
  $('shotHelp').textContent=full?'全身会自动留出边距，移动范围随大小调整。通话时可以临时切回近景。':'近景和全身分别保存构图，动作幅度共用。通话时可以临时切换。';
}
each('[data-view]',b=>b.onclick=()=>{draft.view=b.dataset.view;buildFrame();controlsState();});
on('reset',()=>{draft[draft.view]=profile()[draft.view];draft.intensity=100;buildFrame();controlsState();});
on('solo',()=>{
  const on=document.body.classList.toggle('solo');
  const button=$('solo');pressed(button,on);
  button.title=on?'退出放大':'放大预览';button.setAttribute('aria-label',button.title);
  document.querySelector('.workspace').inert=on;document.querySelector('header').inert=on;
});
addEventListener('keydown',e=>{if(e.key==='Escape'&&document.body.classList.contains('solo'))$('solo').click();});
on('talk',()=>{talk=!talk;pressed($('talk'),talk);});
on('listen',()=>{listen=!listen;pressed($('listen'),listen);});
on('restore',normal);

const paramName=p=>p.name&&p.name!==p.id?p.name+' · '+p.id:p.id;
function group(select,label,items,format,value){
  if(!items.length)return;
  const el=document.createElement('optgroup');el.label=label;
  items.forEach((p,i)=>el.append(new Option(format(p,i),value(p,i))));
  select.append(el);
}
function play(){
  mark=tab;gestureAt=performance.now();
  each('#cues button',b=>pressed(b,b.dataset.key===key));
}
const cueKind=()=>tab==='expressions'?'表情':'动作';
const directions={input:'你说话时',output:'她说话时',both:'双方说话时'};
const currentRules=()=>draft.rules[tab];
const isCustom=id=>customKey(tab,id);
const labelFor=id=>isCustom(id)?currentRules()[id].name:cueKeys[tab][id];
function updateButtons(){
  each('#cues button',b=>{
    const id=b.dataset.key,rule=currentRules()[id];
    b.toggleAttribute('data-mapped',!!draft[tab][id]||!!rule);
    b.toggleAttribute('data-paused',rule?.enabled===false);
    b.title=labelFor(id)+(rule?.enabled===false?'（已停用）':rule?' · '+directions[rule.side]+' · '+rule.when:'');
  });
}
function buildCues(){
  const rules=currentRules(),add=$('addCue');
  add.querySelector('span').textContent='新建'+cueKind();
  add.disabled=!nextCue(tab,rules);
  add.title=add.disabled?'每个形象最多添加 '+cueLimits.count+' 个自定义'+cueKind():'';
  $('cues').replaceChildren();
  for(const id of [...Object.keys(rules).filter(isCustom).reverse(),...Object.keys(cueKeys[tab])]){
    const b=document.createElement('button'),label=document.createElement('span');
    label.textContent=labelFor(id);b.append(label);b.dataset.key=id;
    if(Object.hasOwn(specials,id))b.dataset.special='';
    if(isCustom(id))b.dataset.custom='';
    b.onclick=()=>{stage.clear();key=id;showAction();play();};
    $('cues').append(b);
  }
  const box=$('cues'),button=box.querySelector('button[data-key="'+key+'"]');
  box.scrollTop=0;
  if(button)box.scrollTop=Math.max(0,button.getBoundingClientRect().bottom-box.getBoundingClientRect().bottom+5);
}
const motionPattern=choice=>choice?.pattern||(key==='tail_wag'&&/sway|angle|swing|wag/i.test(choice?.id)?'swing':'pulse');
function bindingValue(choice){
  if(!choice)return 'auto';
  if(choice.kind==='expression'||choice.kind==='motion')return 'item:'+choice.index;
  if(choice.kind==='param'||choice.kind==='preset')return choice.kind+':'+choice.id;
  return choice.kind;
}
function bindingFrom(value,previous){
  if(previous&&value===bindingValue(previous))return previous;
  if(value==='off')return {kind:'off'};
  if(value.startsWith('item:'))return {kind:tab==='expressions'?'expression':'motion',index:Number(value.slice(5))};
  if(value.startsWith('preset:'))return {kind:'preset',id:value.slice(7)};
  if(value.startsWith('param:')){
    const id=value.slice(6),p=stage.details.parameters.find(item=>item.id===id);
    return {kind:'param',id,value:p?.initial??p?.max??1};
  }
}
function fillTargets(input,id,choice){
  const face=tab==='expressions',items=stage.details[face?'expressions':'motions'];
  const special=!face&&Object.hasOwn(specials,id);
  if(isCustom(id)){
    input.replaceChildren();
    if(!choice)input.add(new Option('选择'+cueKind()+'或指定参数',''));
  }else if(special)input.replaceChildren(new Option('不启用','auto'));
  else input.replaceChildren(new Option('默认 · '+labelFor(id),'auto'),new Option('不触发','off'));
  let suggested;
  if(special){
    const match={tail_wag:/tail.*(sway|swing|wag)|尾巴|尾摆/i,spread_wings:/wing.*(open|spread)|展翅/i,bristle:/bristle|炸毛/i}[id];
    suggested=stage.details.parameters.find(p=>match.test(paramName(p)));
    if(suggested)input.add(new Option('推荐 · '+paramName(suggested),'param:'+suggested.id));
  }
  group(input,face?'模型表情':'模型动作',items,x=>x.name,(_,i)=>'item:'+i);
  if(isCustom(id)){
    const presets=Object.keys(cueKeys[tab]).filter(k=>k!=='neutral'&&!Object.hasOwn(specials,k));
    group(input,'基础'+cueKind(),presets,k=>cueKeys[tab][k],k=>'preset:'+k);
  }
  group(input,'指定参数',stage.details.parameters.filter(p=>p!==suggested),paramName,p=>'param:'+p.id);
  input.value=isCustom(id)&&!choice?'':bindingValue(choice);
}
function showAction(){
  const choice=draft[tab][key],face=tab==='expressions',special=Object.hasOwn(specials,key);
  const rule=currentRules()[key],custom=isCustom(key);
  fillTargets($('action'),key,choice);
  const area=$('valueBox');area.replaceChildren();area.hidden=choice?.kind!=='param';
  if(!area.hidden){
    const p=stage.details.parameters.find(x=>x.id===choice.id);
    const lo=p?.min??-1,hi=p?.max??1;
    slider(area,'目标值','value',lo,hi,choice.value,v=>{choice.value=v;play();},'',hi-lo>5 ? .1:.01);
  }
  $('patternBox').hidden=face||area.hidden;
  if(!$('patternBox').hidden)$('pattern').value=motionPattern(choice);
  updateButtons();
  const inactive=choice?.kind==='off'||special&&!choice;
  $('ruleSummary').hidden=!rule;
  $('ruleEnabled').hidden=!custom;
  if(rule){
    $('ruleWho').textContent=directions[rule.side]+' · 触发条件';
    $('ruleText').textContent=rule.when;
    $('ruleEnabled').setAttribute('aria-checked',String(rule.enabled));
    $('ruleEnabled').setAttribute('aria-label','通话中启用'+rule.name);
    $('ruleEnabled').textContent=rule.enabled?'已启用':'已停用';
  }
  $('editRule').hidden=key==='neutral'||(!rule&&inactive);
  $('editRule').querySelector('span').textContent=custom?'编辑'+cueKind():rule?'编辑触发条件':'设置触发条件';
  const help=$('mapHelp');
  help.textContent=inactive?'绑定模型素材或指定参数后，就可以设置触发条件。':
    !draft.intensity?'当前动作幅度为零。请在「画面」里调高幅度。':
    rule?(rule.enabled?'':'已暂停自动触发，仍可在这里预览。'):
    key==='neutral'?'没有匹配的情绪时使用自然状态。':
    face?'可选用基础表情、模型表情或指定参数。未设置条件时，沿用默认判断。':
    special?'绑定后，开启「随对话做表情」即可自动触发。建议用全身预览。':
    '选择动作即可预览。通话中，选中的动作会替代对应手势。模型里的声音不会播放。';
  help.hidden=!help.textContent;
}
$('action').onchange=()=>{
  const binding=bindingFrom($('action').value,draft[tab][key]);
  if(binding)draft[tab][key]=binding;else delete draft[tab][key];
  stage.clear();showAction();play();controlsState();
};
$('pattern').onchange=()=>{
  draft[tab][key].pattern=$('pattern').value;stage.clear();play();controlsState();
};
on('try',()=>{stage.clear();play();});
on('ruleEnabled',()=>{
  const rule=currentRules()[key];rule.enabled=!rule.enabled;showAction();controlsState();
});
function confirmChange(title,detail,action){
  const d=$('confirmCue');d.returnValue='';
  $('confirmTitle').textContent=title;$('confirmBody').textContent=detail;$('confirmAction').textContent=action;
  return new Promise(resolve=>{d.addEventListener('close',()=>resolve(d.returnValue==='ok'),{once:true});d.showModal();});
}
function refreshCues(){
  stage.clear();buildCues();showAction();play();controlsState();
}
on('resetMap',async()=>{
  const keys=Object.keys(cueKeys[tab]),rules=currentRules(),defaults=profile(current.defaults);
  if(!keys.some(id=>rules[id]||draft[tab][id]||defaults[tab][id]))return;
  if(!await confirmChange('重置预设'+cueKind()+'？','预设的绑定和触发条件将恢复默认。你新建的'+cueKind()+'会保留。','重置'))return;
  for(const id of keys){delete draft[tab][id];delete rules[id];}
  Object.assign(draft[tab],defaults[tab]);
  Object.assign(rules,defaults.rules[tab]);
  refreshCues();
});
let editingCue;
function ruleMessage(text=''){
  $('ruleError').textContent=text;$('ruleError').hidden=!text;
}
function countCondition(){
  $('ruleCount').textContent=$('ruleWhen').value.length+' / '+cueLimits.when;
  ruleMessage();
}
function editCue(create){
  const id=create?nextCue(tab,currentRules()):key;
  if(!id)return;
  const custom=isCustom(id),rule=currentRules()[id],name=$('ruleName'),when=$('ruleWhen');
  const face=tab==='expressions';
  editingCue=id;
  $('ruleTitle').textContent=custom?(create?'新建':'编辑')+cueKind():labelFor(id)+'的触发条件';
  name.disabled=$('nameBox').hidden=!custom;name.value=rule?.name??'';
  name.maxLength=cueLimits.name;name.placeholder=face?'例如，偷吃被抓包':'例如，心虚甩尾';
  when.value=rule?.when??'';when.maxLength=cueLimits.when;
  when.placeholder=face?'例如，对方拿出她偷吃点心的证据，她心虚地脸红。':'例如，被对方当场拆穿偷吃蛋糕时，心虚地甩两下尾巴。';
  $('ruleForm').elements.namedItem('side').value=rule?.side??'both';
  const target=$('ruleTarget');
  target.disabled=$('ruleTargetBox').hidden=!custom;
  if(custom)fillTargets(target,id,draft[tab][id]);
  $('applyRule').textContent=create?'添加并预览':'应用并预览';
  $('deleteCue').hidden=!rule;
  $('deleteCue').textContent=custom?'删除'+cueKind():current.defaults?.rules[tab]?.[id]?'清除触发条件':'恢复默认条件';
  countCondition();$('ruleDialog').showModal();
  (custom?name:when).focus();
}
on('addCue',()=>editCue(true));
on('editRule',()=>editCue(false));
on('cancelRule',()=>$('ruleDialog').close());
$('ruleWhen').oninput=countCondition;
$('ruleName').oninput=()=>ruleMessage();
$('ruleForm').onsubmit=event=>{
  event.preventDefault();
  const id=editingCue,custom=isCustom(id),rules=currentRules();
  const rule={name:custom?$('ruleName').value.trim():labelFor(id),when:$('ruleWhen').value.trim(),
    side:$('ruleForm').elements.namedItem('side').value,enabled:rules[id]?.enabled??true};
  const error=ruleProblem(tab,id,rule,rules);
  if(error){ruleMessage(error);return;}
  if(custom){
    const binding=bindingFrom($('ruleTarget').value,draft[tab][id]);
    if(!binding){ruleMessage('请选择触发时使用的'+cueKind()+'或参数');return;}
    draft[tab][id]=binding;
  }
  rules[id]=rule;key=id;
  $('ruleDialog').close();refreshCues();
};
on('deleteCue',async()=>{
  const id=editingCue,custom=isCustom(id);
  if(custom&&!await confirmChange('删除「'+labelFor(id)+'」？','此操作只移除当前形象的这条联动。原模型文件不会改变。','删除'))return;
  delete currentRules()[id];
  if(custom){delete draft[tab][id];key=tab==='expressions'?'happy':'nod';}
  $('ruleDialog').close();refreshCues();
});
function buildLinks(){
  const box=$('links'),params=stage.details.parameters;
  box.replaceChildren();
  for(const [role,name] of Object.entries(controls)){
    const label=document.createElement('label'),select=document.createElement('select');
    const auto=stage.details.auto?.[role]||params.find(p=>p.id===role)?.id;
    select.setAttribute('aria-label',name);select.dataset.role=role;
    select.add(new Option(auto?'自动 · '+auto:'未识别',''));
    group(select,'可用参数',params,paramName,p=>p.id);
    select.value=draft.links[role]||'';
    select.onchange=()=>{if(select.value)draft.links[role]=select.value;else delete draft.links[role];controlsState();};
    label.append(name,select);box.append(label);
  }
}
on('resetLinks',()=>{draft.links={};buildLinks();controlsState();});
function showTab(name){
  tab=name;normal();
  each('[data-tab]',b=>pressed(b,b.dataset.tab===name));
  $('frame').hidden=name!=='frame';$('parameters').hidden=name!=='parameters';
  $('assign').hidden=!['expressions','gestures'].includes(name);
  if(name==='frame')buildFrame();
  else if(name==='parameters')buildLinks();
  else{
    const face=name==='expressions';
    $('assignTitle').textContent=cueKind()+'联动';
    key=face?'happy':'nod';
    buildCues();showAction();play();

  }
}
each('[data-tab]',b=>b.onclick=()=>{if(stage&&!busy)showTab(b.dataset.tab);});

// Only collect resources mentioned by the chosen descriptor. Directory
// listings, other models, licenses, audio and executable files stay outside.
function normalized(name){
  if(typeof name!=='string')throw Error('模型引用的文件路径不正确');
  const key=name.replaceAll('\\','/').replace(/^(\.\/)+/,'').normalize('NFC');
  if(!key||key.split('/').some(s=>!s||s==='..'||s==='.'||/[:?#%\u0000-\u001f]/.test(s)))throw Error('请选择引用文件都在同一目录下的模型');
  return key;
}
async function collect(entry,all){
  const slash=entry.lastIndexOf('/')+1,base=entry.slice(0,slash),name=entry.slice(slash);
  const chosen=new Map();
  function link(raw,optional=false,ext=/\.(json|png|moc3)$/i){
    if(!raw&&optional)return;
    const key=normalized(raw),f=all.get(base+key);
    if(!ext.test(key))throw Error('模型引用了不支持的文件类型');
    if(!f){if(optional)return;throw Error('缺少文件 '+key);}
    if(!f.size||f.size>48*1024*1024)throw Error('模型内有空文件或单个素材超过 48 MB');
    chosen.set(key,f);
    return f;
  }
  async function read(f){
    if(!f||f.size>4*1024*1024)throw Error('模型说明文件缺失或过大');
    try{return JSON.parse(await f.text());}catch{throw Error('无法读取 '+f.name);}
  }
  const data=await read(link(name));
  if(name==='pack.json'||name==='rig.json'){
    const rig=name==='rig.json'?data:await read(link(data.rig||'rig.json'));
    if(!Array.isArray(rig.parts))throw Error('缺少 LangCore 图层');
    for(const p of rig.parts)link(p.src,false,/\.png$/i);
  }else{
    const refs=data.FileReferences;
    if(!refs||!Array.isArray(refs.Textures))throw Error('无法识别 Cubism 模型描述');
    link(refs.Moc,false,/\.moc3$/i);
    for(const p of refs.Textures)link(p,false,/\.png$/i);
    for(const f of [refs.Pose,refs.Physics])if(f)link(f,false,/\.json$/i);
    link(refs.DisplayInfo,true,/\.json$/i);
    for(const e of refs.Expressions??[])link(e.File,false,/\.json$/i);
    for(const list of Object.values(refs.Motions??{}))if(Array.isArray(list))for(const m of list)link(m.File,true,/\.json$/i);
  }
  const header=new TextEncoder().encode(JSON.stringify({entry:name,files:[...chosen].map(([k,v])=>[k,v.size])}));
  const prefix=new ArrayBuffer(4);new DataView(prefix).setUint32(0,header.length,true);
  const blob=new Blob([prefix,header,...chosen.values()],{type:'application/octet-stream'});
  if(blob.size>128*1024*1024)throw Error('模型包不能超过 128 MB');
  return blob;
}
let selectedFiles;
function fileFailure(e){
  busy=false;controlsState(false);
  notice(e.message||'无法导入形象',true);
}
async function loadLocal(path){
  $('picker').close();
  if(!selectedFiles||!path)return;
  busy=true;controlsState(false);notice('正在检查本地文件…');
  try{
    const blob=await collect(path,selectedFiles);
    const item=await post('import',blob);
    const existing=saved(item.id);
    // Keep the new, verified copy saveable even if this is the active model.
    // Reimporting can restore missing or damaged bytes without losing mappings.
    pending=item;
    await select(existing||item);
    if(existing&&stage)notice('已保留原设置，保存后更新本机副本');
  }catch(e){fileFailure(e);}
  finally{selectedFiles=null;$('folder').value='';}
}
function scan(files){
  const all=new Map();
  for(const f of files){
    const path=f.webkitRelativePath||f.name;
    if(!/\.(moc3|json|png)$/i.test(path))continue;
    const key=path.normalize('NFC');
    if(all.has(key))throw Error('模型文件重名，请选择单个模型目录');
    all.set(key,f);
  }
  selectedFiles=all;
  const items=[...all.keys()].filter(s=>/\.model3\.json$/i.test(s)||s.endsWith('/pack.json')||
    (s.endsWith('/rig.json')&&!all.has(s.slice(0,-8)+'pack.json')));
  if(!items.length)throw Error('没有找到 .model3.json、pack.json 或 rig.json');
  if(items.length===1)return void loadLocal(items[0]);
  $('candidates').replaceChildren(...items.map(k=>new Option(k,k)));
  $('candidates').hidden=false;
  $('fileHelp').textContent='找到了多个模型，选择本次要预览的一个。';
  $('browse').textContent='预览模型';
}
on('import',async()=>{
  if(busy||!await confirmDiscard())return;
  selectedFiles=null;$('folder').value='';
  $('candidates').hidden=true;
  $('fileHelp').textContent='选择解压后的模型文件夹，包含 '+[engines.cubism?'.model3.json':'',engines.langcore?'pack.json 或 rig.json':''].filter(Boolean).join(' 或 ')+'。';
  $('browse').textContent='选择文件夹';
  $('picker').showModal();
});
on('browse',()=>{
  if(!$('candidates').hidden)void loadLocal($('candidates').value);
  else $('folder').click();
});
$('folder').onchange=()=>{
  if(!$('folder').files.length)return;
  try{scan($('folder').files);}catch(e){$('picker').close();fileFailure(e);}
};
$('picker').addEventListener('close',()=>{if(!busy){selectedFiles=null;$('folder').value='';}});
addEventListener('beforeunload',event=>{if(changed()){event.preventDefault();event.returnValue='';}});
addEventListener('pagehide',()=>{abort?.abort();cancelAnimationFrame(raf);stage?.dispose();},{once:true});
try{
  list=await post('list');engines=list.engines;selection=list.selection;
  await select(missingWhale()?null:saved(selection)||saved(list.active)||list.models.find(m=>engines[m.kind])||list.models[0]||null);
}catch(e){notice(e.message,true);message(errorText);}
