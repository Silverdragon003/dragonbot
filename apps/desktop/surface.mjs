import {isolatedWindow} from './windows.mjs';
import {createCaptions} from './captions.mjs';
import {layout,workArea,attention,resized,clamp,movement} from './geometry.mjs';

const modes=new Set(['checking','ready','connecting','active','error','ended']);
const bool=v=>typeof v==='boolean';
export function callState(m){
  if(!m||!modes.has(m.mode)||![m.muted,m.camera,m.sharing,m.captions].every(bool)||m.sharing&&m.camera)return;
  const live=m.mode==='active';
  return {mode:m.mode,muted:live&&m.muted,camera:live&&m.camera,sharing:live&&m.sharing,captions:live&&m.captions};
}

// One surface belongs to one idle model or one specific grant. It is never
// navigated to another companion or reused across two microphone sessions.
export function createSurface({electron,entry,url,grant,consent,hidden=false,index=0,locked=false,save,onState,onMenu,onClose,onMissing}){
  const {screen}=electron;
  const calling=!!grant,role=calling?'pet':'idle';
  let options=entry.options,place,dock=44,closed=false,ready=false,drag,watch,dragTimer,forceTimer;
  let state={mode:calling?'checking':''},lastAttention,opacitySteps=0,zoomSteps=0;
  function measure(){
    return layout(options,workArea(screen,options),{index,mode:state.mode,dock});
  }
  place=measure();
  const surface=isolatedWindow(electron,{role,url,hidden,wake:grant?.wake,appearance:options,consent,
    allow:kind=>!closed&&(kind==='microphone'?['ready','connecting','active'].includes(state.mode):state.mode==='active'),
    options:{...place.bounds,title:entry.name+' · DragonBot',frame:false,transparent:true,hasShadow:false,
      backgroundColor:'#00000000',fullscreenable:false,resizable:false,minimizable:false,maximizable:false,
      skipTaskbar:true,alwaysOnTop:options.top,focusable:calling}});
  const {win}=surface,wc=win.webContents;
  const captions=calling?createCaptions({electron,owner:win,options,hidden,save}):null;
  const alive=()=>!closed&&!win.isDestroyed()&&!wc.isDestroyed();
  function command(action,extra={}){
    if(!alive())return;
    const message=calling?{type:'pet-command',action,...extra}:
      {type:'pet',action,view:options.portrait?'portrait':'full',...extra};
    wc.send('dragon:command',message);
  }
  function paint(){
    if(!alive()||drag)return;
    const prior=place;
    place=measure();
    if(['x','y','width','height'].some(k=>prior.bounds[k]!==place.bounds[k]))win.setBounds(place.bounds);
    if(!ready)return;
    if(calling){
      command('stage-opacity',{opacity:options.opacity});
      if(state.mode==='active')command('stage-size',{width:place.width,height:place.height,portrait:options.portrait});
    }else{
      wc.send('dragon:opacity',options.opacity);
      command('view');
    }
  }
  function lock(value){
    if(!alive())return;
    // Pickup and error controls must stay operable even when the idle
    // portrait used click-through. A call can be unlocked from the tray.
    locked=!!value&&(!calling||state.mode==='active');
    win.setIgnoreMouseEvents(locked);
    captions?.update({locked});
  }
  function update(next){
    if(!alive())return;
    if(options.top!==next.top)win.setAlwaysOnTop(next.top);
    options=next;
    captions?.update({options});
    paint();
  }
  function stageChange(patch){
    update({...options,...patch});
    void save(patch).catch(()=>{});
  }
  function look(){
    if(!alive()||drag||!ready||!win.isVisible())return;
    const point=screen.getCursorScreenPoint();
    if(lastAttention&&point.x===lastAttention.x&&point.y===lastAttention.y)return;
    lastAttention=point;
    const xy=attention(place.bounds,point);
    if(xy)command('look',xy);
  }
  function move(finish=false){
    if(!drag||!alive())return;
    const result=movement(screen,drag,screen.getCursorScreenPoint());
    drag.moved||=result.moved;
    if(drag.moved)win.setBounds(result.bounds);
    if(finish){
      const {moved,cursor,bounds}=drag;
      clearInterval(dragTimer);drag=null;
      if(moved){
        place={...place,bounds:result.bounds};
        stageChange({x:result.bounds.x+place.dx,y:result.bounds.y});
      }else if(!calling){
        const y=(cursor.y-bounds.y)/bounds.height;
        command(y<(options.portrait?.45:.28)?'pat':y>.68?'tickle':'tap');
      }
    }
  }
  function start(){
    if(drag)return;
    drag={bounds:win.getBounds(),cursor:screen.getCursorScreenPoint(),moved:false,at:performance.now()};
    dragTimer=setInterval(()=>move(performance.now()-drag.at>15000),16);
  }
  function end(){
    if(!alive())return;
    if(!calling||['error','ended'].includes(state.mode)||!ready)return win.destroy();
    command('hangup');
    forceTimer??=setTimeout(()=>{if(alive())win.destroy();},4500);
  }
  function receive(event,m){
    if(!alive()||!surface.valid(event)||!m||typeof m!=='object')return;
    if(m.type==='drag-end')return move(true);
    if(calling){
      if(m.type==='pet-state'){
        const next=callState(m);
        if(!next)return;
        state=next;
        if(state.mode!=='active')lock(false);
        captions.update({visible:state.captions,...(!state.captions?{text:''}:{})});
        paint();onState();return;
      }
      if(m.type==='pet-close'&&['checking','error','ended'].includes(state.mode))return win.destroy();
      if(m.type==='pet-picker-closed')return command('picker-restored');
      if(m.type==='pet-caption'){
        if(state.mode==='active'&&state.captions&&typeof m.text==='string')captions.update({text:m.text.slice(-4096)});
        return;
      }
      if(state.mode==='active'&&m.type==='pet-dock'&&Number.isInteger(m.height)&&m.height>=44&&m.height<=328){
        dock=m.height;paint();return;
      }
      if(m.type==='pet-lock'&&state.mode==='active'){lock(true);onState();return;}
    }
    if(locked)return;
    if(m.type===(calling?'pet-drag':'idle-down'))return start();
    if(calling&&state.mode!=='active'||drag)return;
    if(m.type==='pet-menu')return onMenu(win);
    if(!Number.isFinite(m.steps)||Math.abs(m.steps)>4)return;
    if(m.type==='pet-opacity'){
      opacitySteps+=m.steps;
      const n=Math.trunc(opacitySteps);opacitySteps-=n;
      if(n)stageChange({opacity:clamp(options.opacity+10*n,20,100)});
    }else if(m.type==='pet-zoom'){
      zoomSteps+=m.steps;
      const n=Math.trunc(zoomSteps);zoomSteps-=n;
      if(n)stageChange(resized(options,place,n));
    }
  }
  wc.ipc.on('dragon:stage',receive);
  if(!calling&&url)wc.on('page-title-updated',(_e,title)=>{if(title==='failed')onMissing();});
  const displayEvents=['display-added','display-removed','display-metrics-changed'];
  for(const name of displayEvents)screen.on(name,paint);
  win.on('close',event=>{
    if(!closed&&state.mode==='active'&&!forceTimer){event.preventDefault();end();}
  });
  win.once('closed',()=>{
    closed=true;clearInterval(watch);clearInterval(dragTimer);clearTimeout(forceTimer);
    for(const name of displayEvents)screen.off(name,paint);
    captions?.close();onClose();
  });
  lock(locked);
  return {win,grant,update,command,end,lock,get locked(){return locked;},get state(){return state;},
    captionMenu:()=>captions?.menu()??[],destroy(){if(alive())win.destroy();},
    async load(){
      if(grant?.wake&&!hidden)win.showInactive();
      await surface.load();
      if(!alive())return;
      ready=true;paint();
      if(!calling){command('greet');watch=setInterval(look,50);}
    }};
}
