// Real Electron, isolated local daemon and two companion calls. The host and
// browser never see user profiles, devices, private models or web credentials.
import assert from 'node:assert/strict';
import {measurePlayback,repetitions} from './call-timing-fixture.mjs';
import {spawn} from 'node:child_process';
import {randomUUID,randomBytes} from 'node:crypto';
import {EventEmitter,once} from 'node:events';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {basename,dirname,join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {callFixture,first,second,question,answer,installSyntheticDevice,until,stageReferences} from './call-fixture.mjs';

const require=createRequire(new URL('../apps/desktop/package.json',import.meta.url));
const prefix='dragonbot-desktop-check-';
const parent=realpathSync.native(tmpdir());
const js=async(win,script)=>{
  try{return await win.webContents.executeJavaScript(script,true);}
  catch(e){throw Error(script.slice(0,64)+' → '+e.message);}
};
const write=(path,value)=>writeFileSync(path,value,{mode:0o600,flag:'wx'});
async function launch(){
  const exe=require('electron');
  const dir=mkdtempSync(join(parent,prefix)),nonce=randomUUID();
  const env=Object.fromEntries(Object.entries(process.env).filter(([name])=>
    /^(?:path|systemroot|systemdrive|windir|temp|tmp|tmpdir|comspec|pathext|appdata|userprofile|programfiles(?:\(x86\))?|lang|home|display|xauthority|xdg_runtime_dir|dbus_session_bus_address|ld_library_path)$/i.test(name)));
  let child;
  try{
    write(join(dir,'nonce'),nonce);
    write(join(dir,'master'),randomBytes(32));
    mkdirSync(join(dir,'app','local'),{recursive:true});
    mkdirSync(join(dir,'calls'));
    if(process.env.DRAGONBOT_CHECK_AVATARS){
      stageReferences(join(dir,'app','local'));
      const {loadAvatar,localVersion,whaleVersion}=await import('../apps/call/avatar.mjs');
      for(const [id,version] of [['silver',localVersion],['whale',whaleVersion]]){
        const model=loadAvatar(resolve(process.env.DRAGONBOT_CHECK_AVATARS),id);
        assert.equal(model?.id,id);
        const folder=join(dir,'app','local','avatar',version);
        mkdirSync(folder,{recursive:true});
        write(join(folder,'runtime.js'),model.code);write(join(folder,'model.bin'),model.model);
      }
    }
    const noWebgl=process.env.DRAGONBOT_CHECK_NO_WEBGL==='1';
    if(noWebgl)assert(process.env.DRAGONBOT_CHECK_AVATARS,'set DRAGONBOT_CHECK_AVATARS to exercise a rendering failure');
    Object.assign(env,{DRAGONBOT_CHECK_NO_WEBGL:noWebgl?'1':'0',DRAGONBOT_DESKTOP_TEST:nonce,DRAGONBOT_TEST_TIMING:process.argv.includes('--timing')?'yes':'no',DRAGONBOT_TEST_NODE:process.execPath,DRAGONBOT_DESKTOP_SOAK:process.env.DRAGONBOT_DESKTOP_SOAK==='yes'?'yes':'no',LOCALAPPDATA:join(dir,'unused'),
      DRAGONBOT_MASTER_KEY_FILE:join(dir,'master'),DRAGONBOT_TEST_ART:process.env.DRAGONBOT_CHECK_AVATARS?'yes':'no'});
    child=spawn(exe,['--user-data-dir='+dir,'--use-fake-device-for-media-stream','--mute-audio',
      '--disable-background-networking','--disable-sync','--disable-default-apps','--no-first-run',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',fileURLToPath(import.meta.url)],
      {cwd:dir,env,windowsHide:true,stdio:['ignore','ignore','inherit']});
    const [code]=await once(child,'exit');
    if(code!==0)throw Error('Desktop test exited with code '+code);
    const result=JSON.parse(readFileSync(join(dir,'result.json'),'utf8'));
    assert(result.ok);
    console.log(JSON.stringify(result,null,2));
    const out=process.env.DRAGONBOT_SCREENSHOTS;
    if(out){
      mkdirSync(out,{recursive:true});
      for(const name of result.screenshots)writeFileSync(join(out,name+'.png'),readFileSync(join(dir,name+'.png')));
    }
  }finally{
    const {sendControl}=await import('../apps/server/control.mjs');
    await sendControl({root:join(dir,'vault'),env},{action:'stop'}).catch(()=>{});
    assert.equal(realpathSync.native(dir),dir);assert.equal(dirname(dir),parent);assert(basename(dir).startsWith(prefix));
    rmSync(dir,{recursive:true,force:true,maxRetries:12,retryDelay:150});
  }
}

async function run(electron){
  const {app,BrowserWindow}=electron,dir=process.cwd(),screenshots=[],resources={};
  assert(basename(dir).startsWith(prefix)&&dirname(dir)===parent);
  assert.equal(readFileSync(join(dir,'nonce'),'utf8'),process.env.DRAGONBOT_DESKTOP_TEST);
  assert.equal(resolve(app.commandLine.getSwitchValue('user-data-dir')),dir);
  assert(app.commandLine.hasSwitch('use-fake-device-for-media-stream'));
  assert(!app.commandLine.hasSwitch('no-sandbox'));
  app.enableSandbox();app.setPath('userData',dir);app.setPath('sessionData',dir);
  app.on('window-all-closed',()=>{});
  await app.whenReady();
  const errors=[];
  app.on('web-contents-created',(_,wc)=>{
    wc.on('preload-error',(_,path,error)=>errors.push([basename(path),error.message]));
    wc.on('render-process-gone',(_,d)=>errors.push(['renderer',d.reason]));
    wc.on('console-message',m=>{
      if(m.level==='error'&&!m.message.includes('favicon'))errors.push(['console',m.message.slice(0,150)]);
    });
  });
  const {openDesktop}=await import('../apps/desktop/application.mjs');
  const {connectDesktop}=await import('../apps/desktop/launcher.mjs');
  const {createControlClient}=await import('../apps/server/control.mjs');
  const {createDesktopControl}=await import('../apps/server/desktop.mjs');
  const {createProtection}=await import('../platform/runtime/protection.mjs');
  const {loadAvatar}=await import('../apps/call/avatar.mjs');
  const art=process.env.DRAGONBOT_TEST_ART==='yes',noWebgl=process.env.DRAGONBOT_CHECK_NO_WEBGL==='1';
  if(noWebgl){
    // Test-only Electron dependency. Simulate a machine without graphics
    // support without changing the real launcher's GPU or sandbox policy.
    electron=Object.create(electron,{BrowserWindow:{value:function(options){
      return new BrowserWindow({...options,webPreferences:{...options.webPreferences,webgl:false}});
    }}});
  }
  const options={root:join(dir,'vault'),app:join(dir,'app'),'dragon-node':process.env.DRAGONBOT_TEST_NODE};
  const local=join(options.app,'local');
  let loginEnabled=true;
  const login={read:()=>({supported:true,enabled:loginEnabled,mode:'backend',online:true}),write:()=>assert.fail('login item')};
  let trayMenu;
  const trayFactory=()=>Object.assign(new EventEmitter(),{setToolTip(){},setContextMenu(menu){trayMenu=menu;},destroy(){}});
  async function snapshot(win,name){
    // A hidden WebContents may have no Viz surface yet, particularly when
    // macOS has just resized a transparent window. Require an actual frame.
    async function frame(){
      for(let attempt=0;attempt<12;attempt++){
        win.webContents.invalidate();
        await delay(100);
        try{
          const image=await win.webContents.capturePage(undefined,{stayHidden:true});
          if(!image.isEmpty())return image;
        }catch(error){
          if(error.message!=='UnknownVizError')throw error;
        }
      }
      throw Error('Could not capture a frame for '+name);
    }
    await frame();
    await delay(name==='desktop'?1150:235);
    const image=await frame();
    write(join(dir,name+'.png'),image.resize({width:win.getContentBounds().width,quality:'best'}).toPNG());screenshots.push(name);
  }
  function measure(label){
    const list=app.getAppMetrics();
    resources[label]={...(list.every(p=>Number.isFinite(p.memory.privateBytes))?
      {byProcess:list.map(p=>[p.type,Math.round(p.memory.privateBytes/1024)])}:{}),processes:list.length,renderers:list.filter(p=>p.type==='Tab').length,
      workingSetMiB:Math.round(list.reduce((n,p)=>n+p.memory.workingSetSize,0)/1024),
      ...(list.every(p=>Number.isFinite(p.memory.privateBytes))?{privateMiB:Math.round(list.reduce((n,p)=>n+p.memory.privateBytes,0)/1024)}:{})};
  }
  const windows=()=>BrowserWindow.getAllWindows().filter(w=>!w.isDestroyed());
  const click=(win,query)=>js(win,"document.querySelector("+JSON.stringify(query)+").click()");
  const showTab=async w=>{
    await until(()=>js(w,"[...document.querySelectorAll('nav button')].some(el=>el.textContent==='桌宠')"),'desktop nav');
    await js(w,"[...document.querySelectorAll('nav button')].find(el=>el.textContent==='桌宠').click()");
    await until(()=>js(w,'!!document.querySelector("[aria-label=显示桌宠]")'),'panel read');
  };
  const petRows=async client=>(await client.send({action:'desktop-state'})).companions;
  const offline=createControlClient({root:options.root});
  let shell;
  try{
    const started=await connectDesktop(offline,options);
    assert(started.started&&started.status.offline&&started.status.companions.length===2);
    assert.equal((await connectDesktop(offline,options)).started,false);
    const actions=[];
    const tools={
      info:{windows:true,version:'3.0.0-dev',channel:'dev',checkable:true},
      check:async()=>{actions.push('check');return {available:true,target:'1234abcd'};},
      shortcut:async()=>{actions.push('shortcut');return 'DragonBot';},
      locate:()=>{actions.push('locate');}
    };
    shell=await openDesktop({electron,client:offline,options,hidden:true,login,trayFactory,tools});
    const w=shell.panel;
    await showTab(w);
    assert.deepEqual(await js(w,"[typeof require,typeof process,typeof dragonPetBridge,location.hash]"),['undefined','undefined','undefined','']);
    assert(!w.webContents.session.isPersistent());
    assert.equal(await js(w,"document.querySelector('[aria-label=登录时启动]')"),null);
    await js(w,"[...document.querySelectorAll('nav button')].find(el=>el.textContent==='偏好设置').click()");
    const hasLogin=on=>js(w,`!!document.querySelector('[aria-label=登录时启动][aria-checked="${on}"]:enabled')`);
    await until(()=>hasLogin(true),'current startup entry');
    await until(()=>js(w,"!!document.querySelector('.proxy-card [aria-label=代理方式]')"),'proxy and startup controls');
    assert(await js(w,"!!document.querySelector('[aria-label=联网搜索]')&&!document.querySelector('[aria-label=显示桌宠]')"));
    // Hidden windows may pause transitions on the previously selected tab.
    await js(w,"document.querySelectorAll('nav button').forEach(el=>el.getAnimations().forEach(anim=>anim.finish()))");
    await snapshot(w,'preferences');
    const prefButton=async name=>js(w,`[...document.querySelectorAll('.pref-card button')].find(e=>e.textContent===${JSON.stringify(name)}).click()`);
    await until(()=>js(w,"document.body.innerText.includes('检查更新')"),'desktop maintenance');
    assert.deepEqual(actions,[]);
    assert.equal(await js(w,"typeof window.dragonDesktop.installUpdate"),'undefined');
    await prefButton('检查更新');
    await until(()=>js(w,"document.body.innerText.includes('发现更新 1234abcd')"),'update found');
    await prefButton('定位脚本');
    await until(()=>actions.includes('locate'),'reveal fixed script');
    await js(w,"document.querySelector('.pref-exit').scrollIntoView({block:'end',behavior:'instant'})");
    await snapshot(w,'maintenance');
    await prefButton('重建快捷方式');
    await until(()=>actions.includes('shortcut'),'rebuild link');
    assert.deepEqual(actions,['check','locate','shortcut']);
    // Hidden fixture windows never accept the native confirmation dialog.
    const cancelled=await js(w,"window.dragonDesktop.startup(false)");
    assert.deepEqual(cancelled,{ok:false,code:'cancelled'});
    await click(w,'[aria-label=登录时启动]');
    await until(()=>hasLogin(true),'cancelled switch stays enabled');
    loginEnabled=false;
    await js(w,"void dispatchEvent(new Event('focus'))");
    await until(()=>hasLogin(false),'external startup setting refreshed');
    // Only the native dialog can create this preference. A local authenticated
    // panel can observe and revoke it but cannot write an approval.
    const {callMediaConsent}=await import('../apps/desktop/call-consent.mjs');
    const permission=callMediaConsent(dir,{warn:()=>assert.fail('cannot save test permission')});
    const permissions=()=>trayMenu.items.find(x=>x.label==='通话权限').submenu.items;
    const permissionRows=()=>js(w,`[...document.querySelectorAll('.pref-row')]
      .filter(row=>['麦克风','摄像头'].includes(row.querySelector('h2')?.textContent))
      .map(row=>[row.querySelector('h2').textContent,row.querySelector('p').textContent,row.querySelector('button,.tag')?.textContent])`);
    assert.deepEqual(permissions().map(x=>x.enabled),[false,false]);
    assert.equal(permission.remembered('microphone'),false);
    assert.equal(permission.remembered('camera'),false);
    assert.equal(await js(w,'typeof window.dragonDesktop.rememberCallMicrophone'),'undefined');
    assert.equal(await js(w,'typeof window.dragonDesktop.rememberCallCamera'),'undefined');
    permission.remember('microphone');
    permission.remember('camera');
    await js(w,"void dispatchEvent(new Event('focus'))");
    await until(()=>js(w,"!!document.querySelector('[aria-label=取消麦克风授权]')&&!!document.querySelector('[aria-label=取消摄像头授权]')"),'saved call settings');
    assert.deepEqual(await permissionRows(),[['麦克风','麦克风已授权','取消授权'],['摄像头','摄像头已授权','取消授权']]);
    await snapshot(w,'call-permissions');
    await click(w,'[aria-label=取消麦克风授权]');
    await until(()=>!permission.remembered('microphone'),'microphone permission revoked');
    assert.deepEqual(await js(w,'window.dragonDesktop.callMicrophone()'),{ok:true,value:false});
    assert.deepEqual(await js(w,'window.dragonDesktop.callCamera()'),{ok:true,value:true});
    await until(()=>!permissions()[0].enabled&&permissions()[1].enabled,'tray shows independent camera setting');
    assert.equal(permissions()[1].label,'摄像头 · 取消授权');
    assert.deepEqual(await permissionRows(),[['麦克风','麦克风未授权','使用时询问'],['摄像头','摄像头已授权','取消授权']]);
    permissions()[1].click();
    await until(()=>!permission.remembered('camera')&&!permissions()[1].enabled,'tray camera permission revoked');
    await js(w,"void dispatchEvent(new Event('focus'))");
    await until(()=>js(w,"!document.querySelector('[aria-label=取消摄像头授权]')"),'tray reset reflected in the panel');
    assert.deepEqual(await permissionRows(),[['麦克风','麦克风未授权','使用时询问'],['摄像头','摄像头未授权','使用时询问']]);
    permission.remember('camera');
    await js(w,"void dispatchEvent(new Event('focus'))");
    await until(()=>js(w,"!!document.querySelector('[aria-label=取消摄像头授权]')"),'re-approved camera');
    await click(w,'[aria-label=取消摄像头授权]');
    await until(()=>!permission.remembered('camera'),'camera permission revoked');
    assert.deepEqual(await js(w,'window.dragonDesktop.callCamera()'),{ok:true,value:false});
    await showTab(w);
    assert.equal(await js(w,"(awaitable=>awaitable)(window.dragonDesktop.save('astra','0'.repeat(64),{path:'bad'}).then(x=>x.ok))"),false);
    await js(w,"void window.open('https://example.invalid/')");
    assert.equal(windows().length,1);measure('panel');
    await click(w,'[aria-label=显示桌宠]');
    await until(async()=>(await petRows(offline))[0].options.show&&windows().length===2,'first pet');
    await until(()=>js(w,'!document.querySelector("[aria-label=显示桌宠]").disabled'),'save ready');
    await click(w,'[aria-label=半身形象]');
    await until(async()=>(await petRows(offline))[0].options.portrait,'portrait');
    await until(()=>js(w,"!document.querySelector('[aria-label=字幕行数]').disabled"),'editor ready');
    await js(w,"const select=document.querySelector('[aria-label=字幕行数]');select.value='5';select.dispatchEvent(new Event('change',{bubbles:true}))");
    await until(async()=>(await petRows(offline))[0].options.captionLines===5,'captions');
    await until(()=>js(w,"document.querySelector('[aria-label=字幕行数]').value==='5'"),'subtitle update');
    assert(await js(w,"document.querySelector('.wordmark small').offsetHeight<30"));
    assert(await js(w,"[...document.querySelectorAll('.link-row:has(select) .row-info')].every(x=>x.offsetWidth>135)"));
    await until(()=>js(w,"!document.querySelector('[aria-label=显示桌宠]').disabled"),'stable controls');
    const layout=await js(w,`(()=>{
      const cards=['桌面形象','语音唤醒','悬浮字幕'].map(title=>
        [...document.querySelectorAll('.card')].find(el=>el.querySelector('h2')?.textContent===title));
      const captions=['字幕行数','字幕字号','字幕背景'].map(label=>cards[2]?.querySelector('select[aria-label="'+label+'"]'));
      const stacked=nodes=>nodes.map(el=>el?.getBoundingClientRect()).every((box,i,boxes)=>
        box?.width>0&&box.height>0&&(!i||box.top>=boxes[i-1].bottom));
      return {cards:stacked(cards),captions:stacked(captions)};
    })()`);
    assert(layout.cards,'Desktop appearance, wake and captions must stack vertically in that order.');
    assert(layout.captions,'Caption lines, font size and background must occupy separate rows.');
    await snapshot(w,'desktop');
    if(art&&!noWebgl){
      await js(w,"[...document.querySelectorAll('nav button')].find(el=>el.textContent==='通话中心').click()");
      await until(()=>w.webContents.mainFrame.frames.some(f=>f.url.includes('/portrait')),'local portrait frame');
      const model=w.webContents.mainFrame.frames.find(f=>f.url.includes('/portrait'));
      await model.executeJavaScript("void Object.defineProperty(document,'hidden',{value:false,configurable:true})");
      await until(()=>js(w,"!!document.querySelector('.stage-views')"),'portrait first frame');
      await snapshot(w,'call-center');
      await click(w,'.stage-views button:last-child');
      await until(()=>model.executeJavaScript("document.querySelector('canvas').dataset.shot==='full'"),'portrait full body');
      await model.executeJavaScript("window.levelsSeen=[];addEventListener('message',e=>{if(e.data?.type==='portrait-mouth')levelsSeen.push(e.data.level)})");
      await js(w,"void Object.defineProperty(document,'hidden',{value:false,configurable:true})");
      await js(w,"[...document.querySelectorAll('.sound-modes button')].find(el=>el.textContent==='日语').click()");
      await until(()=>js(w,"!!document.querySelector('.sound-choice .sound-play:enabled')"),'reference playback ready');
      await click(w,'.sound-choice .sound-play');
      await until(()=>model.executeJavaScript("levelsSeen.some(n=>n>0)"),'speaking portrait');
      await click(w,'.sound-choice .sound-held');
      await until(()=>model.executeJavaScript("levelsSeen.at(-1)===0"),'portrait stopped');
      await snapshot(w,'call-center-full');
      await showTab(w);
      await until(()=>!w.webContents.mainFrame.frames.length,'release preview');
    }
    await click(w,'[aria-label=切换伙伴]');
    await until(()=>js(w,"document.querySelectorAll('dialog .pick').length===2"),'partner choice');
    await js(w,"document.querySelectorAll('dialog .pick')[1].click()");
    await showTab(w);
    await click(w,'[aria-label=显示桌宠]');
    await until(async()=>(await petRows(offline))[1].options.show&&windows().length===3,'two pets');
    if(noWebgl){
      const idle=windows().filter(x=>x!==w);
      await Promise.all(idle.map(pet=>js(pet,"void Object.defineProperty(document,'hidden',{value:false,configurable:true})")
        .catch(error=>{if(!pet.isDestroyed())throw error;})));
      await until(()=>windows().filter(x=>x.webContents.getURL().endsWith('/placeholder.html')).length===2,'both static fallbacks');
    }
    const pets=windows().filter(x=>x!==w);
    assert.notEqual(pets[0].webContents.session,pets[1].webContents.session);
    for(const [i,pet] of pets.entries()){
      assert.equal(await js(pet,"typeof window.dragonDesktop"),'undefined');
      if(art&&!noWebgl){
        await js(pet,"void Object.defineProperty(document,'hidden',{value:false,configurable:true})");
        await until(()=>js(pet,"document.title==='LangCore'"),'avatar');
      }
      await snapshot(pet,'pet-'+i);
    }
    measure('panelAndPets');
    assert(windows().every(win=>!win.isVisible()));
    w.close();
    await until(()=>windows().length===2,'panel closed');
    await delay(1200);
    measure('petsOnly');
    const after=await offline.send({action:'status'});
    assert.deepEqual(after.companions.map(p=>p.run),started.status.companions.map(p=>p.run));
    const reopened=await shell.showPanel();
    await showTab(reopened);
    const [a,b]=await petRows(offline);
    assert.equal(a.options.captionLines,5);assert.equal(b.options.captionLines,2);
    assert(a.options.portrait&&!b.options.portrait&&!a.options.listen&&!b.options.listen);
    await js(reopened,"document.querySelector('button.logout').click()");
    await until(()=>js(reopened,"!document.querySelector('nav')"),'logout');
    assert.equal(await js(reopened,"window.dragonDesktop.read('astra').then(x=>x.code)"),'unauthorized');
    assert.equal(await js(reopened,"window.dragonDesktop.login().then(x=>x.code)"),'unauthorized');
    assert.equal(await js(reopened,"window.dragonDesktop.forgetCallCamera().then(x=>x.code)"),'unauthorized');
    assert.equal(await js(reopened,"window.dragonDesktop.quit().then(x=>x.code)"),'unauthorized');
    assert.equal(await js(reopened,"document.querySelector('.login button').textContent"),'关闭面板');
    await js(reopened,"void setTimeout(()=>document.querySelector('.login button').click(),40)");
    await until(()=>reopened.isDestroyed()&&windows().length===2,'logout close');
    const reconnected=await shell.showPanel();
    await showTab(reconnected);
    assert.equal(await js(reconnected,"window.dragonDesktop.read('astra').then(x=>x.ok)"),true);
    await shell.dispose();shell=null;
    assert.equal(windows().length,0);
    assert.equal((await offline.send({action:'status'})).companions.length,2);
    await delay(700);measure('noWindows');
    if(process.env.DRAGONBOT_DESKTOP_SOAK==='yes'){
      for(let n=1;n<=5;n++){await delay(5000);measure('after'+(5*n)+'s');}
    }
    await offline.send({action:'stop'});
  }finally{await shell?.dispose();offline.close();}
  const timing=process.env.DRAGONBOT_TEST_TIMING==='yes';
  let benchmark;
  const fixture=await callFixture(join(dir,'calls'),{desktopPort:5200,timing,
    avatar:id=>art?loadAvatar(local,id===first?'silver':'whale'):null});
  const {host,service,portal,observed,refused,vaults}=fixture;
  host.protection=createProtection({root:host.root});host.localRoot=local;
  const control=createDesktopControl(host);
  const client={send:b=>b.action.startsWith('desktop-')?control.dispatch(b):portal.dispatch(b)};
  try{
    await service.startAll();
    for(const {id,revision} of await petRows(client))await client.send({action:'desktop-save',id,revision,patch:{show:true}});
    shell=await openDesktop({electron,client,options:{...options,background:true},hidden:true,login,trayFactory});
    await until(()=>windows().length===2,'idle');
    const exercise=async(id,other,keep)=>{
      const n=observed.length;
      const prior=service.status(other).call.phase;
      const {revision}=await shell.pets.handle({action:'read',id});
      await shell.pets.handle({action:'call',id,revision});
      const call=windows().find(win=>win.webContents.getURL().startsWith('http://127.0.0.1:5200/'));
      assert(call);
      await until(()=>js(call,"document.body.dataset.mode==='ready'"),'pickup');
      assert.equal(call.webContents.ipc.listenerCount('dragon:capture'),1,'pet uses the shared desktop permission handler');
      assert.equal(await js(call,"document.body.dataset.pet"),'on');
      assert.equal(await js(call,"typeof window.dragonDesktop"),'undefined');
      assert.equal(await js(call,"document.querySelector('#desktopDevices').hidden"),false);
      await js(call,"Object.defineProperty(document,'visibilityState',{value:'visible'});Object.defineProperty(document,'hidden',{value:false});("+installSyntheticDevice.toString()+")()");
      if(!keep)await click(call,'#rememberPreference');
      if(keep)await snapshot(call,'pet-ready');
      await click(call,'#start');
      await until(()=>service.status(id).call.phase==='active','active');
      assert.equal(service.status(other).call.phase,prior);
      assert.equal(await js(call,'window.callProbe.opens'),1);
      const measure=timing&&!keep;
      if(measure)benchmark=await measurePlayback(script=>js(call,script),until,fixture.syntheses);
      else{
        await js(call,'window.callProbe.speak()');
        await until(()=>observed.slice(n).some(([who,what])=>who===id&&what==='speech'),'mock speech');
        await delay(650);
      }
      if(keep){
        await click(call,'#petPill');
        await until(()=>call.getBounds().height>420,'dock expanded');
        await snapshot(call,'pet-active');
      }
      // The click can synchronously close its own renderer before the
      // evaluate reply reaches Electron. Confirm teardown in both processes.
      await js(call,"void setTimeout(()=>document.querySelector('#hangup').click(),40)");
      await until(()=>service.status(id).call.phase==='ended'&&call.isDestroyed(),'closed call');
      await until(()=>service.status(id).stats.turns===Number(keep),'memory');
      assert.equal(service.status(other).call.phase,prior);
      assert.deepEqual(vaults.get(id).load().turns,keep?[{user:question,assistant:answer,source:'call'}]:[]);
      const turns=Array(measure?repetitions:1).fill(['asr','reply','speech']).flat();
      assert.deepEqual(observed.slice(n).map(x=>x[1]),['opening','ready','connecting','active',...turns,'ended']);
      await until(()=>windows().length===2,'restored pets');
    };
    await exercise(first,second,true);
    await exercise(second,first,false);
    assert.equal(vaults.get(first).load().turns.length,1);
    assert.deepEqual(refused,[]);
    if(art&&!noWebgl)assert.deepEqual(fixture.emotes,[first,...Array(timing?repetitions:1).fill(second)]
      .flatMap(id=>[[id,'input'],[id,'output']]));
    assert(windows().every(win=>!win.isVisible()));
    assert.deepEqual(errors,[]);
    write(join(dir,'result.json'),JSON.stringify({ok:true,electron:process.versions.electron,art,staticFallback:noWebgl,virtualCalls:2,
      benchmark,retention:[1,0],emotes:fixture.emotes.length,realDevices:false,resources,screenshots}));
  }finally{
    await shell?.dispose();await control.close();await portal.close();await service.close({force:true});
  }
}
if(process.versions.electron){
  const electron=require('electron');
  const fail=error=>{
    console.error(String(error.stack||error).replace(/#[^\s"']+/g,'[redacted]'));
    electron.app.exit(1);
  };
  process.on('uncaughtException',fail).on('unhandledRejection',fail);
  setTimeout(()=>fail(Error('desktop test timed out')),process.env.DRAGONBOT_TEST_TIMING==='yes'?200000:110000);
  run(electron).then(()=>electron.app.exit(0),fail);
}else await launch();
