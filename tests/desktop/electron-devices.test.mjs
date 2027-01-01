import {test} from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {readFileSync} from 'node:fs';
import {setImmediate as settle} from 'node:timers/promises';

const file=name=>readFileSync(new URL('../../apps/call/client/'+name,import.meta.url),'utf8');
const devices=file('live-devices.js'),client=file('live-client.js');
const camera=client.slice(client.indexOf('async function cameraStream('),client.indexOf('async function openVideo('));
const dial=client.slice(client.indexOf('async function dial('),client.indexOf('function desktopError('));
const rows=[
  {kind:'audioinput',deviceId:'default',label:'System'},
  {kind:'audioinput',deviceId:'first',label:''},{kind:'audioinput',deviceId:'second',label:'USB 麦克风'},
  {kind:'videoinput',deviceId:'front',label:'内置摄像头'},{kind:'videoinput',deviceId:'back',label:''},
  {kind:'audiooutput',deviceId:'speaker',label:'not listed'}
];
function simulated({desktop=true,hostname='127.0.0.1',top=true}={}){
  const requests=[],els=new Map();
  let lookups=0;
  class Target extends EventTarget{
    constructor(){super();this.value='';this.options=[];this.open=false;this.hidden=true;}
    before(el){el.anchor=this;}
    replaceChildren(...items){this.options=items;}
  }
  const $=id=>{
    if(!els.has(id))els.set(id,new Target());
    return els.get(id);
  };
  class Option{constructor(text,value){this.text=text;this.value=value;}}
  const stream={getTracks:()=>[]};
  const mediaDevices=Object.assign(new Target(),{
    async enumerateDevices(){lookups++;return rows;},
    async getUserMedia(opts){requests.push(structuredClone(opts));return stream;}
  });
  const window={dragonDesktopCall:desktop};
  window.top=top?window:{};
  const context={window,Option,location:{protocol:'http:',hostname,pathname:'/'},navigator:{mediaDevices},
    document:{getElementById:$,visibilityState:'visible'}};
  runInNewContext(devices,context);
  const panel=$('desktopDevices');
  async function expand(){
    panel.open=true;
    panel.dispatchEvent(new Event('toggle'));
    await settle();
  }
  return {$,panel,requests,mediaDevices,context,picker:window.AstraDevices,lookups:()=>lookups,expand};
}

test('only the Electron top-level loopback call has device controls; enumeration is lazy and passive',async()=>{
  for(const other of [{desktop:false},{desktop:'true'},{hostname:'example.com'},{top:false}]){
    const f=simulated(other);
    assert.equal(f.picker,undefined);
    await f.expand();
    assert.equal(f.panel.hidden,true);
    assert.equal(f.lookups(),0);
  }
  const {picker,$,panel,requests,lookups,expand}=simulated();
  assert.equal(panel.hidden,true);
  picker.mode('ready');
  assert.equal(panel.hidden,false);
  assert.equal(panel.anchor,$('backgroundHint'));
  assert.equal(lookups(),0);
  await expand();
  assert.deepEqual($('callMic').options.map(o=>o.text),['系统默认','麦克风 1','USB 麦克风']);
  assert.deepEqual($('callCamera').options.map(o=>o.text),['系统默认','内置摄像头','摄像头 2']);
  assert.deepEqual(structuredClone(picker.audio()),{});
  assert.deepEqual(structuredClone(picker.video()),{});
  $('callMic').value='second';
  $('callCamera').value='back';
  for(const field of ['callMic','callCamera'])$(field).dispatchEvent(new Event('change'));
  assert.deepEqual(requests,[]);
});

test('selected inputs reach only their intended capture requests. A missing camera cannot fall back to another lens',async()=>{
  const {picker,context,$,expand,requests,mediaDevices,panel}=simulated();
  picker.mode('ready');
  await expand();
  $('callMic').value='second';
  $('callCamera').value='back';
  Object.assign(context,{mode:()=>'ready',expiry:Infinity,serial:0,localAsr:true,subscription:false,cameraDefault:false,$,
    setMode:picker.mode,setTimeout(){},recorder:null});
  const original=mediaDevices.getUserMedia;
  // End the fake call immediately at browser capture. No signalling is set up.
  mediaDevices.getUserMedia=options=>{context.serial++;return original(options);};
  await runInNewContext(dial+'\ndial()',context);
  assert.equal(requests[0].video,false);
  assert.deepEqual(requests[0].audio.deviceId,{exact:'second'});
  assert.equal(requests[0].audio.echoCancellation,true);
  assert.equal(panel.hidden,true);
  picker.mode('active');
  assert.equal(panel.anchor,$('cameraNote'));assert.ok($('callMic').disabled);
  assert.ok($('micProbe').hidden);
  await expand();
  assert.equal(requests.length,1);
  const cameraStream=runInNewContext(camera+'\ncameraStream',context);
  mediaDevices.getSupportedConstraints=()=>({resizeMode:true});
  mediaDevices.getUserMedia=async opts=>{
    requests.push(structuredClone(opts));
    if(requests.length===2)throw {name:'OverconstrainedError',constraint:'resizeMode'};
    return 'camera';
  };
  await cameraStream('user',false,()=>true);
  assert.equal(requests.length,3);
  for(const item of requests.slice(1)){
    assert.equal(item.audio,false);
    assert.equal(item.video.facingMode,undefined);
    assert.deepEqual(item.video.deviceId,{exact:'back'});
  }
  picker.camera(true,false,true);
  assert.ok($('callCamera').disabled);
  picker.camera(true,false,false);
  assert.ok(!$('callCamera').disabled);
  mediaDevices.enumerateDevices=async()=>[];
  mediaDevices.dispatchEvent(new Event('devicechange'));
  await settle();
  assert.equal($('callCamera').value,'back');
  assert.equal($('callCamera').options.at(-1).text,'原设备已断开');
  let attempts=0;
  mediaDevices.getUserMedia=async()=>{attempts++;throw {name:'OverconstrainedError',constraint:'deviceId'};};
  await assert.rejects(cameraStream('user',false,()=>true));
  assert.equal(attempts,1);
});

test('only a trusted, visible, pre-call click may request microphone labels. Late or denied previews never dial',async()=>{
  for(const scenario of ['accept','deny','exit','list failure']){
    const {picker,context,$,expand,mediaDevices}=simulated();
    const wait=Promise.withResolvers(),actions=[];
    mediaDevices.getUserMedia=opts=>{actions.push(structuredClone(opts));return wait.promise;};
    const click=isTrusted=>$('listMics').onclick({isTrusted});
    picker.mode('ready');
    await click(true);
    await expand();
    await click(false);
    context.document.visibilityState='hidden';
    await click(true);
    assert.deepEqual(actions,[]);
    context.document.visibilityState='visible';
    const pending=click(true);
    assert.ok($('start').disabled&&picker.busy);
    await click(true);
    assert.deepEqual(actions,[{video:false,audio:{}}]);
    Object.assign(context,{mode:()=>'ready'});
    await runInNewContext(dial+'\ndial()',context);
    if(scenario==='exit')picker.mode('ended');
    if(scenario==='list failure')mediaDevices.enumerateDevices=async()=>{throw Error('fixture');};
    if(scenario==='deny')wait.reject(Error('not permitted'));
    else wait.resolve({getTracks:()=>[{stop(){actions.push('stopped');}},{stop(){actions.push('stopped');}}]});
    await pending;await settle();
    assert.equal($('start').disabled,false);assert.equal(picker.busy,false);
    assert.deepEqual(actions.slice(1),scenario==='deny'?[]:['stopped','stopped']);
    if(scenario==='deny')assert.match($('deviceHint').textContent,/未能列出/);
    if(scenario==='exit')assert.equal($('callMic').options.length,0);
    if(scenario==='list failure')assert.match($('deviceHint').textContent,/读不到/);
    picker.mode('active');
    await expand();
    await click(true);
    assert.equal(actions.length,scenario==='deny'?1:3);
  }
});

test('late device enumeration cannot resurrect a closed invitation or overwrite a newer list',async()=>{
  const {picker,$,mediaDevices,expand}=simulated();
  const slow=Promise.withResolvers(),late=Promise.withResolvers();
  picker.mode('ready');
  mediaDevices.enumerateDevices=()=>slow.promise;
  await expand();
  mediaDevices.enumerateDevices=async()=>rows;
  mediaDevices.dispatchEvent(new Event('devicechange'));
  await settle();
  slow.resolve([]);await settle();
  assert.equal($('callMic').options.length,3);
  mediaDevices.enumerateDevices=()=>late.promise;
  mediaDevices.dispatchEvent(new Event('devicechange'));
  picker.mode('ended');late.resolve(rows);
  await settle();
  assert.equal($('callMic').options.length,0);
  assert.equal($('callCamera').options.length,0);
});
