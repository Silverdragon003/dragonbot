import {createHash} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {existsSync,realpathSync,lstatSync} from 'node:fs';
import {dirname,isAbsolute,join} from 'node:path';
import {projectRoot} from '../../platform/paths.mjs';
import {acquireOwnership,discoverRoots} from '../../platform/runtime/ownership.mjs';
import {createProtection} from '../../platform/runtime/protection.mjs';
import {identityFile,openProfiles} from './profiles.mjs';
import {openControl} from './control.mjs';
import {createSupervisor} from './supervisor.mjs';
import {openSwitchJournal,rehearse} from './migration.mjs';
import {fault} from './worker.mjs';

// This function is also the launcher's first screen. No decryption, directory
// creation, ownership attempt, worker, plugin or network connection here.
export function preview({root,app=projectRoot,env=process.env}={}){
  return discoverRoots({root,projectRoot:app,env}).map(info=>{
    if(info.unsafe||!info.exists)return info;
    const has=file=>lstatSync(join(info.root,file),{throwIfNoEntry:false})?.isFile()??false;
    return {...info,hasRoster:has('companions.dpapi'),hasLegacyProfile:has('memory-key.dpapi')||has('qq.dpapi'),
      controlRecord:has('.dragonbot-control')};
  });
}
export function identify({root,app=projectRoot,env=process.env}){
  if(!root||!isAbsolute(root)||!isAbsolute(app))throw fault('path');
  const info=discoverRoots({root,projectRoot:app,env}).find(item=>item.explicit);
  if(!info||info.unsafe)throw fault('unsafe');
  return info;
}
async function scope(options,onLost,starting=false){
  const info=identify(options);
  const kind=info.kind;
  const app=realpathSync.native(options.app??projectRoot);
  if(kind!=='separate'&&(!info.exists||!options.app||!existsSync(join(app,'desktop','companions.ps1'))||
      !existsSync(join(app,'src','bridge.mjs'))||
      (kind==='portable'&&realpathSync.native(join(dirname(info.root),'app'))!==app)))throw fault('app');
  // Avoid even creating the lock file in an unrelated replacement directory.
  // The protected identity and the roster are verified after taking the lock.
  if(kind!=='separate'&&(starting||options.action==='rollback')&&
      !lstatSync(join(info.root,identityFile),{throwIfNoEntry:false})?.isFile())throw fault('switchRequired');
  // Missing POSIX key material must not claim a new empty directory.
  const env=options.env??process.env;
  const protection=options.protection??createProtection({root:info.root,env});
  const lock=await (options.acquire??acquireOwnership)({root:info.root,kind,onLost});
  try{
    const root=lock.root;
    const key=process.platform==='win32'?root.toUpperCase():root;
    const backupDir=join(dirname(root),'.dragonbot-backups',createHash('sha256').update(key).digest('hex'));
    const loc={kind,root,protection,backupDir,localRoot:join(app,'local')};
    return {...loc,env,app,lock,journal:kind==='separate'?null:openSwitchJournal(loc)};
  }catch(e){await lock.release();throw e;}
}

async function inspect({root,localRoot},ctx){
  // Rehearsal starts real bridge processes, including inactive profiles, only
  // in a disposable copy. No credentials, QQ, scheduled work or cloud warmup.
  const profiles=openProfiles({root,localRoot,portable:ctx.kind==='portable',create:true,protection:ctx.protection,env:{}});
  const publicProfile=p=>({...p,enabled:true});
  const all={get:id=>publicProfile(profiles.get(id)),list:()=>profiles.list().map(publicProfile),
    worker:(id,options)=>({...profiles.worker(id,options),rehearsal:true})};
  const service=createSupervisor({profiles:all,root,localRoot,offline:true});
  try{
    for(const {id} of profiles.list()){
      await service.start(id);
      for(const section of ['notes','turns','summaries']){
        const result=await service.command(id,{type:'memory',action:'list',section});
        if(result.result!=='ok')throw fault('verification');
      }
      await service.stop(id);
    }
    return {ok:true};
  }finally{await service.close({force:true});}
}
async function verify(ctx,{legacyReader}){
  // Run only the trusted reader on the disposable copy after the current
  // workers have written it. Never start an arbitrary legacy installation.
  const legacy=ctx.kind==='separate'?null:
    (legacyReader??(await import('./legacy-reader.mjs')).createLegacyReader)(ctx);
  const proof=await rehearse({...ctx,verify:async copy=>{
    await inspect(copy,ctx);
    if(legacy){
      const readback=await legacy(copy);
      if(!readback?.ok)throw fault('migration-legacy');
    }
    return {ok:true};
  }});
  return {...proof,...(legacy?{legacyReadback:true}:{})};
}

async function entry(ctx,options){
  const factory=options.legacyStartup??(await import('../../platform/windows/legacy-startup.mjs')).createLegacyStartup;
  return factory({...ctx,projectRoot:ctx.app});
}
// A switch prepares the next foreground start. Only the old shell's owner
// may stop it; this code never kills a process, or loads data to see if it
// happens to be in use. Both versions use the same current files.
export async function transition(options){
  const {action,confirm=false,handoff=false,online=false}=options;
  const isTrial=action==='rehearse';
  if(!isTrial&&(!confirm||!['switch','rollback','recover','cancel'].includes(action)))throw fault('confirm');
  const info=identify(options);
  if(!info.exists||info.kind==='separate'&&(!info.marked||!isTrial))throw fault('notLegacy');
  let lost=false;
  const ctx=await scope(options,()=>{lost=true;});
  const check=()=>{if(lost)throw fault('unsafe');};
  try{
    check();
    if(isTrial){
      const report=await verify(ctx,options);
      check();return report;
    }
    const {journal}=ctx,previous=journal.read();
    const auth={authorized:true,locked:true,previousStopped:true,idle:true};
    const startup=await entry(ctx,options);
    await startup.check();
    check();
    let row;
    if(['recover','cancel'].includes(action)){
      if(!previous)throw fault('noSwitch');
      row=journal.resume(previous.id,auth);
      if(action==='cancel')return journal.cancel(row.id);
    }else{
      if(action==='rollback'&&!previous)throw fault('noSwitch');
      row=journal.begin({...auth,to:action==='switch'?'3.0':'2.x'});
    }
    if(row.phase==='locked'){
      try{
        const report=await verify(ctx,options);
        check();
        row=journal.advance(row.id,'verified',report);
      }catch(e){if(!lost)journal.cancel(row.id);throw e;}
    }
    if(row.phase==='verified'){
      check();
      row=journal.advance(row.id,'activating',{handoffPending:handoff});
    }else if(row.phase==='activating'){
      // Recovery never restores stale files. Reverify today's data after
      // any interruption before completing a possibly partial shortcut swap.
      const current=await verify(ctx,options);
      check();
      row=journal.advance(row.id,'activating',{snapshot:current.snapshot,handoffPending:handoff});
    }
    check();
    const status=row.to==='2.x'?await startup.restore():await startup.activate({online});
    check();
    const result=journal.advance(row.id,'complete');
    return {...result,startup:status.state};
  }finally{await ctx.lock.release();}
}

export async function startHost(options){
  const offline=options.online!==true,closed=Promise.withResolvers();
  let service,control,extension,ctx,closing,lost=false,draining=false;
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
    let owner='separate';
    if(ctx.journal){
      const row=ctx.journal.read();
      if(!row||!((row.phase==='complete'&&row.to==='3.0')||
        (row.phase==='cancelled'&&row.from==='3.0')))throw fault('switchRequired');
      if(!row.archiveId)throw fault('migration-profile');
      owner=row.archiveId;
      const startup=await (await entry(ctx,options)).check();
      if(startup.state==='legacy')throw fault('startup-conflict');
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
