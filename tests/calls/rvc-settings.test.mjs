import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {linkSync,mkdirSync,mkdtempSync,renameSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {openVault} from '../../platform/storage/vault.mjs';
import {createDialogue} from '../../apps/server/dialogue.mjs';
import {rvcCatalog,rvcMenu,rvcOptions,rvcSelection,setRvcOption} from '../../providers/conversion/rvc-settings.mjs';

function fixture(t){
  const root=mkdtempSync(join(tmpdir(),'astra-rvc-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const weights=join(root,'assets','weights'),indices=join(root,'assets','indices');
  for(const dir of [weights,indices])mkdirSync(dir,{recursive:true});
  // Deliberately not models: discovery must never deserialize these.
  const put=(dir,name)=>writeFileSync(join(dir,name),'test fixture');
  for(const name of ['Base.pth','銀の竜 2.pth','plain.pth'])put(weights,name);
  for(const name of ['BASE.index','銀の竜 2.index','extra.index'])put(indices,name);
  const catalog=options=>rvcCatalog({rvcHome:root,rvcWeights:'base.pth',...options});
  return {root,weights,indices,put,catalog};
}
const id=(prefix,name)=>prefix+createHash('sha256').update(name.toLowerCase()).digest('hex').slice(0,16);
const base=id('m','Base'),other=id('m','銀の竜 2'),extra=id('i','extra');
const empty={rvcModel:'',rvcIndex:'none',rvcIndexRate:0,rvcPitch:0};

test('A panel refresh discovers new models without writing preferences or calling external services',t=>{
  const {weights,indices,put,catalog}=fixture(t);
  let saved,hooks,last,writes=0,fail=false;
  const bot=createDialogue({owner:'owner',rvc:catalog(),canConvert:selection=>!!selection,
    voiceFactory:handlers=>{hooks=handlers;return {stop(){}};},
    openStorage:()=>({load:()=>null,save:data=>{if(fail)throw Error('disk');writes++;saved=structuredClone(data);}}),
    ask:()=>assert.fail('no model'),send:()=>assert.fail('no QQ'),
    recall:{prune(){},mode:'offline'},report:(_,value)=>last=value});
  assert.equal(bot.configure('rvcPitch',5),'unavailable');
  bot.ready();
  assert.equal(last.rvcLanguage,undefined);
  assert.equal(bot.configure('rvcLanguage','invalid'),'invalid');
  assert.equal(bot.configure('rvcLanguage','fr'),'invalid');
  assert.equal(hooks.callTuning().rvcLanguage,undefined);
  const before=writes;
  put(weights,'fresh.pth');put(indices,'fresh.index');
  const fresh=id('m','fresh');
  assert.equal(bot.configure('rvcModel',fresh),'invalid');
  assert.equal(bot.refreshRvc(catalog()).rvcModel,base);
  assert.equal(bot.refreshRvc(catalog()).rvcLanguage,undefined);
  assert.equal(writes,before);
  assert.equal(bot.configure('rvcModel',fresh),'ok');
  assert.equal(last.rvcIndex,id('i','fresh'));
  assert.equal(bot.configure('rvcIndexRate',42),'ok');
  assert.equal(bot.configure('rvcPitch',-2),'ok');
  const expected={weights:'fresh.pth',index:'fresh.index',rate:42,pitch:-2};
  assert.deepEqual(hooks.conversionSettings(),expected);
  assert.equal(last.rvcReady,true);
  assert.equal(bot.configure('rvcModel',base),'ok');
  assert.equal(last.rvcLanguage,undefined);
  assert.equal(last.rvcIndexRate,0);assert.equal(last.rvcPitch,0);
  assert.equal(bot.configure('rvcModel',fresh),'ok');
  assert.deepEqual(hooks.conversionSettings(),expected);
  assert.doesNotMatch(JSON.stringify([saved,last,hooks.callTuning()]),/fresh\.pth|fresh\.index/);
  fail=true;
  assert.equal(bot.configure('rvcIndexRate',1),'storage');
  assert.equal(saved.rvcProfiles[fresh].rate,42);
  assert.equal(last.rvcIndexRate,42);
  bot.disconnect();
  assert.equal(hooks.conversionSettings(),null);
});

test('RVC discovers only regular files in its two local folders and presents stable names without paths',t=>{
  const {root,weights,indices,put,catalog}=fixture(t);
  for(const name of ['wrong.pth.exe','.hidden.pth','invalid .pth','ignored.index'])put(weights,name);
  writeFileSync(join(weights,'empty.pth'),'');
  put(indices,'ignored.pth');put(root,'outside.index');
  mkdirSync(join(weights,'directory.pth'));
  put(join(weights,'directory.pth'),'nested.pth');
  const c=catalog();
  assert.equal(c.defaultId,base);
  assert.deepEqual(c.models.map(m=>m.file).sort(),['Base.pth','plain.pth','銀の竜 2.pth']);
  assert.equal(c.indices.length,3);
  const menu=rvcMenu(c);
  assert.equal(menu.languages,undefined);
  assert.equal(rvcSelection({rvcModel:base},menu),null);
  assert.deepEqual(menu.models.find(m=>m.id===other),{id:other,name:'銀の竜 2'});
  assert.deepEqual(menu.indices.find(i=>i.id===extra),{id:extra,name:'extra'});
  assert.deepEqual(rvcOptions({},c),{rvcModel:base,rvcIndex:id('i','Base'),rvcIndexRate:0,rvcPitch:0});
  assert.deepEqual(rvcSelection({},c),{weights:'Base.pth',index:'BASE.index',rate:0,pitch:0});
  assert.deepEqual(rvcSelection({rvcModel:id('m','plain')},c),{weights:'plain.pth',index:'',rate:0,pitch:0});
  assert.deepEqual(rvcOptions({},catalog({rvcWeights:undefined})),empty);
  assert.equal(rvcSelection({},catalog({rvcWeights:'not-installed.pth'})),null);
});

test('RVC matches a unique training export, respects literal names and does not guess ambiguous pairs',t=>{
  const {weights,indices,put,catalog}=fixture(t);
  const name='[声] ミカ (12)';
  put(weights,name+'.pth');
  const first='added_IVF768_Flat_nprobe_5_'+name+'_v2.index';
  put(indices,first);
  const profile={rvcModel:id('m',name)};
  assert.equal(rvcSelection(profile,catalog()).index,first);
  put(indices,'added_IVF256_Flat_nprobe_1_'+name+'_v2.index');
  assert.equal(rvcSelection(profile,catalog()).index,'');
  put(indices,name+'.index');
  assert.equal(rvcSelection(profile,catalog()).index,name+'.index');
});

test('a configured index and strength apply to the default model only',t=>{
  const {catalog}=fixture(t);
  const c=catalog({rvcIndex:'EXTRA.index',rvcIndexRate:48});
  assert.deepEqual(rvcSelection(null,c),{weights:'Base.pth',index:'extra.index',rate:48,pitch:0});
  const data={};
  assert.ok(setRvcOption(data,c,'rvcModel',other));
  assert.deepEqual(rvcSelection(data,c),{weights:'銀の竜 2.pth',index:'銀の竜 2.index',rate:0,pitch:0});
  assert.ok(setRvcOption(data,c,'rvcModel',base));
  assert.equal(rvcOptions(data,c).rvcIndexRate,48);
  assert.equal(rvcOptions({},catalog({rvcIndexRate:'48'})).rvcIndexRate,0);
  assert.equal(rvcOptions({},catalog({rvcIndexRate:35})).rvcIndexRate,35);
});

test('per-model preferences survive vault reload and do not mutate another snapshot or account',t=>{
  const {root,catalog}=fixture(t),c=catalog();
  const key=randomBytes(32),db=openVault(root,key,'fixture','owner');
  const original={version:2,notes:[],ttsJa:'unrelated',rvcProfiles:{[base]:{extra:'keep',index:extra,rate:15,pitch:3}}};
  const next={...original};
  assert.ok(setRvcOption(next,c,'rvcPitch',-24));
  assert.equal(original.rvcProfiles[base].pitch,3);
  assert.equal(next.rvcProfiles[base].extra,'keep');
  assert.ok(setRvcOption(next,c,'rvcModel',other));
  assert.ok(setRvcOption(next,c,'rvcIndexRate',48));
  assert.ok(setRvcOption(next,c,'rvcPitch',24));
  db.save(next);
  const stored=db.load();
  assert.equal(stored.ttsJa,'unrelated');
  assert.deepEqual(rvcSelection(stored,c),{weights:'銀の竜 2.pth',index:'銀の竜 2.index',rate:48,pitch:24});
  assert.ok(setRvcOption(stored,c,'rvcModel',base));
  assert.deepEqual(rvcSelection(stored,c),{weights:'Base.pth',index:'extra.index',rate:15,pitch:-24});
  assert.ok(setRvcOption(stored,c,'rvcIndex','none'));
  assert.deepEqual(rvcSelection(stored,c),{weights:'Base.pth',index:'',rate:0,pitch:-24});
  assert.equal(setRvcOption(stored,c,'rvcIndexRate',1),false);
  assert.ok(setRvcOption(stored,c,'rvcIndex',extra));
  assert.equal(rvcOptions(stored,c).rvcIndexRate,0);
  assert.ok(setRvcOption(stored,c,'rvcIndexRate',100));
  assert.ok(setRvcOption(stored,c,'rvcModel',other));
  assert.equal(rvcOptions(stored,c).rvcIndexRate,48);
  assert.equal(openVault(root,key,'fixture','other').load(),null);
});

test('a missing explicit model or index cannot silently activate a substitute',t=>{
  const {weights,indices,catalog}=fixture(t);
  const c=catalog(),data={};
  assert.ok(setRvcOption(data,c,'rvcModel',other));
  assert.ok(setRvcOption(data,c,'rvcIndex',extra));
  assert.ok(setRvcOption(data,c,'rvcIndexRate',50));
  renameSync(join(indices,'extra.index'),join(indices,'renamed.index'));
  const after=catalog({rvcIndex:'extra.index',rvcIndexRate:48});
  assert.deepEqual(rvcOptions({},after),{...empty,rvcModel:base});
  assert.deepEqual(rvcOptions(data,after),{...empty,rvcModel:other});
  assert.equal(rvcSelection(data,after).index,'');
  renameSync(join(weights,'銀の竜 2.pth'),join(weights,'renamed.pth'));
  assert.equal(rvcSelection(data,catalog()),null);
  assert.deepEqual(rvcOptions(data,catalog()),empty);
});

test('invalid IDs, paths, payloads and out-of-range numbers are not written',t=>{
  const {catalog}=fixture(t),c=catalog(),data={notes:[],ttsJa:'iro'};
  const original=structuredClone(data);
  for(const value of ['Base.pth','BASE.index','./Base.pth','../other','D:\\unknown','CON','__proto__',1,[],{},null]){
    assert.equal(setRvcOption(data,c,'rvcModel',value),false);
    assert.equal(setRvcOption(data,c,'rvcIndex',value),false);
  }
  for(const value of ['0',false,{},[],NaN,Infinity,undefined,null,2.5]){
    assert.equal(setRvcOption(data,c,'rvcIndexRate',value),false);
    assert.equal(setRvcOption(data,c,'rvcPitch',value),false);
  }
  for(const value of [-1,101])assert.equal(setRvcOption(data,c,'rvcIndexRate',value),false);
  for(const value of [-25,25])assert.equal(setRvcOption(data,c,'rvcPitch',value),false);
  assert.equal(setRvcOption(data,c,'rvcModel',extra),false);
  assert.equal(setRvcOption(data,c,'rvcIndex',other),false);
  assert.equal(setRvcOption(data,c,'__proto__',other),false);
  assert.deepEqual(data,original);
  assert.deepEqual(rvcOptions({rvcProfiles:{[base]:{index:'../bad',rate:99,pitch:25}}},c),{...empty,rvcModel:base});
  for(const paths of [null,{}, {rvcHome:'../RVC'},{rvcHome:'\\\\?\\C:\\models'},{rvcHome:'\\\\.\\NUL'}]){
    assert.deepEqual(rvcCatalog(paths),{models:[],indices:[],defaultId:''});
  }
});

test('RVC skips hard links and redirected directories while keeping large libraries available',t=>{
  const {root,weights,indices,put,catalog}=fixture(t);
  put(root,'outside.pth');
  linkSync(join(root,'outside.pth'),join(weights,'copy.pth'));
  assert.ok(!catalog().models.some(m=>m.file==='copy.pth'));
  for(let i=0;i<72;i++){
    put(weights,'a'+i+'.pth');put(indices,'a'+i+'.index');
  }
  const large=catalog({rvcWeights:'銀の竜 2.pth'});
  assert.equal(large.models.length,75);assert.equal(large.indices.length,75);
  assert.equal(large.defaultId,other);assert.equal(rvcSelection({},large).index,'銀の竜 2.index');
  const moved=join(root,'not-indices');
  renameSync(indices,moved);symlinkSync(moved,indices,'junction');
  assert.deepEqual(catalog().indices,[]);
});
