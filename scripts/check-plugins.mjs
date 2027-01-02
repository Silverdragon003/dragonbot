// Exercise actual entry points after physically omitting optional parts.
// npm dependencies resolve from the parent checkout. Relative application
// imports cannot silently fall back to the original plugin or previous UI.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {copyFileSync,existsSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmdirSync,rmSync} from 'node:fs';
import {dirname,join,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import * as modules from 'node:module';

const project=realpathSync(fileURLToPath(new URL('../',import.meta.url)));
const paths=JSON.parse(readFileSync(join(project,'scripts/source-files.json'),'utf8'));
const suites=['tests/core/qq-bridge.test.mjs','tests/server/companion-journey.test.mjs'];
const support=['tests/support/offline-bridge.mjs','tests/server/fixture-journey.mjs'];
const work=join(project,'work');
if(!modules.registerHooks)throw Error('Run this integration check on Node.js 24.');
const createdWork=mkdirSync(work,{recursive:true});
assert.equal(realpathSync(work),work);
const root=mkdtempSync(join(work,'no-plugin-'));
try{
  for(const file of paths){
    if(!/^(?:apps\/(?:server|call)|core|plugins|providers|sdk|platform|assets|presets)\//.test(file)&&
       !suites.includes(file)&&!support.includes(file)&&file!=='package.json')continue;
    if(file.startsWith('plugins/bilibili/'))continue;
    assert.ok(!file.split('/').some(item=>!item||item==='..'||item==='.')&&!file.includes('\\'));
    const original=join(project,file),target=join(root,file);
    assert.ok(target.startsWith(root+sep)&&realpathSync(original).startsWith(project+sep));
    assert.ok(lstatSync(original).isFile());
    mkdirSync(dirname(target),{recursive:true});
    copyFileSync(original,target);
  }
  for(const part of ['plugins/bilibili','src','desktop','apps/desktop','apps/web','local','prompts','skills','voice']){
    assert.equal(existsSync(join(root,part)),false);
  }
  const child=spawnSync(process.execPath,['--test','--test-concurrency=1','--test-reporter=spec',...suites],{
    cwd:root,encoding:'utf8',windowsHide:true,timeout:90000,
    env:{SystemRoot:process.env.SystemRoot||'',HOME:root,LOCALAPPDATA:root,TMPDIR:root,TEMP:root,TMP:root,
      DRAGONBOT_TEST_MISSING_BILI:'1'}
  });
  if(child.error)throw child.error;
  process.stdout.write(child.stdout);
  assert.equal(child.status,0,child.stderr);
}finally{
  assert.ok(realpathSync(root).startsWith(work+sep+'no-plugin-'));
  rmSync(root,{recursive:true,force:true,maxRetries:4});
  if(createdWork)try{rmdirSync(work);}catch(e){if(!['ENOENT','ENOTEMPTY'].includes(e.code))throw e;}
}
