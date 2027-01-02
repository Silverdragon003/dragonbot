import {setTimeout as delay} from 'node:timers/promises';
import {scope,entry} from './ownership.mjs';
import {openProfiles} from './profiles.mjs';
import {openControl} from './control.mjs';
import {createSupervisor} from './supervisor.mjs';
import {fault} from './worker.mjs';
export {identify,preview} from './ownership.mjs';
export async function transition(options){
  const {transition}=await import('./handoff.mjs');
  return transition(options);
}

export async function startHost(options){
  const offline=options.online!==true,closed=Promise.withResolvers();
  let service,control,extension,ctx,closing,loginEntry,lost=false,draining=false;
  const release=()=>closing??=Promise.resolve().then(async()=>{
    try{
      await extension?.close?.();
    }finally{
      try{await control?.close();}
      finally{await ctx?.lock.release();closed.resolve();}
    }
  });
  async function stop({force=false,wait=0,onClosed}={}){
    if(closing)return closing;
    if(draining&&!force)throw fault('busy');
    draining=true;
    try{
      const until=Date.now()+wait;
      while(!force&&await extension?.busy?.()){
        if(Date.now()>=until)throw fault('busy');
        await delay(Math.min(150,until-Date.now()));
      }
      await service?.close({force,wait:Math.max(0,until-Date.now())});
    }catch(e){if(!lost)draining=false;throw e;}
    if(onClosed)onClosed(()=>void release());else await release();
  }
  const check=()=>{if(lost)throw fault('unsafe');};
  const gone=()=>{
    lost=true;
    // The directory watchdog can fire during startup, before the control
    // pipe exists. Stop workers now. The startup checks own any unfinished
    // extension and will release the lock after unwinding.
    const shutdown=control?stop({force:true}):service?.close({force:true});
    void shutdown?.catch(()=>{}); // Stay fenced if teardown itself fails.
  };
  try{
    ctx=await scope(options,gone,true);
    check();
    const owner=ctx.owner??'separate';
    if(ctx.kind!=='separate'){
      const startup=await entry(ctx,options);
      if((await startup.check()).state==='legacy')throw fault('startup-conflict');
      loginEntry=startup.details?.();
    }
    const {root,localRoot,env,protection,kind}=ctx;
    const profiles=openProfiles({root,localRoot,env:offline?{}:env,create:true,portable:kind==='portable',protection,owner});
    const listeners=new Set();
    const events={
      subscribe(fn){listeners.add(fn);return ()=>listeners.delete(fn);},
      emit(event){for(const fn of listeners)try{fn(event);}catch{}}
    };
    const {createVoiceSync}=await import('./voices.mjs');
    check();
    service=createSupervisor({root,localRoot,env,profiles,offline,plugins:options.plugins,
      onChange:events.emit,voiceSync:createVoiceSync({profiles,root,protection})});
    await service.startAll();
    check();
    const status=()=>({version:1,kind,offline,companions:profiles.list().map(({id,name,enabled,qqBound,qqPaused})=>{
      const {phase,run,attempts,issue,stats,offline,call}=service.status(id);
      return {id,name,enabled,qqBound,qqPaused,phase,run,attempts,issue,offline,qq:stats.qqState,call:call.phase};
    })});
    const api={service,profiles,events,root,localRoot,kind,env,protection,offline,status,plugins:options.plugins,desktopOpening:new Map(),
      draining:()=>draining||lost,closed:closed.promise,stop};
    extension=await options.extend?.(api);
    check();
    async function dispatch(body,onClosed){
      if(draining||lost)throw fault('busy');
      const {action,id}=body??{};
      switch(action){
        case 'status':return status();
        // Local authenticated pipe only. No renderer-supplied paths or
        // mutations, and no profile paths in web capabilities or status.
        case 'desktop-login':
          if(!loginEntry||Object.keys(body).length!==1)throw fault('unsupported');
          return {...loginEntry,online:!offline,noBili:options.plugins?.bilibili===false};
        case 'stop':await stop({onClosed});return {stopped:true};
        case 'start-companion':await service.start(id);return status();
        case 'stop-companion':await service.stop(id);return status();
        default:if(extension?.dispatch)return extension.dispatch(body);
          throw fault('invalid');
      }
    }
    control=await openControl({root,protection,dispatch});
    check();
    return {...api,dispatch};
  }catch(error){
    try{await stop({force:true});}catch{await release();}
    throw error;
  }
}
