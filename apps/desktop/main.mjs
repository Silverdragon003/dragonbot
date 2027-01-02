import {desktopPolicy} from '../../platform/runtime/desktop.mjs';
import {holdRuntime} from '../../platform/runtime/install-lock.mjs';
import electron from 'electron';
import {createHash} from 'node:crypto';
import {mkdirSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {createControlClient} from '../server/control.mjs';
import {preview,identify} from '../server/host.mjs';
import {errorText} from '../../scripts/dragonbot.mjs';
import {desktopArgs,connectDesktop,loginControl} from './launcher.mjs';
import {openDesktop} from './application.mjs';
import {maintenance} from './maintenance.mjs';

const {app,dialog,Menu,session}=electron;
app.setName('DragonBot');
app.enableSandbox();
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-sync');
app.commandLine.appendSwitch('disable-default-apps');
let desktop,client,exiting=false,finished=false;
async function quit(stop){
  if(exiting)return;
  exiting=true;
  try{
    if(desktop&&!await desktop.requestQuit(stop))return;
    finished=true;client?.close();app.quit();
  }finally{exiting=false;}
}
app.on('before-quit',event=>{
  if(!finished&&desktop){event.preventDefault();void quit(false);}
});
app.on('window-all-closed',()=>{});
async function start(){
  const options=desktopArgs(process.argv.slice(2),true);
  const policy=desktopPolicy();
  const base=policy.dataHome(process.env,app.getPath('appData'));
  const root=resolve(options.root??join(base,'DragonBot-Preview'));
  const key=policy.profileKey(root);
  const path=join(app.getPath('appData'),'DragonBot','Desktop',createHash('sha256').update(key).digest('hex').slice(0,24));
  mkdirSync(path,{recursive:true,mode:0o700});
  app.setPath('userData',path);
  app.setPath('sessionData',path);
  if(!app.requestSingleInstanceLock()){app.quit();return;}
  app.once('quit',holdRuntime());
  app.on('second-instance',()=>void desktop?.showPanel().catch(()=>{}));
  app.on('activate',()=>void desktop?.showPanel().catch(()=>{}));
  await app.whenReady();
  // Preserve native editing shortcuts and the application menu on macOS.
  Menu.setApplicationMenu(policy.applicationMenu?Menu.buildFromTemplate([
    {role:'appMenu'},{role:'editMenu'},{role:'windowMenu'}
  ]):null);
  session.defaultSession.setPermissionRequestHandler((_wc,_type,respond)=>respond(false));
  session.defaultSession.setPermissionCheckHandler(()=>false);
  if(!options.root){
    const existing=preview({root}).filter(p=>p.exists&&p.kind!=='separate');
    const list=existing.map(p=>(p.kind==='portable'?'便携版':'Windows 版')+'  '+p.root+
      (p.unsafe?'（需检查路径）':'')).join('\n');
    const result=await dialog.showMessageBox({title:'DragonBot 3.0',type:'question',message:'在独立档案里体验桌面预览',
      detail:(list?list+'\n\n':'')+'保留原有档案和开机入口。预览使用 '+root+'，默认离线。要切换旧档案，请先按切换指南演练。',
      buttons:['返回','打开独立档案'],defaultId:0,cancelId:0,noLink:true});
    if(result.response!==1){app.quit();return;}
  }
  options.root=root;
  const location=identify(options);
  client=createControlClient({root:location.root});
  const {status}=await connectDesktop(client,options);
  if(status.version!==1||status.kind!==location.kind)throw Object.assign(Error('protocol'),{code:'protocol'});
  const entry=status.kind!=='separate'&&!options.attach?
    await client.send({action:'desktop-login'}).catch(()=>null):null;
  const login=loginControl({app,shell:electron.shell,options,entry,kind:status.kind});
  const tools=maintenance({node:options['dragon-node'],shell:electron.shell});
  desktop=await openDesktop({electron,client,options,login,quit,tools});
}
start().catch(error=>{
  client?.close();
  dialog.showErrorBox('DragonBot 无法启动',errorText(error));
  app.exit(1);
});
