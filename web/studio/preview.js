// A local portrait or desktop pet. No live session, microphone, transcript or Decisions.
import {createPet} from './pet.js';
const token=location.hash.slice(1);
history.replaceState(null,'','/');
const canvas=document.querySelector('canvas');
const reduced=matchMedia('(prefers-reduced-motion: reduce)').matches;
const abort=new AbortController(),{signal}=abort;
let stage,frame,last=0,pet;
const idle={expression:'neutral',power:1,listen:false,think:false,talking:false,
  gesture:'none',progress:1,strength:1};
let levels=[],startAt=0;
(window.chrome?.webview??window.dragonPetBridge)?.addEventListener('message',event=>{
  if(event.data?.type==='pet'){
    pet??=createPet();
    pet.input(event.data,performance.now());
    return;
  }
  if(!Array.isArray(event.data)||event.data.length>1500)return;
  levels=event.data;startAt=performance.now();
});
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
  dispose();
}
async function read(name){
  const res=await fetch('/local/'+name,{method:'POST',signal,cache:'no-store',credentials:'omit',
    redirect:'error',headers:{Authorization:'Bearer '+token}});
  if(!res.ok)throw Error('preview');
  return name==='model'?res.arrayBuffer():res.json();
}
async function start(){
  const [{kind,settings},model]=await Promise.all([read('view'),read('model')]);
  canvas.dataset.shot=settings.view;
  stage=await window.AstraStage(canvas,kind,model,signal,reduced);
  if(signal.aborted){stage.dispose();return;}
  function draw(now){
    if(signal.aborted)return;
    const interval=reduced?320:pet?pet.interval(now):40;
    if(!document.hidden&&canvas.clientWidth&&canvas.clientHeight&&now-last>=interval){
      try{
        if(pet&&pet.view!==settings.view)canvas.dataset.shot=settings.view=pet.view;
        const i=Math.floor((now-startAt)/40);
        idle.talking=i>=0&&i<levels.length;
        const jaw=idle.talking?Number(levels[i])/100:0;
        const dt=Math.min(.08,(now-last)/1000);
        stage.paint(dt,pet?pet.pose(now,dt):idle,jaw,false,settings);
        if(!last)document.title=kind==='cubism'?'Cubism':'LangCore';
        last=now;
      }catch{fail();return;}
    }
    frame=requestAnimationFrame(draw);
  }
  frame=requestAnimationFrame(draw);
}
start().catch(fail);
