import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {secureMedia} from './media.mjs';

const localPlaceholder=new URL('./placeholder.html',import.meta.url).href;
const local=relative=>fileURLToPath(new URL(relative,import.meta.url));
const cancel=e=>e.preventDefault();
const denied=(_wc,_name,reply)=>reply(false);
export const mediaLink=url=>typeof url==='string'&&/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/#[0-9a-f]{48}$/.test(url);
export function windowUrl(role,url){
  if(role==='idle'&&!url)return localPlaceholder;
  if(role==='panel'){
    if(typeof url!=='string'||!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/#[a-zA-Z0-9_-]{43}$/.test(url))throw Error('ticket');
  }else if(!['idle','call','pet','studio'].includes(role)||!mediaLink(url)||
    (['pet','call'].includes(role)&&!url.startsWith('http://127.0.0.1:5200/#')))throw Error('window');
  return new URL(url).href;
}
export function fromWindow(win,url,event){
  if(win.isDestroyed()||!event?.senderFrame||event.senderFrame.detached)return false;
  const wc=win.webContents;
  if(!wc||event.sender!==wc||wc.isDestroyed()||event.senderFrame!==wc.mainFrame)return false;
  const base=url.split('#')[0];
  return [event.senderFrame.url,wc.getURL()].every(page=>page===base||page===url);
}

function guardDownload(session,win,wc,url,role,hidden){
  session.on('will-download',(e,item,source)=>{
    if(hidden||source!==wc||wc.isDestroyed()||
      !fromWindow(win,url,{sender:wc,senderFrame:wc.mainFrame})||!item.getURL().startsWith('blob:'+new URL(url).origin+'/'))return cancel(e);
    const file=item.getFilename();
    const pattern=role==='panel'?/\.json$/i:role==='call'||role==='pet'?/\.(?:webm|mp4|wav|csv)$/i:null;
    if(!pattern?.test(file)||/[\\/:*?"<>|\p{Cc}\p{Cf}]/u.test(file))return cancel(e);
    // No setSavePath. Electron must show the system save dialog.
    item.setSaveDialogOptions({title:'另存为',defaultPath:file});
  });
}

// A separate, memory-only partition is essential. The desktop call server
// and every ephemeral local service have the same cookie host (127.0.0.1).
export function isolatedWindow(electron,{role,url,options={},hidden=false,wake=false,appearance={},allow=()=>false,
  popup=()=>{},preventLoss=false,icon,consent}){
  const target=windowUrl(role,url);
  const panel=role==='panel',call=role==='call'||role==='pet';
  const session=electron.session.fromPartition('dragon-'+randomUUID(),{cache:false});
  session.setPermissionCheckHandler(()=>false);
  session.setPermissionRequestHandler(denied);
  session.setDisplayMediaRequestHandler((_r,respond)=>respond(null));
  const win=new electron.BrowserWindow({
    autoHideMenuBar:true,backgroundColor:'#fafafe',icon,...options,show:false,
    webPreferences:{
      session,preload:local(panel?'panel.js':'stage.js'),
      contextIsolation:true,nodeIntegration:false,sandbox:true,webSecurity:true,devTools:false,
      webviewTag:false,allowRunningInsecureContent:false,backgroundThrottling:!call&&!hidden,
      autoplayPolicy:wake?'no-user-gesture-required':'user-gesture-required',
      additionalArguments:['--db-role='+role,'--db-opacity='+(appearance.opacity??100),
        '--db-portrait='+(appearance.portrait?'yes':'no')]
    }
  });
  const wc=win.webContents;
  wc.setWindowOpenHandler(({url:link})=>{
    if(panel&&mediaLink(link)&&fromWindow(win,target,{sender:wc,senderFrame:wc.mainFrame}))popup(link);
    return {action:'deny'};
  });
  for(const name of ['will-attach-webview','will-navigate','will-redirect'])wc.on(name,cancel);
  wc.on('will-frame-navigate',event=>{
    if(panel&&event.isMainFrame===false&&event.initiator===wc.mainFrame&&
      /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/portrait#[a-f0-9]{48}$/.test(event.url))return;
    cancel(event);
  });
  // Do not expose page tokens in a URL bar, a native menu or a page title.
  if(role!=='idle')win.on('page-title-updated',cancel);
  wc.on('before-input-event',(event,key)=>{
    if(key.type==='keyDown'&&(key.key==='F5'||((key.control||key.meta)&&['r','l','u'].includes(key.key.toLowerCase()))))
      event.preventDefault();
  });
  if(preventLoss)wc.on('will-prevent-unload',e=>{
    if(!hidden&&electron.dialog.showMessageBoxSync(win,{
      title:'DragonBot',message:'仍有更改没有保存。放弃更改并关闭吗？',buttons:['返回','放弃更改'],cancelId:0,defaultId:0
    })===1)e.preventDefault();
  });
  guardDownload(session,win,wc,target,role,hidden);
  const dispose=call?secureMedia({electron,window:win,origin:new URL(target).origin,allow,wake,hidden,
    pet:role==='pet',consent}):undefined;
  wc.once('render-process-gone',()=>{if(!win.isDestroyed())win.destroy();});
  win.once('closed',()=>{
    dispose?.();
    void session.clearStorageData().catch(()=>{});
    void session.closeAllConnections().catch(()=>{});
  });
  return {
    win,target,valid:event=>fromWindow(win,target,event),
    async load(){
      try{
        await win.loadURL(target);
        if(!hidden&&!win.isDestroyed()){
          if(['pet','idle'].includes(role))win.showInactive();
          else win.show();
        }
        return win;
      }catch(error){
        if(!win.isDestroyed())win.destroy();
        throw error;
      }
    }
  };
}
