import test from 'node:test';
import assert from 'node:assert/strict';
import {chmodSync,existsSync,linkSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {createProtection,initializeMasterKey} from '../../platform/runtime/protection.mjs';
import {startHost} from '../../apps/server/host.mjs';

const windows=process.platform==='win32';
function fixture(t){
  const base=mkdtempSync(join(realpathSync.native(tmpdir()),'db3-key-'));
  t.after(()=>rmSync(base,{recursive:true,maxRetries:5}));
  const root=join(base,'book'),file=join(base,'master');
  return {base,root,file,env:{DRAGONBOT_MASTER_KEY_FILE:file}};
}
const locked={code:'locked'};

test('Windows uses CurrentUser storage and refuses to mint a file key',{skip:!windows},t=>{
  const info=fixture(t);
  assert.throws(()=>initializeMasterKey(info),{code:'windowsKey'});
  assert(!existsSync(info.file));
});
test('POSIX starts with no storage fallback, including the first failed launch',{skip:windows},async t=>{
  const info=fixture(t);
  await assert.rejects(startHost(info),locked);
  assert(!existsSync(info.root));
  initializeMasterKey(info);
  const before=readFileSync(info.file);
  assert.equal(before.length,32);
  assert.equal(lstatSync(info.file).mode&0o777,0o600);
  assert.throws(()=>initializeMasterKey(info),{code:'keyExists'});
  assert(readFileSync(info.file).equals(before));
  const store=createProtection(info),privateText=Buffer.from('synthetic note');
  const sealed=store.seal(privateText);
  assert(!sealed.includes(privateText));
  assert(createProtection(info).open(sealed).equals(privateText));
  chmodSync(info.file,0o640);
  assert.throws(()=>createProtection(info),locked);
  chmodSync(info.file,0o400);
  assert(createProtection(info).open(sealed).equals(privateText));
  const other=join(info.base,'link');
  symlinkSync(info.file,other);
  assert.throws(()=>createProtection({...info,env:{DRAGONBOT_MASTER_KEY_FILE:other}}),locked);
  linkSync(info.file,join(info.base,'duplicate'));
  assert.throws(()=>createProtection(info),locked);
});
test('a key is never created in an archive, a shared directory or over populated profiles',{skip:windows},t=>{
  const info=fixture(t);
  const {base,root,file}=info;
  const initialize=target=>initializeMasterKey({root,env:{DRAGONBOT_MASTER_KEY_FILE:target}});
  mkdirSync(root,{mode:0o700});
  assert.throws(()=>initialize(join(root,'secret')),locked);
  assert.throws(()=>initialize(root),locked);
  const alias=join(base,'alias');
  symlinkSync(root,alias);
  assert.throws(()=>initialize(join(alias,'secret')),locked);
  assert(!existsSync(join(root,'secret')));
  const shared=join(base,'shared');
  mkdirSync(shared);chmodSync(shared,0o777);
  assert.throws(()=>initialize(join(shared,'secret')),locked);
  writeFileSync(join(root,'existing'),randomBytes(15));
  assert.throws(()=>initialize(file),locked);
  assert(!existsSync(file));
});
