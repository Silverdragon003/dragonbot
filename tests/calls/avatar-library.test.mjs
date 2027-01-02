import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,mkdirSync,rmSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';
import {runInNewContext} from 'node:vm';
import * as modules from 'node:module';
import {digest,packFiles,resourceName,openBundle} from '../../apps/call/avatar-package.mjs';
import {avatarLibrary,avatarRuntimes,loadAvatar,readCharacter,saveCharacter} from '../../apps/call/avatar.mjs';
import {openAvatarStudio,openAvatarPreview} from '../../apps/call/avatar-studio.mjs';
import {createPet} from '../../apps/call/studio/pet.js';
import {cubismRuntime,cubismVersion} from '../../apps/call/cubism-runtime.mjs';
import {createCalls} from '../../apps/call/live.mjs';
import {expressionTriggers,liveSession} from '../../providers/realtime/live-model.mjs';
import {profile,enabledSpecials,placement,mapping,overrides} from '../../sdk/avatar-options.js';

const data=x=>Buffer.from(JSON.stringify(x));
const one=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aQ/8AAAAASUVORK5CYII=','base64');
const entry='星空.model3.json';
function sources(refs={}){
  const spec={Version:3,FileReferences:{Moc:'m.moc3',Textures:['图像/1.png'],
    Expressions:[{Name:'眨眼',File:'happy.exp3.json'}],DisplayInfo:'m.cdi3.json',
    Motions:{Play:[{File:'test.motion3.json',Sound:'private.wav'}]},...refs},
    Groups:[{Target:'Parameter',Name:'LipSync',Ids:['Open_Jaw']}]};
  return new Map([[entry,data(spec)],['m.moc3',Buffer.concat([Buffer.from('MOC3'),Buffer.alloc(90)])],
    ['图像/1.png',one],['happy.exp3.json',data({Parameters:[{Id:'Cheek',Value:1,Blend:'Overwrite'}]})],
    ['test.motion3.json',data({Meta:{Duration:1,CurveCount:0,TotalPointCount:0,TotalSegmentCount:0,Loop:true},Curves:[],
      UserData:[{Value:'private event'}]})],['m.cdi3.json',data({Parameters:[{Id:'Open_Jaw',Name:'嘴巴'}]})],
    ['runtime.js',Buffer.from('do not execute')],['private.wav',Buffer.from('private sound')]]);
}
function bundle(map,entryName=entry){
  const descriptor=data({entry:entryName,files:[...map].map(([name,b])=>[name,b.length])});
  const prefix=Buffer.alloc(4);prefix.writeUInt32LE(descriptor.length);
  return Buffer.concat([prefix,descriptor,...map.values()]);
}
const header=b=>JSON.parse(b.subarray(4,4+b.readUInt32LE()));
function sandbox(t){
  const root=mkdtempSync(join(tmpdir(),'astra-studio-'));
  t.after(()=>rmSync(root,{force:true,recursive:true}));
  return root;
}
test('Cubism imports contain only referenced assets. Model sounds, events and scripts do not travel',()=>{
  const {id,label,kind,bytes}=openBundle(bundle(sources()));
  assert.equal(id,digest(bytes));assert.equal(label,'星空');assert.equal(kind,'cubism');
  const h=header(bytes);
  assert.deepEqual(h.groups.LipSync,['Open_Jaw']);
  assert.equal(h.names.Open_Jaw,'嘴巴');assert.equal(h.model,94);
  assert.deepEqual(h.textures,[one.length]);
  assert.deepEqual(h.expressions[0].params,[{id:'Cheek',value:1,blend:'Overwrite'}]);
  assert.equal(h.motions.length,1);
  assert.doesNotMatch(bytes.toString(),/private|do not execute|runtime\.js|\.png|\.wav|"Loop":true/);
  const more=sources();more.delete('private.wav');more.delete('runtime.js');
  assert.equal(packFiles(entry,more).id,id);
});
test('Cubism keeps usable curves while ignoring incomplete or unknown optional motion tracks',()=>{
  const files=sources({Motions:{Play:['linear','bezier','other','cut','count','bad'].map(k=>({File:k+'.motion3.json'}))}});
  const track=(values,points=2)=>data({
    Meta:{Duration:1,CurveCount:1,TotalSegmentCount:1,TotalPointCount:points},
    Curves:[{Id:'Cheek',Target:'Parameter',Segments:values}]
  });
  files.set('linear.motion3.json',track([0,0,0,1,1]));
  files.set('bezier.motion3.json',track([0,0,1,.3,0,.6,1,1,1],4));
  files.set('other.motion3.json',track([0,0,8,1,1]));
  files.set('cut.motion3.json',track([0,0,1,1,1]));
  files.set('count.motion3.json',track([0,0,2,1,1],9));
  files.set('bad.motion3.json',Buffer.from('{'));
  const result=header(packFiles(entry,files).bytes);
  assert.deepEqual(result.motions.map(m=>m.name),['Play · linear','Play · bezier']);
});
test('untrusted imports reject paths outside the package, bad lengths and oversized textures',()=>{
  for(const bad of ['..','C:\\a.png','/a.png','\\\\host\\a.png','data:image/png','https://x/a.png','parts/../1.png','%2e%2e/secret','x?u','p\0a'])
    assert.throws(()=>resourceName(bad));
  assert.equal(resourceName('.\\头像\\123.png'),'头像/123.png');
  for(const refs of [{Textures:['../1.png']},{Moc:'runtime.js'},{Moc:'missing'},{Textures:[]},
    {Textures:['runtime.js']},{Physics:'m.cdi3.json'},{Pose:'m.cdi3.json'}])
    assert.throws(()=>openBundle(bundle(sources(refs))));
  const prior=bundle(sources());
  assert.throws(()=>openBundle(prior.subarray(0,9)));
  assert.throws(()=>openBundle(prior.subarray(0,-1)));
  assert.throws(()=>openBundle(Buffer.concat([prior,Buffer.from('extra')])));
  const map=sources(),bomb=Buffer.from(one);bomb.writeUInt32BE(90000,16);map.set('图像/1.png',bomb);
  assert.throws(()=>packFiles(entry,map),/分辨率/);
});
test('LangCore packages preserve custom expressions, share referenced layers and require no hard-coded name',()=>{
  const files=new Map([['pack.json',data({id:'new',expressions:[{nameZh:'惊讶',params:{ParamEyeLOpen:1}}]})],
    ['rig.json',data({schema:2,parts:[{id:'a',src:'色彩/a.png'},{id:'b',src:'色彩/a.png'}]})],['色彩/a.png',one]]);
  const p=openBundle(bundle(files,'pack.json')),h=header(p.bytes);
  assert.equal(p.kind,'langcore');assert.equal(h.expressions[0].name,'惊讶');
  assert.deepEqual(h.sizes,{'色彩/a.png':one.length});
  assert.equal(h.rig.parts.length,2);
  assert.equal(packFiles('rig.json',files).kind,'langcore');
  files.set('rig.json',data({schema:2,parts:[{id:'a',src:'http://x.png'}]}));
  assert.throws(()=>packFiles('pack.json',files));
});
test('bounded per-model settings separate portrait and full body and prevent offscreen offsets',()=>{
  const a=profile(),b=profile({view:'full',portrait:{zoom:170,x:-20},full:{zoom:150,x:160},intensity:300,
    expressions:{shy:{kind:'expression',index:3},other:{kind:'off'}},gestures:{nod:{kind:'motion',index:999}},
    links:{ParamMouthOpenY:'Wow',ParamEyeROpen:'__proto__',Other:'foo'},title:'never in prompt'});
  assert.equal(a.view,'portrait');assert.equal(a.portrait.zoom,100);assert.equal(a.full.zoom,100);
  assert.equal(b.view,'full');assert.equal(b.portrait.zoom,170);assert.equal(b.full.zoom,100);
  assert.equal(b.full.x,65);assert.equal(b.intensity,150);assert.deepEqual(b.links,{ParamMouthOpenY:'Wow'});
  assert.deepEqual(b.gestures,{});assert.deepEqual(b.expressions,{shy:{kind:'expression',index:3}});
  assert.deepEqual(profile(b),b);assert.equal(b.title,undefined);
  assert.deepEqual(placement(b.full,'full',300,500,270,450),[14,0]);
  assert.deepEqual(placement(b.portrait,'portrait',300,500,270,450),[-60,0]);
  assert.equal(mapping({expression:'shy',power:1,gesture:'nod',strength:1},b).state.expression,'neutral');
  const seen=[];
  overrides({expression:'shy',gesture:'none',power:1},b,[null,null,null,{params:[{id:'L',value:1,blend:'Add'}]}],(...x)=>seen.push(x));
  assert.deepEqual(seen,[['L',1,1.5,'Add']]);
});
test('editor and call code can only use verified engines and exact package digests',t=>{
  const root=sandbox(t),dir=join(root,'avatar','characters'),engine=join(root,'avatar',cubismVersion);
  mkdirSync(dir,{recursive:true});mkdirSync(engine);
  writeFileSync(join(engine,'core.js'),'fake');writeFileSync(join(engine,'framework.js'),'fake');
  assert.equal(cubismRuntime(root),null);assert.equal(avatarRuntimes(root).size,0);
  const p=packFiles(entry,sources());
  assert.throws(()=>saveCharacter(root,{id:p.id,revision:0},p),/组件/);
  assert.throws(()=>saveCharacter(root,{id:p.id,revision:66},p),/更新/);
  assert.throws(()=>readCharacter(root,'../config'));
  writeFileSync(join(dir,p.id+'.bin'),p.bytes);
  assert.deepEqual(readCharacter(root,p.id),p.bytes);
  writeFileSync(join(dir,p.id+'.bin'),'tampered');
  assert.throws(()=>readCharacter(root,p.id),/变化/);
  writeFileSync(join(dir,'characters.json'),data({active:p.id,revision:2,models:[{kind:'cubism',id:p.id,label:'x',settings:{view:'full'}}]}));
  assert.equal(avatarLibrary(root).models[0].settings.view,'full');
  assert.equal(loadAvatar(root),null);
  assert.equal(openAvatarPreview(root,'off'),null);
  assert.equal(openAvatarPreview(root,p.id),null);
});
test('editor is isolated on loopback. Its credentials are not in GETs and cannot authorise cross-origin calls',async t=>{
  const root=sandbox(t),s=await openAvatarStudio(root);
  t.after(()=>s.close());
  const {origin,hash}=new URL(s.url);
  const headers={origin,authorization:'Bearer '+hash.slice(1),'content-type':'application/json'};
  const post=(path,extra={},body='{}')=>fetch(origin+path,{method:'POST',headers:{...headers,...extra},body});
  const page=await fetch(origin);
  assert.equal(page.status,200);assert.ok(!(await page.text()).includes(hash.slice(1)));
  assert.equal(page.headers.get('x-frame-options'),'DENY');
  assert.match(page.headers.get('content-security-policy'),/frame-ancestors 'none';/);
  assert.equal((await fetch(origin+'/portrait')).status,404);
  assert.match(page.headers.get('permissions-policy'),/microphone=\(\)/);
  assert.doesNotMatch(page.headers.get('content-security-policy'),/'unsafe-eval'|'unsafe-inline'/);
  for(const path of ['/local/model','/local/list','/api/watch','/studio/index.html','/preview.js','/preview.css','/cubism-core.js','/dragon-runtime.js'])
    assert.equal((await fetch(origin+path)).status,404);
  assert.equal((await post('/local/list',{origin:'https://example.org'})).status,403);
  assert.equal((await post('/local/list',{authorization:'Bearer '+randomBytes(24).toString('hex')})).status,403);
  assert.equal((await post('/api/check')).status,404);
  assert.equal((await post('/local/model',{},'{"id":"../asset"}')).status,400);
  assert.equal((await post('/local/import',{'content-type':'application/octet-stream'},bundle(sources()))).status,400);
  const list=await (await post('/local/list')).json();
  assert.deepEqual(list.engines,{cubism:false,langcore:false});assert.deepEqual(list.models,[]);
  s.close();assert.ok(s.closed);
});
const panelOrigin='http://127.0.0.1:4321';
test('a portrait accepts only the exact origin of a numeric loopback port',t=>{
  const root=sandbox(t);
  for(const parentOrigin of [null,false,{},'', '*','https://127.0.0.1:5443','http://localhost:1234','http://127.0.0.2:1234',
    'http://127.0.0.1','http://127.0.0.1:0','http://127.0.0.1:65536','http://127.0.0.1:0102',
    panelOrigin+'/',panelOrigin+'#x',panelOrigin+'@example.org',panelOrigin+' *',panelOrigin+'\r\nX-Test: value'])
    assert.throws(()=>openAvatarPreview(root,'off',{parentOrigin}),/本机管理地址/);
  assert.equal(openAvatarPreview(root,'off',{parentOrigin:panelOrigin}),null);
});
test('only embedded HTML permits the panel and only the authenticated frame can release its model',
  {skip:!modules.registerHooks},async t=>{
  // Supply model bytes without shipping a renderer or bypassing verification in production.
  const script=new URL('../../apps/call/avatar-studio.mjs?fixture',import.meta.url);
  const hook=modules.registerHooks({resolve(name,context,next){
    if(context.parentURL!==script.href||name!=='./avatar.mjs')return next(name,context);
    return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(`
      export const avatarLibrary=null,avatarRuntimes=null,readCharacter=null,saveCharacter=null;
      export const loadAvatar=()=>({kind:'langcore',model:Buffer.from('fixture')});
    `)};
  }});
  const {openAvatarPreview:preview}=await import(script.href).finally(()=>hook.deregister());
  for(const embedded of [true,false]){
    const s=await preview(sandbox(t),'silver',embedded?{parentOrigin:panelOrigin}:undefined);
    t.after(()=>s.close());
    const {origin,hash,pathname}=new URL(s.url);
    assert.equal(pathname,embedded?'/portrait':'/');
    assert.match(hash,/^#[0-9a-f]{48}$/);
    const headers={origin,authorization:'Bearer '+hash.slice(1)};
    const post=(name,extra)=>fetch(origin+'/local/'+name,{method:'POST',headers:{...headers,...extra}});
    const page=await fetch(origin+pathname);
    assert.equal(page.status,200);
    assert.ok(!(await page.text()).includes(hash.slice(1)));
    const csp=page.headers.get('content-security-policy').split('; ');
    assert.ok(csp.includes('frame-ancestors '+(embedded?panelOrigin:"'none'")));
    assert.equal(page.headers.get('x-frame-options'),embedded?null:'DENY');
    assert.equal(page.headers.get('cross-origin-resource-policy'),embedded?'same-site':'same-origin');
    assert.match(page.headers.get('permissions-policy'),/camera=\(\), microphone=\(\), display-capture=\(\)/);
    assert.equal((await fetch(origin+(embedded?'/':'/portrait'))).status,404);
    for(const route of ['/local/model','/local/view','/local/ready','/studio.js'])assert.equal((await fetch(origin+route)).status,404);
    for(const name of ['view','model','ready']){
      assert.equal((await post(name,{origin:panelOrigin})).status,403);
      assert.equal((await post(name,{authorization:''})).status,403);
    }
    const view=await post('view');
    assert.equal(view.headers.get('cross-origin-resource-policy'),'same-origin');
    assert.equal(view.headers.get('x-frame-options'),'DENY');
    assert.equal((await view.json()).parentOrigin,embedded?panelOrigin:undefined);
    assert.equal(await (await post('model')).text(),'fixture');
    assert.equal((await post('save')).status,404);
    assert.equal((await post('ready')).status,embedded?200:404);
    assert.equal(s.closed,embedded);
  }
});
async function portrait({reduced=false,embedded=true,broken=false}={}){
  const sent=[],painted=[],requests=[],events=new EventTarget();
  const canvas=Object.assign(new EventTarget(),{dataset:{},clientWidth:300,clientHeight:480});
  const document={querySelector:()=>canvas};
  let now=0,frame,disposed=false;
  const window={dragonPetBridge:new EventTarget(),async AstraStage(el,kind,model,signal,less){
    if(broken)throw Error('renderer failed');
    return {dispose(){disposed=true;},paint(dt,pose,jaw,screen,settings){
      painted.push({jaw,talking:pose.talking,view:settings.view,reduced:less});
    }};
  }};
  window.parent=embedded?{postMessage(data,target){sent.push({...data,target});}}:window;
  const script=readFileSync(new URL('../../apps/call/studio/preview.js',import.meta.url),'utf8');
  await runInNewContext(script.replace(/^import .*$/m,''),{window,document,createPet,AbortController,
    location:{hash:'#token',pathname:embedded?'/portrait':'/'},history:{replaceState(){}},
    matchMedia:()=>({matches:reduced}),performance:{now:()=>now},addEventListener:events.addEventListener.bind(events),
    requestAnimationFrame(fn){frame=fn;},cancelAnimationFrame(){frame=null;},
    async fetch(path){
      requests.push(path);
      return {ok:true,arrayBuffer:()=>new ArrayBuffer(0),
        json:()=>({kind:'cubism',settings:{view:'portrait'},parentOrigin:embedded?panelOrigin:undefined})};
    }});
  return {canvas,sent,requests,window,get disposed(){return disposed;},
    draw(time){now=time;frame?.(now);return painted.at(-1);},
    send(data,origin=panelOrigin,source=window.parent){events.dispatchEvent(Object.assign(new Event('message'),{data,origin,source}));}};
}
test('portrait readiness follows the first paint, and mouth and shot commands require the exact parent',async()=>{
  const p=await portrait();
  assert.deepEqual(p.sent,[]);
  assert.deepEqual(p.requests,['/local/view','/local/model','/local/ready']);
  p.draw(50);
  assert.deepEqual(p.sent,[{type:'portrait-ready',kind:'cubism',view:'bust',target:panelOrigin}]);
  const mouth=level=>({type:'portrait-mouth',level}),full={type:'portrait-view',view:'full'};
  for(const msg of [mouth(.9),full]){
    p.send(msg,'http://127.0.0.1:4322');
    p.send(msg,panelOrigin,{});
  }
  for(const n of [NaN,Infinity,'1',-1,1.1])p.send(mouth(n));
  assert.deepEqual(p.draw(100),{jaw:0,talking:false,view:'portrait',reduced:false});
  p.send(full);p.send(mouth(.75));
  assert.deepEqual(p.draw(150),{jaw:.75,talking:true,view:'full',reduced:false});
  p.send(mouth(0));assert.equal(p.draw(200).jaw,0);
  p.send({type:'portrait-view',view:'bust'});p.send(mouth(1));
  assert.equal(p.draw(250).jaw,1);
  assert.deepEqual(p.draw(500),{jaw:0,talking:false,view:'portrait',reduced:false});
  assert.equal(p.sent.length,1);
  p.canvas.dispatchEvent(new Event('webglcontextlost'));
  assert.deepEqual(p.sent.at(-1),{type:'portrait-failed',target:panelOrigin});
  assert.ok(p.disposed);
});
test('failed frames release resources, reduced motion suppresses lips, and pet input stays separate',async()=>{
  const broken=await portrait({broken:true});
  assert.deepEqual(broken.sent,[{type:'portrait-failed',target:panelOrigin}]);
  assert.equal(broken.requests.at(-1),'/local/ready');
  const reduced=await portrait({reduced:true});
  reduced.draw(320);reduced.draw(500);reduced.send({type:'portrait-mouth',level:1});
  reduced.send({type:'portrait-view',view:'full'});
  assert.deepEqual(reduced.draw(640),{jaw:0,talking:false,view:'full',reduced:true});
  const pet=await portrait({embedded:false});
  pet.send({type:'portrait-view',view:'full'});
  assert.equal(pet.draw(50).view,'portrait');
  pet.window.dragonPetBridge.dispatchEvent(Object.assign(new Event('message'),{data:{type:'pet',view:'full'}}));
  assert.equal(pet.draw(150).view,'full');
  assert.deepEqual(pet.sent,[]);
  assert.deepEqual(pet.requests,['/local/view','/local/model']);
});
test('only configured special gestures enter the existing Decisions question, without model content',()=>{
  const preset=profile({gestures:{tail_wag:{kind:'param',id:'SecretTail',value:1},
    spread_wings:{kind:'off'},bristle:{kind:'motion',index:0},bad:{kind:'param',id:'Other'}}});
  const allowed=enabledSpecials(preset);assert.deepEqual(allowed,['tail_wag','bristle']);
  assert.deepEqual(enabledSpecials({...preset,intensity:0}),[]);
  assert.deepEqual(enabledSpecials(profile()),[]);
  for(const t of expressionTriggers(false,[...allowed,'other','bad instruction'])){
    assert.equal(t.decisions.questions.length,3);
    assert.deepEqual(t.decisions.questions[2].choices.map(x=>x.value).slice(6),allowed);
    assert.doesNotMatch(JSON.stringify(t),/SecretTail|bad instruction|spread_wings/);
  }
  const window={};runInNewContext(readFileSync(new URL('../../apps/call/client/live-reactions.js',import.meta.url),'utf8'),{window});
  const type='session.input_transcript.delta';
  for(const specials of [allowed,[]]){
    const r=window.AstraReactions({now:()=>1000,specials});r.enable(true);
    r.event({type,delta:'真的吗',event_id:'ok',start_ms:0,end_ms:100});
    r.event({type:'decision.event',source_event_id:'ok',source_event_type:type,trigger_id:'test',
      event:{type:'decision.completed',decision:{answers:[['expression','happy'],['intensity','high'],['gesture','tail_wag']].map(([name,choice])=>({type:'choice',name,choice}))}}});
    assert.equal(r.sample().gesture,specials.length?'tail_wag':'none');
  }
  const input=liveSession({},null,{customAvatar:true,avatarMode:'full'}).input;
  assert.match(input.at(-1).content[0].text,/Live2D 形象/);
  assert.doesNotMatch(input.at(-1).content[0].text,/鼓脸|银龙就是你/);
});
test('a call snapshots just one model. Its public scripts cannot expose the editor or override the choice',async t=>{
  const selected={kind:'cubism',custom:true,settings:profile({view:'full',gestures:{tail_wag:{kind:'param',id:'ParamTailSway',value:1}}}),
    core:Buffer.from('fixed-core'),framework:Buffer.from('fixed-framework'),model:Buffer.from('old'),decisions:true};
  let chosen=selected,live;
  const calls=createCalls({key:'offline',desktopPort:0,available:()=>false,converterAvailable:()=>false,artwork:()=>null,
    avatar:()=>chosen,readContext:async()=>({}),provider:async options=>{
      live=options;return {sdp:'answer',reactions:options.reactions,close(){}};
    }});
  t.after(()=>calls.stop());
  const {origin,hash}=new URL(await calls.invite({desktop:true})),token=hash.slice(1);
  chosen={...selected,model:Buffer.from('new')};
  const post=(path,params={})=>fetch(origin+path,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},
    body:JSON.stringify({token,...params})});
  const page=await fetch(origin);
  assert.match(page.headers.get('content-security-policy'),/wasm-unsafe-eval/);
  assert.doesNotMatch(page.headers.get('content-security-policy'),/'unsafe-eval'/);
  for(const path of ['/local/model','/local/save','/local/import','/studio.js','/dragon-runtime.js','/api/avatar'])
    assert.equal((await fetch(origin+path)).status,404);
  assert.equal((await post('/local/list')).status,403);
  assert.equal(await (await fetch(origin+'/cubism-core.js')).text(),'fixed-core');
  const {avatar}=await (await post('/api/check',{kind:'langcore'})).json();
  assert.equal(avatar.kind,'cubism');assert.deepEqual(avatar.specials,['tail_wag']);
  assert.equal(await (await post('/api/avatar',{id:'another'})).text(),'old');
  const sdp='v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=fingerprint:sha-256 F1:02\r\na=ice-ufrag:/m\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n';
  assert.equal((await post('/api/session',{avatarMode:'full',mode:'native',reactions:true,sdp,control:randomBytes(24).toString('hex'),specials:['spread_wings']})).status,201);
  assert.equal(live.customAvatar,true);assert.deepEqual(live.specials,['tail_wag']);
  assert.equal((await post('/api/avatar')).status,410);
});
