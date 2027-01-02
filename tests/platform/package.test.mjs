import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {join,posix} from 'node:path';
import {projectRoot} from '../../platform/paths.mjs';
import {checkArchive,payload} from '../../scripts/preview-package.mjs';
import {zipSync} from 'fflate';
import {checkPath} from '../../scripts/source.mjs';

const read=file=>readFileSync(join(projectRoot,file));
const source=new Map(JSON.parse(read('scripts/source-files.json')).map(path=>[path,read(path)]));
const assets=new Map(['index.html','app.js','app.css','icon.ico'].map(name=>[name,Buffer.from('fresh '+name)]));
for(const path of ['local/prompts/private.md','credentials.json','.env','user-data/notes','apps/web/dist/app.js','desktop/panel.ps1','src/bridge.mjs','web/tools/repair.html'])
  source.set(path,Buffer.from('unreviewed'));
for(const kind of ['server','desktop','container'])test('allowlisted '+kind+' preview has independent startup, manifest and web payload',()=>{
  const files=payload(kind,source,assets);
  const info=JSON.parse(files.get('preview.json'));
  assert.equal(info.kind,kind);
  assert.equal(info.protocol,1);
  assert.equal(Object.keys(info.files).length,files.size-1);
  for(const [name,digest] of Object.entries(info.files)){
    assert(!/^(?:\.|tests\/|local\/|node_modules\/)|(?:^|\/)(?:\.env|config\.json|credentials\.json)$/.test(name));
    assert(!files.get(name).equals(Buffer.from('unreviewed')));
    assert.equal(createHash('sha256').update(files.get(name)).digest('hex'),digest);
  }
  for(const [path,data] of files)if(path.endsWith('.md')){
    for(const [,relative] of data.toString('utf8').matchAll(/\]\(([^)#]+)(?:#[^)]*)?\)/gu)){
      if(/^[a-z]+:/i.test(relative))continue;
      const target=posix.join(posix.dirname(path),decodeURIComponent(relative));
      assert(files.has(target),path+' refers to missing '+target);
    }
  }
  const pkg=JSON.parse(files.get('package.json')),lock=JSON.parse(files.get('package-lock.json'));
  assert.equal(pkg.name,lock.name);
  assert.equal(pkg.version,lock.packages[''].version);
  assert.deepEqual(pkg.dependencies,JSON.parse(source.get('package.json')).dependencies);
  assert.equal(pkg.scripts.start,kind==='desktop'?'node scripts/desktop.mjs':'node scripts/dragonbot.mjs start');
  for(const file of ['apps/server/bridge.mjs','apps/server/speech-host.mjs','apps/call/client/live.html','apps/call/tools/repair.html','apps/web/dist/app.js','scripts/dragonbot.mjs'])
    assert(files.has(file),file);
  assert.equal(files.has('apps/desktop/package-lock.json'),kind==='desktop');
  assert.equal(files.has('platform/windows/shortcuts.ps1'),kind!=='container');
  assert.equal(files.has('apps/web/node_modules'),false);
  assert.equal(files.has('apps/web/app.tsx'),false);
  if(kind==='container')assert(![...files.keys()].some(path=>path.endsWith('.ps1')||path.startsWith('desktop/')));
});
test('only the reviewed Dockerfile is allowed, with a pinned image and no external listener',()=>{
  checkPath('scripts/container/Dockerfile');
  assert.throws(()=>checkPath('scripts/unreviewed/Dockerfile'));
  const docker=source.get('scripts/container/Dockerfile').toString();
  assert.match(docker,/^ARG NODE_IMAGE=node:.*@sha256:[0-9a-f]{64}$/m);
  assert.doesNotMatch(docker,/--online|^EXPOSE|COPY \. /m);
  assert.match(docker,/^USER node$/m);
  assert.throws(()=>payload('server',source,new Map()));
  assert.throws(()=>payload('portable',source,assets));
});
test('only an exact archive, with all payload bytes and no extra names, passes readback',()=>{
  const entry='docs/文档.md',name='DragonBot',data=Buffer.from('a'),files=new Map([[entry,data]]);
  const archive=extra=>checkArchive(zipSync(extra),name,files);
  const clean={[name+'/'+entry]:data};
  archive(clean);
  assert.throws(()=>archive({}));
  assert.throws(()=>archive({[name+'/'+entry]:Buffer.from('b')}));
  assert.throws(()=>archive({...clean,'DragonBot/../hidden':data}));
  assert.throws(()=>archive({...clean,'extra':data}));
});

test('standalone Core distribution is complete with no app, provider, credential, weights or build tools',()=>{
  const files=payload('core',source);
  const info=JSON.parse(files.get('preview.json'));
  assert.equal(info.kind,'core');
  const meta=JSON.parse(files.get('core/package.json'));
  assert.equal(meta.name,'@dragonbot/core');
  assert.equal(meta.dependencies,undefined);
  assert.equal(meta.version,info.version);
  assert.equal(Object.keys(info.files).length,files.size-1);
  for(const [file,hash] of Object.entries(info.files)){
    assert.match(file,/^(?:core\/|sdk\/(?:audio\/|example\.mjs$)|scripts\/check-core\.mjs$|README\.md$|LICENSE$)/);
    assert.equal(createHash('sha256').update(files.get(file)).digest('hex'),hash);
  }
  for(const [file] of source)if(file.startsWith('core/'))assert.ok(files.has(file),file);
  const intro=files.get('README.md').toString('utf8');
  for(const [,target] of intro.matchAll(/\]\(([^)]+)\)/gu))assert.ok(files.has(target),target);
  const missing=new Map(source);
  missing.delete('core/index.d.mts');
  assert.throws(()=>payload('core',missing),/index\.d\.mts/);
  const wrong=new Map(source);
  wrong.set('core/package.json',Buffer.from(JSON.stringify({...meta,dependencies:{example:'1'}})));
  assert.throws(()=>payload('core',wrong),/核心包/);
});
