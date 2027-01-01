import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {join,resolve} from 'node:path';
import {projectRoot} from '../../src/paths.mjs';
import {attention,layout,movement,ratio,resetStage,resized,workArea} from '../../desktop/electron/geometry.mjs';
import {cliArgs,connectDesktop,desktopArgs,loginControl} from '../../desktop/electron/launcher.mjs';
import {callState} from '../../desktop/electron/surface.mjs';
import {fromWindow,isolatedWindow,windowUrl} from '../../desktop/electron/windows.mjs';

// Pure geometry and in-memory substitutes for the host, Electron and child
// process. No profile, desktop UI, login item, device or network is accessed.
const primary={x:0,y:20,width:1536,height:828};
const left={x:-800,y:-100,width:800,height:560};
const screen={
  getPrimaryDisplay:()=>({workArea:primary}),
  getDisplayNearestPoint:({x})=>({workArea:x<0?left:primary})
};
function fits(bounds,area){
  const {x,y,width,height}=bounds;
  assert.ok([x,y,width,height].every(Number.isInteger));
  assert.ok(width>0&&height>0);
  assert.ok(x>=area.x&&x+width<=area.x+area.width);
  assert.ok(y>=area.y&&y+height<=area.y+area.height);
}

test('saved pet coordinates choose the right display, including above and left of the primary monitor',()=>{
  assert.deepEqual(resetStage,{size:336,opacity:100,x:null,y:null});
  assert.equal(workArea(screen,resetStage),primary);
  assert.equal(workArea(screen,{x:-12,y:null}),primary);
  assert.equal(workArea(screen,{x:-12,y:Infinity}),primary);
  assert.equal(workArea(screen,{x:-12,y:-36}),left);
  assert.equal(workArea(screen,{x:-.2,y:10}),primary);
  const first=layout(resetStage,primary),second=layout(resetStage,primary,{index:1});
  assert.ok(second.bounds.x+second.bounds.width<first.bounds.x);
  assert.equal(second.bounds.y,first.bounds.y);
  for(const portrait of [true,false]){
    for(const area of [primary,left,{x:-274,y:0,width:274,height:209}]){
      for(const mode of ['','checking','ready','connecting','active','ended']){
        const place=layout({size:920,portrait,x:-5000,y:8000},area,{mode,dock:1000});
        fits(place.bounds,area);
        assert.equal(place.origin.x,place.bounds.x+place.dx);
        assert.equal(place.origin.y,place.bounds.y);
      }
    }
  }
});

test('the dock grows below the avatar while zoom anchors its feet and clamps the size',()=>{
  for(const portrait of [true,false]){
    const options={...resetStage,x:425,y:75,portrait};
    const idle=layout(options,primary);
    for(const dock of [8,44,123.6,1000]){
      const place=layout(options,primary,{mode:'active',dock});
      assert.deepEqual(place.origin,idle.origin);
      assert.equal(place.height,idle.height);
      assert.equal(place.width,idle.width);
      assert.equal(place.bounds.height-place.height,Math.min(328,Math.max(44,Math.ceil(dock))));
      for(const steps of [-100,-1,1,100]){
        const next=resized(options,place,steps);
        assert.equal(next.y+next.size,place.origin.y+place.height);
        assert.ok(Math.abs(next.x+next.size*ratio(options)/2-place.origin.x-place.width/2)<=.5);
        assert.ok(next.size>=140&&next.size<=920);
        if(steps===-100)assert.equal(next.size,140);
        if(steps===100)assert.equal(next.size,920);
      }
    }
    assert.ok(layout(options,primary,{mode:'ready'}).bounds.height>=546);
  }
});

test('pointer attention is bounded, tiny drags remain taps, and crossing to a smaller display stays in view',()=>{
  const bounds={x:100,y:120,width:200,height:300},cursor={x:180,y:160},start={bounds,cursor};
  assert.deepEqual(attention(bounds,{x:200,y:225}),{x:0,y:0});
  assert.deepEqual(attention(bounds,{x:500,y:-240}),{x:1,y:-1});
  assert.equal(attention(bounds,{x:1200,y:225}),null);
  assert.equal(movement(screen,start,{x:182,y:158}).moved,false);
  assert.equal(movement(screen,start,{x:182,y:157}).moved,true);
  const moved=movement(screen,start,{x:-760,y:420});
  fits(moved.bounds,left);
  assert.deepEqual(moved.bounds,{...bounds,x:-800,y:160});
  const large={cursor,bounds:{x:50,y:100,width:870,height:710}};
  const smaller=movement(screen,large,{x:-140,y:30});
  fits(smaller.bounds,left);
  assert.deepEqual(smaller.bounds,left);
  assert.deepEqual(movement(screen,large,cursor).bounds,large.bounds);
});

test('call IPC normalizes inactive states and rejects ambiguous media or malformed status',()=>{
  const active={mode:'active',camera:true,sharing:false,muted:true,captions:true};
  assert.deepEqual(callState({...active,type:'pet-state',message:'private'}),active);
  assert.deepEqual(callState({...active,camera:false,sharing:true}),{...active,camera:false,sharing:true});
  for(const mode of ['checking','ready','connecting','error','ended']){
    assert.deepEqual(callState({...active,mode}),{mode,camera:false,sharing:false,muted:false,captions:false});
  }
  for(const input of [null,{},false,{...active,mode:'dialing'},{...active,sharing:true}])
    assert.equal(callState(input),undefined);
  for(const key of ['camera','sharing','muted','captions']){
    for(const value of [null,0,'true',undefined])assert.equal(callState({...active,[key]:value}),undefined);
  }
});

const root=resolve('合成档案 3.0'),app=resolve('旧版程序'),node=process.execPath;
const options={root,app,online:true,'no-bili':true,'dragon-node':node};
test('launcher accepts only known options and requires explicit absolute roots for unattended starts',()=>{
  assert.equal(desktopArgs([]).root,undefined);
  assert.equal(desktopArgs(['--help']).help,true);
  const args=['--root',root,'--app',app,'--no-bili','--online'];
  const parsed=desktopArgs([...args,'--background','--dragon-node='+node],true);
  assert.equal(parsed.background,true);
  assert.deepEqual(cliArgs(parsed),args);
  assert.equal(parsed['dragon-node'],node);
  assert.deepEqual(cliArgs({root,attach:true}),['--root',root]);
  for(const invalid of [
    ['--root','relative'],['--root',root+'\n'],['--root',root,'--app','relative'],
    ['--app',app],['--online'],['--background'],['--attach'],['--root',root,'--online','--attach'],
    ['--root',root,'--disable-web-security'],['--dragon-node='+node],['stray']
  ])assert.throws(()=>desktopArgs(invalid));
  for(const bad of [[],['--dragon-node=relative'],['--dragon-node='+resolve('electron.exe')]])
    assert.throws(()=>desktopArgs(bad,true));
});

const fail=code=>Object.assign(Error(code),{code});
const status={kind:'separate',version:1};
function launcher(responses,update=()=>{}){
  const trace={reads:0,starts:0,ticks:0};
  const child=Object.assign(new EventEmitter(),{
    stderr:new EventEmitter(),unref(){trace.unref=true;}
  });
  const client={async send(request){
    assert.deepEqual(request,{action:'status'});
    const result=responses[trace.reads++]??'offline';
    if(typeof result==='string')throw fail(result);
    return result;
  }};
  const runtime={
    attempts:3,root:app,
    spawnNode(exe,argv,opts){
      trace.starts++;
      assert.equal(exe,node);
      assert.deepEqual(argv,[join(app,'scripts/dragonbot.mjs'),'start',...cliArgs(options)]);
      assert.equal(opts.cwd,app);
      assert.equal(opts.windowsHide,true);
      assert.equal(opts.detached,true);
      assert.deepEqual(opts.stdio,['ignore','ignore','pipe']);
      assert.equal(Object.keys(opts.env).some(k=>/^(ELECTRON_|NODE_OPTIONS|NODE_INSPECT_|NODE_DEBUG)/i.test(k)),false);
      return child;
    },
    async delay(ms){assert.ok(ms>0);update(child,++trace.ticks);}
  };
  return {trace,connect:(extra={})=>connectDesktop(client,{...options,...extra},runtime)};
}
test('a live backend is reused; attach and access errors never start a second process',async()=>{
  const reuse=launcher([status]);
  assert.deepEqual(await reuse.connect(),{started:false,status});
  assert.equal(reuse.trace.starts,0);
  for(const code of ['offline','locked','unauthorized','protocol']){
    const f=launcher([code]);
    await assert.rejects(f.connect(code==='offline'?{attach:true,online:false}:{}),{code});
    assert.equal(f.trace.starts,0);
  }
});
test('desktop starts the Node owner only once and handles delayed readiness, races and timeout',async()=>{
  const delayed=launcher(['offline','offline',status]);
  assert.deepEqual(await delayed.connect(),{started:true,status});
  assert.deepEqual(delayed.trace,{reads:3,starts:1,ticks:2,unref:true});
  const race=launcher(['offline',status],child=>child.emit('exit',1));
  assert.deepEqual(await race.connect(),{started:false,status});
  const timeout=launcher([]);
  await assert.rejects(timeout.connect(),{code:'timeout'});
  assert.equal(timeout.trace.starts,1);
  assert.equal(timeout.trace.ticks,3);
  const locked=launcher(['offline','locked']);
  await assert.rejects(locked.connect(),{code:'locked'});
  assert.equal(locked.trace.starts,1);
});
test('launcher errors expose a stable code without printing child stderr or retrying takeover',async()=>{
  const f=launcher([],child=>{
    child.stderr.emit('data',Buffer.from('mock-private-detail [migra'));
    child.stderr.emit('data',Buffer.from('tion-required]\n'));
    child.emit('exit',1);
  });
  await assert.rejects(f.connect(),{code:'migration-required',message:'migration-required'});
  assert.equal(f.trace.starts,1);
  const missing=launcher([],child=>child.emit('error',Error('mock-detail')));
  await assert.rejects(missing.connect(),{code:'offline',message:'offline'});
});

test('login registration is explicit, separate from old entries and always verified on Windows',()=>{
  const writes=[],reads=[];
  let enabled=false,exception=false;
  const mock={
    getLoginItemSettings(item){
      reads.push(item);
      if(exception)throw Error('not available');
      return {openAtLogin:enabled};
    },
    setLoginItemSettings(item){writes.push(item);enabled=item.openAtLogin;}
  };
  const config={app:mock,options,kind:'separate',platform:'win32',exe:resolve('electron.exe')};
  for(const extra of [{platform:'linux'},{platform:'darwin'},{kind:'portable'},{kind:'installed'},{options:{...options,attach:true}}]){
    const login=loginControl({...config,...extra});
    assert.deepEqual(login.read(),{supported:false,enabled:false});
    assert.throws(()=>login.write(true),{code:'unsupported'});
  }
  assert.equal(reads.length+writes.length,0);
  const login=loginControl(config);
  assert.deepEqual(login.read(),{supported:true,enabled:false});
  assert.throws(()=>login.write(1),{code:'unsupported'});
  assert.equal(writes.length,0);
  login.write(true);
  assert.equal(login.read().enabled,true);
  const entry=writes[0];
  assert.match(entry.name,/^DragonBot Preview\b/);
  assert.ok(!entry.name.includes(root));
  assert.equal(entry.path,config.exe);
  assert.deepEqual(entry.args,[join(projectRoot,'desktop','electron'),'--dragon-node='+node,...cliArgs(options),'--background']);
  assert.deepEqual(entry,{...reads.at(-1),openAtLogin:true});
  login.write(false);
  assert.equal(login.read().enabled,false);
  exception=true;
  assert.deepEqual(login.read(),{supported:false,enabled:false});
  assert.throws(()=>login.write(false),{code:'startup'});
});

const base='http://127.0.0.1:5200/';
const token='a1'.repeat(24),media=base+'#'+token;
const panel='http://127.0.0.1:40999/#'+'Q-_'.repeat(14)+'x';
test('each window accepts only its own loopback ticket format and call origin',()=>{
  assert.equal(windowUrl('panel',panel),panel);
  assert.equal(windowUrl('pet',media),media);
  assert.equal(windowUrl('call',media),media);
  const other=media.replace(':5200/',':48400/');
  assert.equal(windowUrl('studio',other),other);
  assert.equal(windowUrl('idle',other),other);
  assert.match(windowUrl('idle'),/^file:.*\/desktop\/electron\/placeholder\.html$/);
  for(const role of ['call','pet'])assert.throws(()=>windowUrl(role,other));
  assert.throws(()=>windowUrl('studio',panel));
  assert.throws(()=>windowUrl('panel',media));
  assert.throws(()=>windowUrl('unknown',media));
  for(const [role,link] of [['panel',panel],['studio',other],['pet',media],['call',media]]){
    for(const invalid of [undefined,link.slice(0,-1),link+'0',link.replace('http:','https:'),
      link.replace('127.0.0.1','localhost'),link.replace('127.0.0.1','x@127.0.0.1'),
      link.replace(/:\d+\//,':0/'),link.replace(/:\d+\//,':99999/'),link.replace('/#','/path/#'),
      link.replace('/#','/?mode=advanced#'),link.replace('/#','/#%20')])
      assert.throws(()=>windowUrl(role,invalid));
  }
});
test('only the exact live main frame can send IPC before and after removing its fragment',()=>{
  let current=media,dead=false,gone=false;
  const frame={url:media};
  const wc={mainFrame:frame,isDestroyed:()=>gone,getURL:()=>current};
  const win={webContents:wc,isDestroyed:()=>dead};
  const event={sender:wc,senderFrame:frame};
  const valid=(e=event)=>fromWindow(win,media,e);
  assert.equal(valid(),true);
  frame.url=base;
  assert.equal(valid(),true);
  current=base;
  assert.equal(valid(),true);
  for(const other of [null,{}, {...event,sender:{}},{...event,senderFrame:{url:base}}])
    assert.equal(valid(other),false);
  for(const stale of [base+'#'+'b'.repeat(48),base+'?next=1',base+'else',panel,'about:blank']){
    frame.url=stale;
    assert.equal(valid(),false);
    frame.url=base;current=stale;
    assert.equal(valid(),false);
    current=base;
  }
  frame.detached=true;
  assert.equal(valid(),false);
  frame.detached=false;
  wc.mainFrame={url:base};
  assert.equal(valid(),false);
  assert.equal(valid({...event,senderFrame:wc.mainFrame}),true);
  wc.mainFrame=frame;
  gone=true;
  assert.equal(valid(),false);
  gone=false;dead=true;
  assert.equal(valid(),false);
});

function mockPanel(hidden=false){
  const opened=[];
  const session=Object.assign(new EventEmitter(),{
    setPermissionCheckHandler(){},setPermissionRequestHandler(){},setDisplayMediaRequestHandler(){},
    async clearStorageData(){},async closeAllConnections(){}
  });
  class MockWindow extends EventEmitter{
    constructor(options){
      super();
      assert.equal(options.webPreferences.sandbox,true);
      assert.equal(options.webPreferences.contextIsolation,true);
      assert.equal(options.webPreferences.nodeIntegration,false);
      this.webContents=Object.assign(new EventEmitter(),{
        mainFrame:{},getURL:()=>this.url,isDestroyed:()=>!!this.closed,
        setWindowOpenHandler:handler=>{this.open=handler;}
      });
    }
    async loadURL(url){this.url=url;this.webContents.mainFrame.url=url;}
    show(){this.shown=true;}
    isDestroyed(){return !!this.closed;}
    destroy(){this.closed=true;this.emit('closed');}
  }
  const electron={BrowserWindow:MockWindow,session:{fromPartition:()=>session}};
  const frame=isolatedWindow(electron,{role:'panel',url:panel,hidden,popup:link=>opened.push(link)});
  return {session,frame,win:frame.win,opened};
}

test('a stale popup request after navigation or closure cannot open a desktop call',async()=>{
  const {frame,win,opened}=mockPanel();
  const send=url=>assert.deepEqual(win.open({url}),{action:'deny'});
  send(media);
  await frame.load();
  send(media);
  send(panel);
  send('https://example.invalid/');
  win.webContents.mainFrame.detached=true;
  send(media);
  win.webContents.mainFrame={url:panel};
  win.url='about:blank';
  send(media);
  win.url=panel;
  win.destroy();
  send(media);
  assert.deepEqual(opened,[media]);
});

test('only a current visible management window can download its own JSON export and it always prompts',async()=>{
  const source='blob:'+new URL(panel).origin+'/local-export';
  for(const hidden of [true,false]){
    const {frame,session,win}=mockPanel(hidden);
    await frame.load();
    const wc=win.webContents;
    function download(name='本机记忆.json',url=source,sender=wc){
      let dialog,cancelled=false;
      session.emit('will-download',{preventDefault(){cancelled=true;}},{
        getURL:()=>url,getFilename:()=>name,setSaveDialogOptions:options=>{dialog=options;}
      },sender);
      assert.notEqual(!!dialog,cancelled);
      return dialog;
    }
    if(hidden){
      assert.equal(win.shown,undefined);
      assert.equal(download(),undefined);
      win.destroy();
      continue;
    }
    assert.equal(download().defaultPath,'本机记忆.json');
    for(const name of ['foo.csv','out.wav','bad.json.exe','name/\u0000.json','../out.json','foo\\out.json','file\u202e.json'])
      assert.equal(download(name),undefined);
    assert.equal(download('foo.json',source,{}),undefined);
    for(const url of ['blob:'+base+'other','data:text/plain,123',panel])
      assert.equal(download('foo.json',url),undefined);
    wc.mainFrame.detached=true;
    assert.equal(download(),undefined);
    wc.mainFrame={url:panel};
    win.url='about:blank';
    assert.equal(download(),undefined);
    win.url=panel;
    win.destroy();
    assert.equal(download(),undefined);
  }
});
