import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {readFileSync} from 'node:fs';
import {basename,join,resolve} from 'node:path';
import {runInNewContext} from 'node:vm';
import {createWake} from '../../desktop/electron/wake.mjs';

const person=(id,word)=>({id,name:'private name',enabled:true,ready:true,callAvailable:true,asr:true,
  run:'generation-1',call:{phase:'idle'},options:{show:true,listen:true,word}});
const a=person('astra','你好，银龙二号'),b=person('whale','你好大肥鱼');
const flush=()=>new Promise(done=>setImmediate(done));
const packets='dragonbot:wake:packet';

// No Electron or native runtime is launched. A fake pipe emits only the
// detector protocol and the renderer is evaluated separately with a fake mic.
function setup(t,overrides={}){
  let time=100000,partition;
  const calls=[],devices=[],states=[],children=[],windows=[];
  const session={
    webRequest:{onBeforeRequest(fn){session.before=fn;}},
    setPermissionCheckHandler(fn){this.check=fn;},
    setPermissionRequestHandler(fn){this.request=fn;},
    setDisplayMediaRequestHandler(fn){this.display=fn;}
  };
  class Window extends EventEmitter{
    constructor(options){
      super();windows.push(this);
      this.options=options;this.sent=[];
      this.webContents=Object.assign(new EventEmitter(),{
        mainFrame:{},ipc:new EventEmitter(),getURL:()=>this.url,isDestroyed:()=>this.destroyed,
        setWindowOpenHandler:fn=>{this.open=fn;},send:(...args)=>this.sent.push(args)
      });
    }
    async loadURL(url){this.url=url;this.webContents.mainFrame.url=url;}
    isDestroyed(){return !!this.destroyed;}
    destroy(){this.destroyed=true;this.emit('closed');}
    packet(kind,value,when=time,frame=this.webContents.mainFrame,sender=this.webContents){
      this.webContents.ipc.emit(packets,{sender,senderFrame:frame},kind,value,when);
    }
    sample(){this.packet('pcm',new Uint8Array(2048).fill(3));}
  }
  const electron={session:{fromPartition(name){partition=name;return session;}},BrowserWindow:Window};
  function spawn(node,args,options){
    const child=new EventEmitter();
    const data=[];
    child.stdin=Object.assign(new EventEmitter(),{
      writable:true,writableLength:0,
      write(block,done){data.push(typeof block==='string'?block:Buffer.from(block));done?.();},
      destroy(){this.writable=false;}
    });
    child.stdout=Object.assign(new EventEmitter(),{setEncoding(){}});
    const emitLine=text=>child.stdout.emit('data',text);
    Object.assign(child,{node,args,options,data,emitLine,pid:children.length+1,exitCode:null,signalCode:null,
      kill(signal){this.signalCode=signal;queueMicrotask(()=>child.emit('close',null,signal));}});
    children.push(child);
    return child;
  }
  const localRoot=resolve('mock-resources');
  const wake=createWake({electron,localRoot,node:resolve('fake-node'),spawn,now:()=>time,
    onState:value=>states.push(value),onDevices:list=>devices.push(list),onWake:id=>{
      assert.equal(windows.at(-1).destroyed,true);
      assert.equal(children.at(-1).stdin.writable,false);
      calls.push(id);
    },...overrides});
  t.after(()=>wake.close());
  const sync=(companions=[a,b],extra={})=>wake.sync({companions,...extra});
  async function ready(companions,extra){
    sync(companions,extra);
    children.at(-1).emitLine('rea');children.at(-1).emitLine('dy\n');
    await flush();
    return windows.at(-1);
  }
  return {localRoot,session,sync,ready,states,devices,children,windows,calls,wake,advance:n=>{time+=n;},partition:()=>partition};
}

test('a wake requires an eligible visible pet, explicit opt-in, unique phrases and an idle desktop',async t=>{
  const hidden=setup(t,{hidden:true});
  hidden.sync();
  assert.equal(hidden.children.length,0);
  const f=setup(t);
  f.wake.sync({});
  for(const options of [{},{listen:false,show:true},{listen:true,show:false}])f.sync([{...a,options}]);
  assert.equal(f.states.at(-1).phase,'off');
  for(const flags of [{enabled:false},{ready:false},{asr:false},{callAvailable:false}])f.sync([{...a,...flags}]);
  for(const phase of ['opening','ready','connecting','active'])f.sync([a,{...b,call:{phase}}]);
  f.sync([a],{paused:true});
  f.advance(3000);
  f.sync([a,person('other','你好银龙2号')]);
  f.sync([person('other','短句')]);
  assert.deepEqual(f.states.at(-1),{phase:'error',issue:'word'});
  assert.deepEqual(f.children,[]);
  assert.deepEqual(f.windows,[]);
  f.sync();
  assert.equal(f.children.length,1);
  assert.equal(f.windows.length,0);
  const child=f.children[0];
  assert.equal(child.options.cwd,join(f.localRoot,'asr'));
  assert.equal(basename(child.args[0]),'desktop-wake.mjs');
  assert.deepEqual(child.options.stdio,['pipe','pipe','ignore']);
  assert.equal(child.options.windowsHide,true);
  assert.ok(Object.keys(child.options.env).every(k=>/^(SystemRoot|WINDIR|TEMP|TMP|TMPDIR)$/i.test(k)));
  assert.match(child.data[0],/^[\x00-\x7f]+$/);
  assert.deepEqual(JSON.parse(child.data[0]),{words:['你好银龙2号','你好大肥鱼']});
  f.sync([], {paused:true});
  child.emitLine('ready\n');
  await flush();
  assert.ok(child.signalCode);
  assert.equal(f.windows.length,0);
});

test('the isolated microphone grant, PCM and devices are limited to the active local top frame',async t=>{
  const f=setup(t),win=await f.ready(undefined,{deviceId:'microphone-1'});
  const wc=win.webContents,session=f.session;
  assert.equal(win.options.show,false);
  const prefs=win.options.webPreferences;
  assert.equal(prefs.sandbox,true);assert.equal(prefs.nodeIntegration,false);assert.equal(prefs.contextIsolation,true);
  assert.equal(prefs.session,session);
  assert.ok(!f.partition().startsWith('persist:'));
  assert.deepEqual(win.open(),{action:'deny'});
  for(const name of ['will-attach-webview','will-frame-navigate','will-navigate','will-redirect']){
    let denied=false;
    wc.emit(name,{preventDefault(){denied=true;}});
    assert.ok(denied);
  }
  const details={requestingUrl:win.url,isMainFrame:true,mediaType:'audio',mediaTypes:['audio']};
  const capture=(permission,details,sender=wc)=>{
    let result;
    session.request(sender,permission,value=>{result=value;},details);
    return result;
  };
  assert.equal(capture('media',details),true);
  assert.equal(session.check(wc,'media','file:///',details),true);
  assert.equal(session.check(wc,'media','https://example.com',details),false);
  assert.equal(session.check(wc,'media','file:///',{...details,mediaType:'video'}),false);
  assert.equal(capture('media',details,{}),false);
  for(const permission of ['display-capture','openExternal','clipboard-read'])assert.equal(capture(permission,details),false);
  for(const patch of [{mediaTypes:[]},{mediaTypes:['audio','video']},{mediaTypes:['video']},
    {requestingUrl:win.url+'#other'},{isMainFrame:false}])assert.equal(capture('media',{...details,...patch}),false);
  for(const url of ['https://example.com/','file:///tmp/not-the-worklet.js',win.url+'?x=1',win.url])
    session.before({url},({cancel})=>assert.equal(cancel,url!==win.url));
  assert.deepEqual(win.sent,[['dragonbot:wake:start','microphone-1']]);
  win.packet('devices',[{id:'default',label:'System'},{id:'abc',label:' Test\u0000 ',path:'private'},{id:'abc',label:'Duplicate'}]);
  assert.deepEqual(f.devices,[[{id:'abc',label:'Test'}]]);
  win.packet('pcm',new Uint8Array(2048),undefined,{url:win.url});
  win.packet('pcm',new Uint8Array(2048),undefined,wc.mainFrame,{});
  win.packet('pcm',new Uint8Array(8192));
  win.packet('wake',0);
  assert.equal(f.children[0].data.length,1);
  win.sample();
  assert.equal(f.children[0].data.length,2);
  assert.equal(f.states.at(-1).phase,'listening');
  f.sync([a,b],{paused:true});
  assert.equal(capture('media',details),false);
  assert.equal(win.destroyed,true);
  assert.equal(wc.ipc.listenerCount(packets),0);
});

test('one shared detector wakes exactly the selected companion after both inputs are released',async t=>{
  const f=setup(t),win=await f.ready([b,a]);
  for(let n=0;n<15;n++)f.sync([a,b]);
  assert.equal(f.children.length,1);
  win.sample();
  f.children[0].emitLine('wake 1\nwake 0\n');
  assert.deepEqual(f.calls,[]);
  assert.deepEqual(win.sent.at(-1),['dragonbot:wake:stop']);
  win.packet('stopped');
  await flush();
  assert.deepEqual(f.calls,['whale']);
  f.sync();
  assert.equal(f.children.length,1);
  f.advance(5000);
  const next=await f.ready();
  next.sample();
  f.children[1].emitLine('wake 0\n');
  f.sync([a,b],{paused:true});
  next.packet('stopped');
  await flush();
  assert.deepEqual(f.calls,['whale']);
});

test('stale matches and device selections are discarded across restarts, new words and shutdown',async t=>{
  const f=setup(t);
  for(const changes of [{list:[{...a,run:'new'}]},{list:[person('astra','你好小龙娘')]},{extra:{deviceId:'other'}},{list:[]}]){
    const win=await f.ready([a]);
    win.sample();
    const old=f.children.at(-1);
    f.sync(changes.list??[a],changes.extra);
    assert.ok(win.destroyed&&old.signalCode);
    old.emitLine('wake 0\n');
    await flush();
  }
  const win=await f.ready();
  win.sample();
  f.children.at(-1).emitLine('wake 0\n');
  const closing=f.wake.close();
  win.packet('stopped');
  await closing;
  f.sync();
  assert.deepEqual(f.calls,[]);
  assert.equal(f.states.at(-1).phase,'off');
  assert.ok(f.windows.every(w=>w.destroyed));
  assert.ok(f.children.every(c=>c.signalCode));
});

test('missing permission never re-prompts during polling, malformed ASR and stale input use bounded retries',async t=>{
  const f=setup(t),win=await f.ready();
  win.packet('error','microphone');
  await flush();
  for(let i=0;i<10;i++){f.advance(5000);f.sync();}
  assert.equal(f.children.length,1);
  assert.deepEqual(f.states.at(-1),{phase:'error',issue:'microphone'});
  f.sync([]);
  for(const bad of ['wake 64\n','malformed\n','wake 0\n']){
    const w=await f.ready();
    f.children.at(-1).emitLine(bad);
    await flush();
    assert.ok(w.destroyed);
    f.advance(11000);
  }
  f.sync();
  assert.equal(f.children.length,4);
  f.sync([]);
  const stale=await f.ready();
  stale.packet('pcm',new Uint8Array(2048),1000);
  assert.deepEqual(f.states.at(-1),{phase:'error',issue:'timeout'});
  assert.deepEqual(f.calls,[]);
});

test('if host polling stops, the watchdog releases the microphone even with recently received PCM',async t=>{
  t.mock.timers.enable({apis:['setInterval']});
  const f=setup(t),win=await f.ready();
  for(let n=0;n<10;n++){win.sample();f.advance(1000);}
  t.mock.timers.tick(500);
  assert.equal(win.destroyed,true);
  assert.ok(f.children[0].signalCode);
  assert.deepEqual(f.states.at(-1),{phase:'error',issue:'timeout'});
});

function renderer({worklet=false,delay=false}={}){
  const ipc=new EventEmitter(),requests=[],sent=[],later=Promise.withResolvers();
  ipc.send=(...args)=>sent.push(structuredClone(args));
  const mic={readyState:'live',addEventListener(){},stop(){this.readyState='ended';}};
  const stream={getTracks:()=>[mic],getAudioTracks:()=>[mic]};
  const mediaDevices={
    async getUserMedia(options){requests.push(structuredClone(options));if(delay)await later.promise;return stream;},
    async enumerateDevices(){return [{kind:'audioinput',deviceId:'selected',label:'合成输入'},
      {kind:'videoinput',deviceId:'camera',label:'not shared'}];},
    addEventListener(){},removeEventListener(){}
  };
  const processor={port:{close(){}},connect(){},disconnect(){}};
  let context;
  class AudioContext{
    constructor({sampleRate}){
      context=this;this.sampleRate=sampleRate;this.currentTime=0;
      if(worklet)this.audioWorklet={addModule:async url=>{assert.ok(url.endsWith('/wake-pcm.js'));}};
    }
    createMediaStreamSource(){return {connect(){},disconnect(){}};}
    createScriptProcessor(samples,inChannels,outChannels){
      assert.deepEqual([samples,inChannels,outChannels],[1024,1,1]);
      return processor;
    }
    async resume(){}
    async close(){this.closed=true;}
  }
  const script=name=>readFileSync(new URL('../../desktop/electron/'+name,import.meta.url),'utf8');
  runInNewContext(script('wake-preload.js'),{
    require:name=>{assert.equal(name,'electron');return {ipcRenderer:ipc};},
    window:{addEventListener(){}},location:{href:'file:///test/wake-capture.html'},URL,navigator:{mediaDevices},AudioContext,
    AudioWorkletNode:class {constructor(){return processor;}}
  });
  function feed(){
    const samples=new Float32Array(1024);
    samples.set([-1,.5,1]);
    if(!worklet){
      processor.onaudioprocess({inputBuffer:{getChannelData:()=>samples},playbackTime:0});
      return;
    }
    let instance;
    runInNewContext(script('wake-pcm.js'),{
      currentTime:0,registerProcessor(name,ctor){assert.equal(name,'wake-pcm');instance=new ctor();},
      AudioWorkletProcessor:class {constructor(){this.port={postMessage:data=>processor.port.onmessage({data})};}}
    });
    for(let i=0;i<8;i++)instance.process([[samples.subarray(i*128,i*128+128)]]);
  }
  return {mic,requests,sent,later,context:()=>context,feed,
    start:(id='')=>ipc.emit('dragonbot:wake:start',{},id),stop:()=>ipc.emit('dragonbot:wake:stop')};
}

test('sandbox captures synthetic mono PCM on the specified microphone only and drops late tracks',async()=>{
  for(const worklet of [true,false]){
    const f=renderer({worklet});
    assert.equal(f.requests.length,0);
    f.start('selected');
    f.start('ignored');
    await flush();
    assert.deepEqual(f.requests,[{audio:{channelCount:1,echoCancellation:true,noiseSuppression:true,deviceId:{exact:'selected'}},video:false}]);
    assert.equal(f.context().sampleRate,16000);
    assert.deepEqual(f.sent,[[packets,'devices',[{id:'selected',label:'合成输入'}]]]);
    f.feed();
    const [channel,type,bytes]=f.sent.at(-1);
    assert.equal(channel,packets);assert.equal(type,'pcm');
    assert.equal(bytes.length,2048);
    assert.deepEqual([...bytes.slice(0,6)],[0,128,0,64,255,127]);
    f.stop();
    assert.equal(f.mic.readyState,'ended');
    assert.equal(f.context().closed,true);
    assert.deepEqual(f.sent.at(-1),[packets,'stopped']);
  }
  const f=renderer({delay:true});
  f.start();f.stop();
  f.later.resolve();
  await flush();
  assert.equal(f.requests[0].audio.deviceId,undefined);
  assert.equal(f.mic.readyState,'ended');
  assert.equal(f.context(),undefined);
  assert.deepEqual(f.sent,[[packets,'stopped']]);
});
