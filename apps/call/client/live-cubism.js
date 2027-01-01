// Browser adapter for the separately installed Cubism SDK for Web. The only
// network-capable entry points are these two fixed same-origin script URLs.
import {mapping,overrides,blend,placement} from '/avatar-options.js';
const clamp=(x,lo,hi)=>Math.min(hi,Math.max(lo,x));
const pause=()=>new Promise(resolve=>setTimeout(resolve,20));
let initializing;
async function init(){
  await new Promise((resolve,reject)=>{
    const script=document.createElement('script');
    script.onload=resolve;script.onerror=()=>reject(Error('Cubism Core 没有加载成功'));
    script.src='/cubism-core.js';document.head.append(script);
  });
  for(let i=0;;i++){
    try{if(window.Live2DCubismCore.Version.csmGetVersion()>0)break;}catch{}
    if(i>=200)throw Error('Cubism Core 启动超时');
    await pause();
  }
  const sdk=await import('/cubism-framework.js');
  if(!sdk.CubismFramework.startUp())throw Error('Cubism 组件无法启动');
  sdk.CubismFramework.initialize();
  return sdk;
}
const toBuffer=o=>new TextEncoder().encode(JSON.stringify(o)).buffer;
const normalized=s=>s.toLowerCase().replace(/[^a-z0-9]/g,'');
const meanings={
  ParamAngleX:30,ParamAngleY:30,ParamAngleZ:30,ParamEyeBallX:1,ParamEyeBallY:1,
  ParamBodyAngleX:10,ParamBodyAngleY:10,ParamBodyAngleZ:10,ParamBodyPosZ:1,
  ParamEyeLOpen:1,ParamEyeROpen:1,ParamEyeLSmile:1,ParamEyeRSmile:1,ParamBrowLY:1,ParamBrowRY:1,
  ParamBrowLAngle:1,ParamBrowRAngle:1,ParamCheek:1,ParamCheekPuff:1,ParamMouthOpenY:1,
  ParamMouthForm:1,ParamMouthFunnel:1,ParamMouthPucker:1,ParamMouthX:1,ParamBreath:1
};
const unipolar=new Set(['ParamMouthOpenY','ParamMouthFunnel','ParamMouthPucker','ParamEyeLSmile','ParamEyeRSmile','ParamCheek','ParamCheekPuff','ParamBreath']);
function controls(model,header){
  const parameters=[],byId=new Map(),auto={},lower=new Map();
  for(let i=0;i<model.getParameterCount();i++){
    const id=model.getParameterId(i).getString();
    const p={id,index:i,name:header.names?.[id]||'',min:model.getParameterMinimumValue(i),max:model.getParameterMaximumValue(i),base:model.getParameterDefaultValue(i)};
    parameters.push(p);byId.set(id,p);lower.set(normalized(id),id);
  }
  for(const id of Object.keys(meanings)){
    const match=lower.get(normalized(id));
    if(match)auto[id]=match;
  }
  const group=key=>(header.groups?.[key]??[]).filter(k=>byId.has(k));
  const eyes=group('EyeBlink'),lips=group('LipSync');
  auto.ParamEyeLOpen??=eyes[0];auto.ParamEyeROpen??=eyes[1]||eyes[0];
  auto.ParamMouthOpenY??=lips[0];
  const apply=(id,value,weight,op='Overwrite')=>{
    const p=byId.get(id);
    if(!p||!Number.isFinite(value))return;
    const old=model.getParameterValueByIndex(p.index);
    const target=op==='Add'?old+value:op==='Multiply'?old*value:value;
    model.setParameterValueByIndex(p.index,clamp(blend(old,target,weight),p.min,p.max));
  };
  function put(key,value,settings){
    const id=settings.links[key]||auto[key],p=byId.get(id);
    if(!p)return;
    const range=meanings[key],x=clamp(value/range,-1,1.3);
    const eye=key==='ParamEyeLOpen'||key==='ParamEyeROpen';
    const upper=eye&&p.base>p.min?p.base:p.max;
    const target=unipolar.has(key)||eye?p.min+(upper-p.min)*x:p.base+x*(x<0?p.base-p.min:p.max-p.base);
    apply(id,target,1);
    if(key==='ParamMouthOpenY'&&!settings.links[key]){
      for(const other of lips){
        const q=byId.get(other);
        if(other!==id)apply(other,q.min+(q.max-q.min)*x,1);
      }
    }
  }
  return {put,apply,parameters,auto};
}
function measure(model){
  let l=Infinity,r=-Infinity,t=-Infinity,b=Infinity;
  for(let i=0;i<model.getDrawableCount();i++){
    if(model.getDrawableOpacity(i)<.025||!model.getDrawableDynamicFlagIsVisible(i))continue;
    const v=model.getDrawableVertices(i);
    for(let j=0;j<v.length;j+=2){
      l=Math.min(l,v[j]);r=Math.max(r,v[j]);t=Math.max(t,v[j+1]);b=Math.min(b,v[j+1]);
    }
  }
  if(!(r>l&&t>b))throw Error('模型没有可见的网格');
  return {w:r-l,h:t-b,x:(r+l)/2,y:(b+t)/2,top:t};
}
function layout(matrix,box,settings,w,h){
  const full=settings.view==='full',frame=settings[settings.view];
  const closeHeight=Math.min(box.h,Math.max(box.h*.425,box.w*.52));
  const focusY=full?box.y:box.top-closeHeight*.42;
  const scale=frame.zoom/100*(full ? .9*Math.min(w/box.w,h/box.h):Math.min(h/closeHeight,w/Math.min(closeHeight*.9,box.w)));
  const [dx,dy]=placement(frame,settings.view,w,h,box.w*scale,box.h*scale);
  matrix.scale(2*scale/w,2*scale/h);
  matrix.translate(2*(dx-box.x*scale)/w,-2*(dy+focusY*scale)/h);
}
async function texture(gl,bytes,signal){
  const url=URL.createObjectURL(new Blob([bytes],{type:'image/png'}));
  try{
    const img=new Image();
    img.src=url;await img.decode();signal.throwIfAborted();
    if(Math.max(img.naturalHeight,img.naturalWidth)>gl.getParameter(gl.MAX_TEXTURE_SIZE))throw Error('设备无法显示这张大贴图');
    const tex=gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D,tex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL,true);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR_MIPMAP_LINEAR);
    gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,img);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.bindTexture(gl.TEXTURE_2D,null);
    return tex;
  }finally{URL.revokeObjectURL(url);}
}
function fit(canvas){
  const dpr=Math.min(2,window.devicePixelRatio||1);
  const w=Math.max(1,Math.round(canvas.clientWidth*dpr)),h=Math.max(1,Math.round(canvas.clientHeight*dpr));
  if(canvas.width===w&&canvas.height===h)return false;
  canvas.width=w;canvas.height=h;return true;
}
export async function createCubism(canvas,header,bytes,offset,signal,reduced){
  const sdk=await (initializing??=init());
  signal.throwIfAborted();
  const take=n=>{
    if(!Number.isSafeInteger(n)||n<=0||offset+n>bytes.byteLength)throw Error('模型数据不完整');
    const part=bytes.slice(offset,offset+n);offset+=n;return part;
  };
  const moc=take(header.model),textures=header.textures.map(take),motions=header.motions.map(m=>take(m.size));
  if(offset!==bytes.byteLength)throw Error('模型长度不匹配');
  fit(canvas);
  const gl=canvas.getContext('webgl2',{alpha:true,antialias:true,premultipliedAlpha:true,preserveDrawingBuffer:true});
  if(!gl)throw Error('当前浏览器不支持 WebGL 2');
  const user=new sdk.CubismUserModel(),matrix=new sdk.CubismMatrix44();
  const pool=sdk.CubismWebGLOffscreenManager.getInstance(),gpu=[];
  let disposed=false;
  function dispose(){
    if(disposed)return;disposed=true;
    try{user.release();}catch{}
    try{pool.removeContext(gl);}catch{}
    for(const tex of gpu)gl.deleteTexture(tex);
    try{sdk.CubismShaderManager_WebGL.deleteInstance();}catch{}
  }
  try{
    user.loadModel(moc,true);
    const model=user.getModel();
    if(!model)throw Error('无法打开这份 MOC3，请核对模型版本和完整性');
    if(header.physics){const x=toBuffer(header.physics);user.loadPhysics(x,x.byteLength);}
    if(header.pose){const x=toBuffer(header.pose);user.loadPose(x,x.byteLength);}
    const bindings=controls(model,header);
    model.saveParameters();
    user._pose?.updateParameters(model,0);
    model.update();
    const box=measure(model);
    user.createRenderer(canvas.width,canvas.height);
    const renderer=user.getRenderer();
    renderer.startUp(gl);renderer.setIsPremultipliedAlpha(true);
    renderer.loadShaders('');
    for(const data of textures){
      const tex=await texture(gl,data,signal);gpu.push(tex);renderer.bindTexture(gpu.length-1,tex);
    }
    const shader=sdk.CubismShaderManager_WebGL.getInstance().getShader(gl);
    for(let count=0;!shader?._isShaderLoaded;count++){
      if(count>400||!shader?._isShaderLoading)throw Error('设备无法初始化 Cubism 着色器');
      signal.throwIfAborted();await pause();
    }
    const params=Object.fromEntries(Object.keys(meanings).map(id=>[id,id.endsWith('Open')?1:0]));
    let t=0,nextBlink=2.45,previous='',lastProgress=-1;
    function clear(){
      user._motionManager.stopAllMotions();
      previous='';lastProgress=-1;
    }
    function draw(dt,state,settings){
      if(disposed||!canvas.clientWidth||!canvas.clientHeight)return;
      if(fit(canvas))user.setRenderTargetSize(canvas.width,canvas.height);
      t+=dt;
      if(t>nextBlink+.19)nextBlink=t+2.7+Math.random()*2.6;
      const blink=reduced||t<nextBlink?1:Math.abs((t-nextBlink)/.095-1);
      const {act}=mapping(state,settings);
      const trigger=!reduced&&settings.intensity>0&&act?.kind==='motion'?state.gesture+':'+act.index:'';
      if(trigger&&(trigger!==previous||state.progress+.1<lastProgress)&&motions[act.index]){
        const data=motions[act.index];
        try{
          const m=user.loadMotion(data,data.byteLength,trigger,undefined,undefined,undefined,undefined,undefined,true);
          if(m){
            // The SDK expects both lists to exist. Blinks and mouth motion are
            // driven below, so do not multiply them by an authored lip track.
            m.setEffectIds([],[]);
            m.setLoop(false);m.setWeight(Math.min(1,settings.intensity/100));
            m.setFadeInTime(.17);m.setFadeOutTime(.22);
            user._motionManager.startMotionPriority(m,true,3);
          }
        }catch{user._motionManager.stopAllMotions();}
      }
      previous=trigger;lastProgress=state.progress;
      model.loadParameters();
      params.ParamBreath=(.5-.5*Math.cos(t*1.68))*(reduced?0:Math.min(1,settings.intensity/100));
      for(const [key,value] of Object.entries(params)){
        if(!settings.links[key])bindings.put(key,key.endsWith('Open')?value*blink:value,settings);
      }
      try{user._motionManager.updateMotion(model,dt);}catch{user._motionManager.stopAllMotions();}
      for(const key of Object.keys(settings.links)){
        bindings.put(key,key.endsWith('Open')?params[key]*blink:params[key],settings);
      }
      if(!reduced&&settings.intensity>0)user._physics?.evaluate(model,dt);
      overrides(reduced?{...state,gesture:'none'}:state,settings,header.expressions,bindings.apply);
      // A model motion may include its own mouth track. Always follow the
      // real outgoing voice when it is playing.
      if(params.ParamMouthOpenY>0)bindings.put('ParamMouthOpenY',params.ParamMouthOpenY,settings);
      user._pose?.updateParameters(model,dt);
      model.update();
      const w=canvas.width,h=canvas.height,viewport=[0,0,w,h];
      layout(matrix,box,settings,w,h);
      gl.bindFramebuffer(gl.FRAMEBUFFER,null);
      gl.viewport(...viewport);
      gl.clearColor(0,0,0,0);gl.clear(gl.COLOR_BUFFER_BIT|gl.DEPTH_BUFFER_BIT);
      pool.beginFrameProcess(gl);
      try{renderer.setMvpMatrix(matrix);renderer.setRenderState(null,viewport);renderer.drawModel('');}
      finally{pool.endFrameProcess(gl);}
    }
    return {params,draw,clear,dispose,details:{parameters:bindings.parameters,auto:bindings.auto,
      expressions:header.expressions,motions:header.motions,layers:model.getDrawableCount()}};
  }catch(error){dispose();throw error;}
}
