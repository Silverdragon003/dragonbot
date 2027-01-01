import {parseArgs} from 'node:util';
import {isAbsolute} from 'node:path';
import {pathToFileURL} from 'node:url';
import {startHost,preview,transition,identify} from '../src/server/host.mjs';
import {sendControl} from '../src/server/control.mjs';
import {fault} from '../src/server/worker.mjs';

const help=[
  'DragonBot 3.0 预览版 · 默认不联网，不替换 Windows 面板',
  '  node scripts/dragonbot.mjs preview [--root 绝对路径] [--app 原版目录]',
  '  node scripts/dragonbot.mjs start --root 独立数据目录 [--online] [--no-bili]',
  '  node scripts/dragonbot.mjs status|stop --root 数据目录',
  '  node scripts/dragonbot.mjs web|web-off --root 数据目录',
  '  node scripts/dragonbot.mjs remote-on --root 数据目录 --origin https://站点 --port 回环端口 --confirm',
  '  node scripts/dragonbot.mjs devices|pair|remote-off --root 数据目录',
  '  node scripts/dragonbot.mjs approve --root 数据目录 --id 设备ID --name 设备名 --grant astra:read,memory --confirm',
  '  node scripts/dragonbot.mjs revoke --root 数据目录 --id 设备ID',
  '  node scripts/dragonbot.mjs start-companion|stop-companion --root 数据目录 --id 伙伴ID',
  '  node scripts/dragonbot.mjs rehearse --root 数据目录 [--app 原版目录]',
  '  node scripts/dragonbot.mjs switch|rollback|recover|cancel --root 旧档目录 --app 原版目录 --confirm',
  '旧档切换前请先正常退出原程序。--online 允许连接已配置的服务，--handoff 明确交还待整理的通话。'
].join('\n');
const hints={
  buildRequired:'请先构建 3.0 面板。运行 npm ci --prefix web/manage --ignore-scripts 和 node web/manage/build.mjs。',
  path:'请提供数据目录的绝对路径。',invalid:'参数不正确。运行 help 查看用法。',confirm:'请先阅读切换说明，再用 --confirm 明确确认。',
  busy:'后台或数据目录正忙。请先保存编辑，结束通话或正常退出旧版。',calling:'请先结束通话。',offline:'没有找到可用的后台。',
  locked:'不能解密或验证原有档案，未覆盖数据。',unsafe:'未能确认独占或路径安全，请检查后台、更新器和数据目录。',
  app:'请用 --app 指定原版安装根目录，便携版请指定包内的 app 目录。',switchRequired:'旧档需先完成切换。请先运行 rehearse 并阅读切换指南。',
  notLegacy:'请选择已存在的正确档案，独立档案不需要切换。',noSwitch:'没有对应的切换记录。',
  'migration-pending':'还有挂断后待整理的通话。确认交还 2.x 后，用 recover --confirm --handoff 继续，或用 cancel --confirm 取消。',
  'migration-interrupted':'有未完成的切换，请用 recover --confirm 继续，或在启用前用 cancel --confirm 取消。',
  'startup-conflict':'开机入口已变化或归属不明，未覆盖。'
};
export function errorText(error){
  const code=typeof error?.code==='string'&&/^[a-zA-Z][a-zA-Z0-9-]{0,50}$/.test(error.code)?error.code:'failed';
  return (Object.hasOwn(hints,code)?hints[code]:'操作没有完成，请检查档案和参数。')+' ['+code+']';
}
export async function run(args,{print=value=>console.log(typeof value==='string'?value:JSON.stringify(value,null,2)),extend}={}){
  const {positionals,values}=parseArgs({args,allowPositionals:true,options:{
    root:{type:'string'},app:{type:'string'},id:{type:'string'},online:{type:'boolean'},'no-bili':{type:'boolean'},
    origin:{type:'string'},port:{type:'string'},name:{type:'string'},grant:{type:'string',multiple:true},
    confirm:{type:'boolean'},handoff:{type:'boolean'},help:{type:'boolean'}
  }});
  const [action='preview']=positionals;
  if(values.help||action==='help')return print(help);
  const {root,app,id,online,confirm,handoff}=values;
  if(positionals.length>1||app!==undefined&&!isAbsolute(app)||root!==undefined&&!isAbsolute(root))throw fault('path');
  const options={root,app,online,action,confirm,handoff,plugins:{bilibili:!values['no-bili']}};
  if(action==='preview')return print(preview(options));
  identify(options);
  if(['rehearse','switch','rollback','recover','cancel'].includes(action))return print(await transition(options));
  if(['status','stop','start-companion','stop-companion'].includes(action))
    return print(await sendControl({root},{action,id}));
  if(['web','web-off','remote-on','remote-off','devices','pair','approve','revoke'].includes(action)){
    const grants={};
    for(const rule of values.grant??[]){
      const match=/^(astra|[0-9a-f]{32}):(read|edit|memory|call)(,(read|edit|memory|call))*$/.exec(rule);
      if(!match)throw fault('invalid');
      grants[match[1]]=rule.slice(rule.indexOf(':')+1).split(',');
    }
    const result=await sendControl({root},{action,id,name:values.name,confirm,grants,origin:values.origin,
      ...(values.port?{port:Number(values.port)}:{})});
    if(result.url&&action==='web')return print(result.url);
    return print(result);
  }
  if(action!=='start')throw fault('invalid');
  const host=await startHost({...options,extend:extend??(async api=>{
    // Keep browsers and optional UI dependencies outside basic supervision.
    let portal,desktop;
    return {
      busy:()=>!!(portal?.busy()||desktop?.busy()),
      close:()=>Promise.allSettled([portal?.close(),desktop?.close()]),
      async dispatch(body){
        if(typeof body?.action==='string'&&body.action.startsWith('desktop-')){
          const {createDesktopControl}=await import('../src/server/desktop.mjs');
          desktop??=createDesktopControl(api);
          if(body.action==='desktop-link'){
            // Only accept a window URL that a running companion just issued.
            if(typeof body.url!=='string'||!/^http:\/\/127\.0\.0\.1:\d{1,5}\/#(?:[a-f0-9]{48})$/.test(body.url))
              throw fault('invalid');
            for(const {id} of api.profiles.list()){
              const {connection:c,studio}=api.service.menus(id);
              if(!api.service.status(id).running)continue;
              if(studio===body.url)return {kind:'studio'};
              if(c?.phase==='ready'&&c.desktop&&!c.pet&&!c.wake&&c.expiresAt>Date.now()&&c.localUrl===body.url)
                return {kind:'call',video:!!c.video};
            }
            throw fault('expired');
          }
          return desktop.dispatch(body);
        }
        const {createPortal}=await import('../src/server/portal.mjs');
        portal??=createPortal(api);
        return portal.dispatch(body);
      }
    };
  })});
  let closing=false;
  async function shutdown(){
    if(closing)return;
    closing=true;
    try{await host.stop({wait:15000});}
    catch(error){closing=false;console.error(errorText(error));}
  }
  process.on('SIGINT',shutdown).on('SIGTERM',shutdown);
  try{
    print(host.status());
    await host.closed;
  }finally{process.off('SIGINT',shutdown).off('SIGTERM',shutdown);}
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url)
  run(process.argv.slice(2)).catch(error=>{console.error(errorText(error));process.exitCode=1;});
