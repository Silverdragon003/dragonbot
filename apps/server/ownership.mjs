import {createHash} from 'node:crypto';
import {existsSync,realpathSync,lstatSync} from 'node:fs';
import {dirname,isAbsolute,join,resolve} from 'node:path';
import {projectRoot} from '../../platform/paths.mjs';
import {acquireOwnership,discoverRoots} from '../../platform/runtime/ownership.mjs';
import {createProtection} from '../../platform/runtime/protection.mjs';
import {identityFile} from './profiles.mjs';
import {locations} from './archive-paths.mjs';
import {active3,switchRecord} from './switch-record.mjs';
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
  const info=discoverRoots({root,projectRoot,env}).find(item=>item.explicit);
  if(!info||info.unsafe)throw fault('unsafe');
  return info;
}
function legacyApp(info,location){
  if(!location||!info.exists||!existsSync(location))throw fault('app');
  const app=realpathSync.native(location);
  if(!existsSync(join(app,'desktop','companions.ps1'))||
      !existsSync(join(app,'src','bridge.mjs'))||
      (info.kind==='portable'&&realpathSync.native(join(dirname(info.root),'app'))!==app))throw fault('app');
  return app;
}
export function resourceDirectory(options){
  return resolve(options.resourceRoot??join(projectRoot,'local'));
}
export async function scope(options,onLost,starting=false){
  const info=identify(options),kind=info.kind;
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
    const ctx={kind,root,protection,backupDir,env,lock};
    if(kind!=='separate'&&starting){
      const row=switchRecord(locations(ctx)).read();
      if(!active3(row))throw fault('switchRequired');
      if(!row.archiveId)throw fault('migration-profile');
      ctx.owner=row.archiveId;
      if(row.resourceRoot){
        const localRoot=resourceDirectory(options),app=dirname(row.localRoot);
        // A historical shortcut can still carry --app. It is only a receipt
        // identifier after detaching. Never resolve files through it.
        if(kind!=='standard'||row.resourceRoot!==localRoot||
            options.app&&resolve(options.app)!==app||!lstatSync(localRoot,{throwIfNoEntry:false})?.isDirectory()||
            realpathSync.native(localRoot)!==localRoot)throw fault('migration-path');
        return {...ctx,localRoot,app,detached:true};
      }
      const app=legacyApp(info,options.app),localRoot=join(app,'local');
      if(row.localRoot!==locations({...ctx,localRoot}).localRoot)throw fault('migration-path');
      return {...ctx,app,localRoot};
    }
    const app=kind==='separate'?realpathSync.native(options.app??projectRoot):legacyApp(info,options.app);
    return {...ctx,app,localRoot:join(app,'local')};
  }catch(e){await lock.release();throw e;}
}

export async function entry(ctx,options){
  const factory=options.legacyStartup??(await import('../../platform/windows/legacy-startup.mjs')).createLegacyStartup;
  return factory({...ctx,projectRoot:ctx.app});
}
