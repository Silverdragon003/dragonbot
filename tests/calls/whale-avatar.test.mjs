import test from 'node:test';
import assert from 'node:assert/strict';
import {cpSync,existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {installSilver,installWhale} from '../../scripts/install-avatar.mjs';
import {silverSource,silverFiles} from '../../scripts/setup/silver-lock.mjs';
import {whaleSource,whaleFiles,studioSource,studioFiles} from '../../scripts/setup/whale-lock.mjs';
import {avatarDefaults,avatarLibrary,avatarRuntimes,loadAvatar,readCharacter,saveCharacter,localVersion,whaleVersion} from '../../apps/call/avatar.mjs';
import {openAvatarStudio} from '../../apps/call/avatar-studio.mjs';
import {createAuxReactions} from '../../providers/realtime/aux-reaction.mjs';
import {enabledSpecials,overrides,profile,renderProfile} from '../../sdk/avatar-options.js';

function sandbox(t){
  const local=mkdtempSync(join(tmpdir(),'astra-whale-'));
  t.after(()=>rmSync(local,{force:true,recursive:true,maxRetries:3}));
  return local;
}
test('only the silver dragon and blue whale layers, renderer sources and licenses are pinned for download',()=>{
  assert.equal(silverSource,'Sonata1015/aigirls-live2d-usmodels/13845c2d0b8988f794b0979861f77ff05f44cff9/characters/astra');
  assert.match(whaleSource,/^Sonata1015\/aigirls-live2d-cnmodels\/[a-f0-9]{40}\/characters\/deepseek$/);
  assert.match(studioSource,/^Misakago\/langcore-live2d-studio\/[a-f0-9]{40}$/);
  for(const [name,[size,hash]] of [silverFiles,whaleFiles,studioFiles].flatMap(Object.entries)){
    assert.ok(Number.isSafeInteger(size)&&size>0&&size<=5*1024*1024);
    assert.match(hash,/^[a-f0-9]{64}$/);
    assert.match(name,/^(?:LICENSE(?:\.md)?|(?:rig|pack)\.json|parts\/[a-zA-Z0-9_-]+\.png|src\/[a-z]+\/[a-zA-Z0-9]+\.ts)$/);
  }
  for(const manifest of [silverFiles,whaleFiles])assert.ok(manifest['LICENSE.md']&&manifest['rig.json']&&manifest['pack.json']);
  assert.ok(studioFiles.LICENSE);
  assert.equal(Object.keys(silverFiles).length,67);
  assert.ok(whaleFiles['parts/tail_base.png']&&whaleFiles['parts/tail_tip.png']);
});
for(const [version,installer,source,files] of [
  [localVersion,installSilver,silverSource,silverFiles],[whaleVersion,installWhale,whaleSource,whaleFiles]
])test(version+' rejects wrong bytes at the right length before caching, compiling or changing the library',async t=>{
  const local=sandbox(t),urls=[],base='https://raw.githubusercontent.com/'+source+'/';
  const request=async (url,options)=>{
    urls.push(url);
    assert.equal(options.redirect,'error');
    return new Response(Buffer.alloc(files[url.slice(base.length)][0]));
  };
  await assert.rejects(installer({local,request}),/下载校验失败/);
  assert.ok(urls.length&&urls.every(url=>url.startsWith(base)));
  for(const url of urls)assert.ok(!existsSync(join(local,'downloads',version,'model',url.slice(base.length))));
  assert.ok(!existsSync(join(local,'avatar',version)));
  assert.deepEqual(avatarLibrary(local),{revision:0,active:'silver',models:[]});
});
test('a broken whale install cannot run code, replace a selected model or overwrite user files',async t=>{
  const local=sandbox(t),dir=join(local,'avatar',whaleVersion),catalog=join(local,'avatar','characters');
  mkdirSync(dir,{recursive:true});mkdirSync(catalog);
  writeFileSync(join(dir,'runtime.js'),Buffer.alloc(166424));
  writeFileSync(join(dir,'model.bin'),'keep');
  const id='3'.repeat(64);
  const state=JSON.stringify({revision:2,active:id,models:[
    {id,kind:'cubism',label:'自选',settings:{intensity:81}},{id:'whale',settings:{view:'full'}}]});
  writeFileSync(join(catalog,'characters.json'),state);
  const list=avatarLibrary(local);
  assert.equal(list.active,id);
  assert.deepEqual(list.models.map(m=>m.id),[id]);
  assert.equal(list.models[0].settings.intensity,81);
  assert.equal(loadAvatar(local,'whale'),null);
  assert.equal(readCharacter(local,'whale'),undefined);
  assert.equal(avatarRuntimes(local).size,0);
  assert.throws(()=>saveCharacter(local,{id:'whale',revision:2}),/组件/);
  await assert.rejects(installWhale({local,request:assert.fail}),/未覆盖/);
  assert.equal(readFileSync(join(dir,'model.bin'),'utf8'),'keep');
  assert.equal(readFileSync(join(catalog,'characters.json'),'utf8'),state);
});
test('whale defaults bind the signature smile and articulated tail, scoped to the selected model',()=>{
  const settings=avatarDefaults('whale');
  assert.deepEqual(settings.expressions.happy,{kind:'expression',index:0});
  assert.deepEqual(enabledSpecials(settings),['tail_wag']);
  const full=createAuxReactions(settings,'full');
  assert.match(full.input.prompt,/美食/);
  assert.match(full.output.prompt,/美食/);
  assert.ok(full.ids.gesture.includes('tail_wag'));
  assert.doesNotMatch(full.input.prompt,/ParamTailSway/);
  assert.doesNotMatch(JSON.stringify(renderProfile(settings)),/美食/);
  assert.ok(!createAuxReactions(settings,'reduced').ids.gesture.includes('tail_wag'));
  const frames=[];
  for(const progress of [.3,.5])overrides({gesture:'tail_wag',progress,strength:1},settings,[],
    (param,value,weight)=>frames.push([param,Math.sign(value*weight)]));
  assert.deepEqual(frames,[['ParamTailSway',-1],['ParamTailSway',1]]);
  delete settings.gestures.tail_wag;
  assert.deepEqual(enabledSpecials(settings),[]);
  assert.deepEqual(enabledSpecials(avatarDefaults('whale')),['tail_wag']);
  for(const id of ['silver','off','1'.repeat(64)])assert.deepEqual(avatarDefaults(id),profile());
});

// A release checkout contains no third-party artwork. Point this optional
// integration check at an installed test pack to exercise its actual bytes.
const silverFixture=process.env.ASTRA_TEST_SILVER;
if(silverFixture)test('verified silver installs retain consent, attribution and avatar settings on rerun',async t=>{
  const local=sandbox(t),dest=join(local,'avatar',localVersion);
  cpSync(silverFixture,dest,{recursive:true});
  const consent=existsSync(join(dest,'decisions.enabled'));
  const saved=saveCharacter(local,{id:'silver',revision:0,settings:{...avatarDefaults('silver'),view:'full'}});
  await installSilver({local,request:assert.fail,decisions:!consent});
  assert.deepEqual(avatarLibrary(local),saved);
  assert.equal(loadAvatar(local,'silver').id,'silver');
  assert.equal(existsSync(join(dest,'decisions.enabled')),consent);
  assert.match(readFileSync(join(dest,'NOTICE.md'),'utf8'),/ZipZipPipe[\s\S]*Sonata1015/);
  writeFileSync(join(dest,'LICENSE.md'),'keep');
  await assert.rejects(installSilver({local,request:assert.fail}),/未覆盖/);
  assert.equal(readFileSync(join(dest,'LICENSE.md'),'utf8'),'keep');
});
const fixture=process.env.ASTRA_TEST_WHALE;
if(fixture)test('verified whale works independently and a pinned studio never changes global selection',async t=>{
  const local=sandbox(t),dest=join(local,'avatar',whaleVersion);
  const studio=await openAvatarStudio(local,{selection:'whale'});
  t.after(()=>studio.close());
  const {origin,hash}=new URL(studio.url);
  const post=async (path,data={})=>(await fetch(origin+'/local/'+path,{method:'POST',body:JSON.stringify(data),
    headers:{origin,authorization:'Bearer '+hash.slice(1),'content-type':'application/json'}})).json();
  assert.equal((await post('list')).engines.langcore,false);
  cpSync(fixture,dest,{recursive:true});
  await installWhale({local,request:assert.fail});
  assert.equal(loadAvatar(local),null);
  assert.equal(loadAvatar(local,'off'),null);
  const avatar=loadAvatar(local,'whale');
  assert.equal(avatar.id,'whale');
  assert.equal(avatar.kind,'langcore');
  assert.deepEqual(avatar.code,avatarRuntimes(local).get('/dragon-runtime.js').bytes);
  const h=JSON.parse(avatar.model.subarray(4,4+avatar.model.readUInt32LE()));
  assert.deepEqual(h.expressions.map(e=>e.name),['会心','保持闭眼']);
  for(const name of ['tail_base','tail_tip'])assert.ok(h.rig.parts.some(p=>p.id===name));
  assert.match(readFileSync(join(dest,'NOTICE.md'),'utf8'),/CC BY-NC-SA 4\.0/);
  const {engines,selection,models,revision}=await post('list');
  assert.equal(engines.langcore,true);
  assert.deepEqual(Buffer.from(await (await fetch(origin+'/dragon-runtime.js')).arrayBuffer()),avatar.code);
  assert.equal(selection,'whale');
  assert.equal(models[0].id,'whale');
  const settings=models[0].settings;
  settings.view='full';delete settings.gestures.tail_wag;
  const saved=await post('save',{id:'whale',activate:true,revision,settings});
  assert.equal(saved.active,'silver');
  assert.deepEqual(loadAvatar(local,'whale').settings,settings);
  assert.equal(loadAvatar(local),null);
  assert.equal(saved.models[0].defaults.gestures.tail_wag.id,'ParamTailSway');
  saveCharacter(local,{id:'whale',revision:saved.revision,activate:true});
  assert.deepEqual(loadAvatar(local).settings,settings);
  writeFileSync(join(dest,'model.bin'),Buffer.alloc(avatar.model.length));
  assert.equal(loadAvatar(local,'whale'),null);
});
