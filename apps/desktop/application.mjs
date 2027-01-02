import {desktopPolicy} from '../../platform/runtime/desktop.mjs';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {projectRoot} from '../../platform/paths.mjs';
import {fault} from '../server/worker.mjs';
import {isolatedWindow} from './windows.mjs';
import {createPets} from './pets.mjs';
import {callMediaConsent} from './call-consent.mjs';

const hints={
  permissionSave:'本次已允许使用设备，但未能保存你的选择。下次通话会再次询问。',
  permissionForget:'无法取消授权，请稍后重试。',
  busy:'当前有通话或更改正在处理。请稍后再试。',expired:'链接已失效，请重新打开。',avatar:'桌宠启动失败，可以在桌宠设置中关闭后重试。',
  conflict:'设置已在其他窗口更改。请重试。',offline:'后台不可用。请检查是否仍在运行。',stale:'伙伴或通话已变化，请重新打开。',
  unavailable:'请确认伙伴、通话模型和语音组件已就绪。',locked:'无法解密档案。请检查登录用户和密钥。',unauthorized:'登录已过期。请关闭面板后重新打开。'
};
function appIcon(electron){
  const path=join(projectRoot,'assets','astra.ico');
  const direct=electron.nativeImage.createFromPath(path);
  if(!direct.isEmpty())return direct;
  const data=readFileSync(path);
  for(let i=0;i<data.readUInt16LE(4);i++){
    const n=6+16*i,at=data.readUInt32LE(n+12);
    const layer=electron.nativeImage.createFromBuffer(data.subarray(at,at+data.readUInt32LE(n+8)));
    if(!layer.isEmpty())return layer;
  }
  throw fault('icon');
}
export async function openDesktop({electron,client,options,login,tools,hidden=false,quit=()=>{},trayFactory}){
  const {Menu,Tray,dialog,powerMonitor}=electron;
  const icon=appIcon(electron);
  const state=await client.send({action:'desktop-state'});
  let quitting=false,connected=true,showing,panel,tray,updateTimer,previous='',warning='',ready=false;
  const children=new Set(),closing=new Set(),paused=new Set();
  const notice=code=>{
    const text=hints[code]||'操作没有完成，请查看后台状态或重新打开 DragonBot。';
    if(hidden||quitting||warning===text)return;
    warning=text;
    void dialog.showMessageBox({type:'warning',title:'DragonBot',message:text,buttons:['知道了']}).finally(()=>{warning='';});
  };
  const consent=callMediaConsent(electron.app.getPath('userData'),{warn:()=>notice('permissionSave'),changed:invalidate});
  const pets=createPets({electron,client,consent,localRoot:state.localRoot,node:options['dragon-node'],
    hidden,notify:notice,changed:invalidate,showPanel:()=>void showPanel().catch(e=>notice(e.code))});
  function invalidate(){
    if(!ready||quitting||updateTimer)return;
    updateTimer=setTimeout(()=>{updateTimer=null;renderTray();},75);
  }
  const ask=async(win,message,detail)=>{
    if(hidden||quitting||win?.isDestroyed())return false;
    const opt={type:'question',title:'DragonBot',message,detail,noLink:true,buttons:['取消','确认'],defaultId:0,cancelId:0};
    return (await (win?dialog.showMessageBox(win,opt):dialog.showMessageBox(opt))).response===1;
  };
  async function startup(enabled,source){
    const entry=login.read();
    if(!entry.supported||typeof enabled!=='boolean')throw fault('unsupported');
    if(entry.enabled===enabled)return;
    const detail=!enabled?'下次登录 Windows 时不会自动启动这份档案。当前运行不受影响。':
      entry.mode==='backend'?(entry.online?'登录后在后台运行并连接已配置的服务，不打开面板。':'登录后以离线模式运行后台，不打开面板。'):
      options.online?'登录后在托盘运行，连接已配置的服务，并恢复已开启的语音唤醒。':'登录后以离线模式在托盘运行。';
    if(!await ask(source?.win,enabled?'登录时启动 DragonBot 吗？':'关闭 DragonBot 登录启动吗？',detail))throw fault('cancelled');
    if(source)await check(source);
    login.write(enabled);invalidate();
  }
  function renderTray(){
    if(!tray||quitting)return;
    const startupOptions=login.read();
    connected=pets.healthy;
    const listening=pets.microphone.phase;
    const title=!connected?'后台未连接':({
      listening:'本地唤醒正在听',starting:'正在准备唤醒',waking:'正在接通',paused:'语音唤醒已暂停',error:'语音唤醒不可用'
    })[listening]||(state.offline?'离线模式':'后台运行中');
    const permissionItem=(kind,label)=>{
      const saved=consent.remembered(kind);
      return {label:label+(saved?' · 取消授权':' · 使用时询问'),enabled:saved,
        click:()=>{try{consent.forget(kind);}catch{notice('permissionForget');}}};
    };
    const items=[
      {label:'打开 DragonBot',enabled:connected,click:()=>void showPanel().catch(e=>notice(e.code))},
      {label:title,enabled:false},{type:'separator'},...pets.menu(),
      ...(listening!=='off'?[{label:'唤醒麦克风',submenu:pets.devices()}]:[]),
      {label:'通话权限',submenu:[permissionItem('microphone','麦克风'),permissionItem('camera','摄像头')]},
      {type:'separator'},
      ...(startupOptions.supported?[{label:'登录时启动',type:'checkbox',checked:startupOptions.enabled,
        click:item=>void startup(item.checked).catch(e=>{if(e.code!=='cancelled')notice(e.code);}).finally(()=>{previous='';invalidate();})}]:[]),
      {label:'退出桌面，保留后台',click:()=>quit(false)},
      {label:'停止后台并退出',enabled:connected,click:()=>quit(true)}
    ];
    const key=JSON.stringify([pets.menuKey(),items]);
    if(previous===key)return;
    previous=key;
    tray.setToolTip('DragonBot · '+title);
    tray.setContextMenu(Menu.buildFromTemplate(items));
  }
  function createTray(){
    if(hidden&&!trayFactory)return;
    const policy=desktopPolicy();
    const image=icon.resize({width:policy.traySize});
    tray=trayFactory?trayFactory(image):new Tray(image);
    if(policy.showOnTrayClick)tray.on('click',()=>void showPanel().catch(e=>notice(e.code)));
    renderTray();
  }
  async function check(s){
    if(quitting||s!==panel||s.win.isDestroyed()||!(await client.send({action:'panel-active',id:s.id})).active||
      s!==panel||s.win.isDestroyed())throw fault('unauthorized');
  }
  async function linked(s,url){
    await check(s);
    const result=await client.send({action:'desktop-link',url});
    await check(s);
    const call=result.kind==='call';
    if(!call&&result.kind!=='studio')throw fault('invalid');
    const frame=isolatedWindow(electron,{role:result.kind,url,hidden,icon,preventLoss:true,
      consent:call?consent:undefined,
      allow:()=>!quitting&&!paused.size,
      options:call?{title:'DragonBot · 通话',width:1060,height:792,minWidth:360,minHeight:440}:
        {title:'DragonBot · 形象工作室',width:1120,height:820,minWidth:540,minHeight:460}});
    frame.role=result.kind;
    children.add(frame);
    frame.win.once('closed',()=>children.delete(frame));
    await frame.load();
  }
  async function openPanel(){
    const ticket=await client.send({action:'panel-open'});
    if(quitting){await client.send({action:'panel-close',id:ticket.id});return;}
    const s=panel=isolatedWindow(electron,{role:'panel',url:ticket.url,hidden,icon,preventLoss:true,
      options:{title:'DragonBot',width:1230,height:852,minWidth:420,minHeight:470},
      popup:link=>void linked(s,link).catch(e=>notice(e.code))});
    s.id=ticket.id;
    const {win}=s;
    win.webContents.ipc.handle('dragon:panel',async(event,body)=>{
      try{
        if(!s.valid(event))throw fault('unauthorized');
        await check(s);
        if(body?.action==='login')return {ok:true,value:login.read()};
        if(tools&&body?.action==='installation')return {ok:true,value:tools.info};
        if(tools&&body?.action==='check-update')return {ok:true,value:await tools.check()};
        if(tools&&body?.action==='locate-update')return {ok:true,value:tools.locate()};
        if(tools&&body?.action==='desktop-shortcut')return {ok:true,value:await tools.shortcut()};
        if(body?.action==='call-permission'||body?.action==='forget-call-permission'){
          if(!['microphone','camera'].includes(body.id))throw fault('invalid');
          if(body.action==='forget-call-permission')consent.forget(body.id);
          return {ok:true,value:consent.remembered(body.id)};
        }
        if(body?.action==='startup'){
          await startup(body.patch,s);
          return {ok:true,value:login.read()};
        }
        if(body?.action==='quit'){
          // Use the same confirmation and beforeunload checks as the tray.
          await quit(true);
          return {ok:true};
        }
        const view=await pets.handle(body,async(name,word)=>{
          const allowed=await ask(win,'允许「'+name+'」在本机听取唤醒词吗？',
            '待机时会持续使用麦克风。听到「'+word+'」将直接接通语音，使用通话额度。不会自动开镜头或录制。可随时在托盘关闭。');
          await check(s);
          return allowed;
        });
        return {ok:true,value:view};
      }catch(error){return {ok:false,code:/^[a-zA-Z-]{1,32}$/.test(error.code)?error.code:'failed'};}
    });
    win.once('closed',()=>{
      if(s===panel)panel=null;
      const release=client.send({action:'panel-close',id:s.id}).catch(()=>{});
      closing.add(release);release.finally(()=>closing.delete(release));
    });
    return s.load();
  }
  async function showPanel(){
    if(quitting)return;
    if(showing)return showing;
    if(panel&&!panel.win.isDestroyed()){
      if(!hidden){panel.win.show();panel.win.focus();}
      return panel.win;
    }
    showing=openPanel().finally(()=>{showing=null;});
    return showing;
  }
  function power(name,on){
    if(on)paused.add(name);else paused.delete(name);
    pets.suspend(paused.size>0);
  }
  const powerEvents={
    'lock-screen':()=>power('locked',true),'unlock-screen':()=>power('locked',false),
    suspend:()=>power('sleep',true),resume:()=>power('sleep',false)
  };
  async function dispose(){
    quitting=true;clearTimeout(updateTimer);
    for(const [event,fn] of Object.entries(powerEvents))powerMonitor.off(event,fn);
    if(panel&&!panel.win.isDestroyed())panel.win.destroy();
    for(const {win} of children)if(!win.isDestroyed())win.destroy();
    tray?.destroy();
    await Promise.allSettled([pets.close(),showing,...closing]);
  }
  async function requestQuit(stop=false){
    if(quitting)return true;
    if((pets.active||children.size||stop)&&!await ask(panel?.win,'确定退出 DragonBot 桌面端吗？',
      stop?'将关闭桌面窗口，并尝试停止本档案的后台和 QQ。通话正在进行时，后台会拒绝停止。':
        '将关闭独立窗口并挂断桌面通话，后台伙伴继续运行。'))return false;
    // Let the page handle beforeunload. An unsaved edit can veto closing.
    for(const win of [panel?.win,...[...children].map(f=>f.win)]){
      if(!win||win.isDestroyed())continue;
      const ok=await new Promise(resolve=>{
        const done=()=>{clearTimeout(timer);resolve(true);};
        const timer=setTimeout(()=>{win.removeListener('closed',done);resolve(false);},900);
        win.once('closed',done);win.close();
      });
      if(!ok)return false;
    }
    if(stop){
      try{await pets.flush();await client.send({action:'stop'});}
      catch(error){notice(error.code);return false;}
    }
    await dispose();return true;
  }
  try{
    for(const [event,fn] of Object.entries(powerEvents))powerMonitor.on(event,fn);
    await pets.start();
    ready=true;createTray();
    if(!options.background)await showPanel();
  }catch(error){await dispose();throw error;}
  return {showPanel,pets,requestQuit,dispose,get panel(){return panel?.win;}};
}
