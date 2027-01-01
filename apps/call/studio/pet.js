// Local, silent interaction. Screen coordinates never enter the renderer.
const unit=n=>Number.isFinite(n)?Math.max(-1,Math.min(1,n)):0;
const reactions={
  pat:['happy','nod',1450],tap:['smug','tilt',1550],tickle:['amused','shake',1250],
  wake:['surprised','lean',1680],greet:['tender','nod',1550]
};
export function createPet(){
  let view='full',x=0,y=0,dx=0,dy=0,moved=-Infinity,nextRest=0,action,at=0;
  function input(event,now){
    if(event.view==='portrait'||event.view==='full')view=event.view;
    if(event.action==='look'){
      dx=unit(event.x);dy=unit(event.y);moved=now;
    }else if(Object.hasOwn(reactions,event.action)){
      at=now;action=event.action;
      if(action==='wake'||action==='greet')moved=-Infinity;
    }
    nextRest=now+12500+Math.random()*8500;
  }
  return {
    input,get view(){return view;},
    interval(now){return action||now-moved<1600?32:62;},
    pose(now,dt){
      if(!nextRest)nextRest=now+14000;
      if(!action&&now>nextRest){
        at=now;action=Math.random()<.5?'greet':'tap';
        nextRest=now+18000+Math.random()*16000;
      }
      // A stationary pointer stops being interesting. Turn back to the user.
      const attention=Math.max(0,Math.min(1,(3700-(now-moved))/1750));
      const ease=1-Math.exp(-dt*7);
      x+=(dx*attention-x)*ease;y+=(dy*attention-y)*ease;
      const [expression,gesture,duration]=reactions[action]??['neutral','none',1];
      const progress=Math.max(0,Math.min(1,(now-at)/duration));
      if(progress===1)action=null;
      return {
        lookX:x,lookY:y,expression:action?expression:'neutral',
        power:action?Math.min(1,progress*8,(1-progress)*4):1,gesture:action?gesture:'none',
        strength:action==='tickle'?.55:.87,progress,listen:action==='wake',talking:false,think:false
      };
    }
  };
}
