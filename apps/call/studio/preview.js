// A local portrait or desktop pet. No live session, microphone, transcript or Decisions.
import {createPet} from './pet.js';
const token=location.hash.slice(1);
history.replaceState(null,'',location.pathname);
const canvas=document.querySelector('canvas');
const reduced=matchMedia('(prefers-reduced-motion: reduce)').matches;
const abort=new AbortController(),{signal}=abort;
let stage,frame,last=0,pet,parentOrigin,level=0,expires=0;
const idle={expression:'neutral',power:1,listen:false,think:false,talking:false,
  gesture:'none',progress:1,strength:1};
let levels=[],startAt=0;
if(window.parent===window)window.dragonPetBridge?.addEventListener('message',event=>{
  if(event.data?.type==='pet'){
    pet??=createPet();
    pet.input(event.data,performance.now());
    return;
  }
  if(!Array.isArray(event.data)||event.data.length>1500)return;
  levels=event.data;startAt=performance.now();
});
function connectPanel(origin,settings){
  if(window.parent===window)throw Error('missing parent');
  parentOrigin=origin;
  addEventListener('message',({source,origin,data})=>{
    if(source!==window.parent||origin!==parentOrigin)return;
    if(data?.type==='portrait-view'&&(data.view==='bust'||data.view==='full')){
      canvas.dataset.shot=settings.view=data.view==='full'?'full':'portrait';
    }
    if(data?.type==='portrait-mouth'&&!reduced&&Number.isFinite(data.level)&&data.level>=0&&data.level<=1){
      level=data.level;
      expires=performance.now()+250;
    }
  },{signal});
  canvas.addEventListener('webglcontextlost',fail,{once:true,signal});
}
function dispose(){
  abort.abort();
  cancelAnimationFrame(frame);
  stage?.dispose();
  stage=null;
}
addEventListener('pagehide',dispose,{once:true});
function fail(){
  if(signal.aborted)return;
  document.title='failed';
  if(parentOrigin)window.parent.postMessage({type:'portrait-failed'},parentOrigin);
  dispose();
}
async function read(name){
  const release=name==='ready';
  const res=await fetch('/local/'+name,{method:'POST',signal:release?undefined:signal,keepalive:release,cache:'no-store',credentials:'omit',
    redirect:'error',headers:{Authorization:'Bearer '+token}});
  if(!res.ok)throw Error('preview');
  return name==='model'?res.arrayBuffer():res.json();
}
async function start(){
  const {kind,settings,parentOrigin:origin}=await read('view');
  try{
    if(origin)connectPanel(origin,settings);
    canvas.dataset.shot=settings.view;
    const model=await read('model');
    stage=await window.AstraStage(canvas,kind,model,signal,reduced);
  }finally{
    // Dynamic imports and textures have settled. Rendering is local from here.
    if(origin)void read('ready').catch(()=>{});
  }
  if(signal.aborted){stage.dispose();return;}
  function draw(now){
    if(signal.aborted)return;
    const interval=reduced?320:pet?pet.interval(now):40;
    if(!document.hidden&&canvas.clientWidth&&canvas.clientHeight&&now-last>=interval){
      try{
        if(pet&&pet.view!==settings.view)canvas.dataset.shot=settings.view=pet.view;
        let jaw;
        if(parentOrigin){
          jaw=now<expires?level:0;
          idle.talking=jaw>0;
        }else{
          const i=Math.floor((now-startAt)/40);
          idle.talking=i>=0&&i<levels.length;
          jaw=idle.talking?Number(levels[i])/100:0;
        }
        const dt=Math.min(.08,(now-last)/1000);
        stage.paint(dt,pet?pet.pose(now,dt):idle,jaw,false,settings);
        if(!last){
          document.title=kind==='cubism'?'Cubism':'LangCore';
          if(parentOrigin)window.parent.postMessage({type:'portrait-ready',kind,view:settings.view==='full'?'full':'bust'},parentOrigin);
        }
        last=now;
      }catch{fail();return;}
    }
    frame=requestAnimationFrame(draw);
  }
  frame=requestAnimationFrame(draw);
}
start().catch(fail);
