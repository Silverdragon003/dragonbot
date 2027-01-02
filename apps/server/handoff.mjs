import {scope,identify,entry,resourceDirectory} from './ownership.mjs';
import {openProfiles} from './profiles.mjs';
import {createSupervisor} from './supervisor.mjs';
import {rehearse,openSwitchJournal} from './migration.mjs';
import {active3} from './switch-record.mjs';
import {copyResources} from './resources.mjs';
import {fault} from './worker.mjs';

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

// A switch prepares the next foreground start. Only the old shell's owner
// may stop it; this code never kills a process, or loads data to see if it
// happens to be in use. Both versions use the same current files.
export async function transition(options){
  const {action,confirm=false,handoff=false,online=false}=options;
  const isTrial=action==='rehearse';
  if(!isTrial&&(!confirm||!['switch','rollback','recover','cancel','detach','reattach'].includes(action)))throw fault('confirm');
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
    const journal=openSwitchJournal(ctx),previous=journal.read();
    const auth={authorized:true,locked:true,previousStopped:true,idle:true};
    const startup=await entry(ctx,options);
    const state=await startup.check();
    check();
    if(action==='detach'||action==='reattach'){
      if(ctx.kind!=='standard'||!active3(previous))throw fault('switchRequired');
      if(state.state==='legacy')throw fault('startup-conflict');
      const target=action==='detach'?resourceDirectory(options):null;
      const validate=localRoot=>openProfiles({...ctx,localRoot,env:{},owner:previous.archiveId}).list();
      const original=validate(ctx.localRoot);
      const copied=target?copyResources(ctx.localRoot,target):{};
      const current=validate(target??ctx.localRoot);
      if(current.length!==original.length||current.some((p,i)=>p.revision!==original[i].revision))throw fault('migration-profile');
      check();
      journal.bindResources(target,auth);
      return {detached:!!target,companions:current.length,...copied};
    }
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
