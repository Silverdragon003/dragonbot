// Standalone browser check. Build apps/web first. No accounts or network required.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {randomBytes} from 'node:crypto';
import {basename,dirname,join,resolve} from 'node:path';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {startHost} from '../apps/server/host.mjs';
import {createPortal} from '../apps/server/portal.mjs';

const {chromium}=createRequire(import.meta.url)(process.env.DRAGONBOT_PLAYWRIGHT||'playwright');
const executablePath=process.env.DRAGONBOT_BROWSER||[
  process.env['ProgramFiles(x86)']&&join(process.env['ProgramFiles(x86)'],'Microsoft/Edge/Application/msedge.exe'),
  process.env.ProgramFiles&&join(process.env.ProgramFiles,'Google/Chrome/Application/chrome.exe'),
  '/usr/bin/chromium','/usr/bin/google-chrome'
].find(p=>p&&existsSync(p));
const out=process.env.DRAGONBOT_SCREENSHOTS;
if(out)mkdirSync(resolve(out),{recursive:true});
const temp=realpathSync.native(tmpdir()),dir=mkdtempSync(join(temp,'dragonbot-web-check-'));
const app=join(dir,'app'),root=join(dir,'profiles'),master=join(dir,'master');
const env={...process.env};
for(const name of Object.keys(env))if(/_API_KEY$|^ASTRA_|^DRAGONBOT_|NODE_OPTIONS/i.test(name))delete env[name];
Object.assign(env,{DRAGONBOT_MASTER_KEY_FILE:master,LOCALAPPDATA:dir});
mkdirSync(join(app,'local'),{recursive:true});
writeFileSync(master,randomBytes(32),{mode:0o600});
let browser,host,page,holdSave;
const issues=[],outgoing=[],errors=[];
const button=(name,context=page)=>context.getByRole('button',{name,exact:true});
const label=(text,context=page)=>context.getByLabel(text,{exact:true});
const shown=loc=>loc.waitFor({state:'visible'});
const click=name=>button(name).click();
async function verify(name){
  await page.evaluate(()=>document.fonts.ready);
  const overflow=await page.evaluate(()=>[
    ...document.querySelectorAll('body,main,aside,.content,.card,dialog[open],.model-row,.setting,.memory-actions,.people,.voice-editor')
  ].filter(el=>el.scrollWidth>el.clientWidth+1&&el.clientWidth).map(el=>[el.tagName,el.className,el.scrollWidth,el.clientWidth]));
  assert.deepEqual(overflow,[],name+' horizontal overflow: '+JSON.stringify(overflow));
  if(out)await page.screenshot({path:join(out,name+'.png'),animations:'disabled'});
}
async function openPage(){
  const p=await browser.newPage({viewport:{width:1440,height:944},locale:'zh-CN',acceptDownloads:true,serviceWorkers:'block'});
  const {url}=await host.dispatch({action:'web'}),origin=new URL(url).origin;
  p.setDefaultTimeout(12000);
  p.on('pageerror',e=>issues.push(e.message));
  p.on('console',m=>{if(/content security policy/i.test(m.text()))issues.push('CSP: '+m.type());});
  p.on('response',res=>{
    if(res.status()>=400)errors.push([res.status(),new URL(res.url()).pathname]);
  });
  await p.route('**/*',async route=>{
    const u=new URL(route.request().url());
    if(holdSave&&u.origin===origin&&route.request().method()==='PATCH'&&u.pathname==='/v1/companions/astra'){
      holdSave.started.resolve();
      await holdSave.resume.promise;
    }
    if(u.origin===origin||u.protocol==='blob:')return route.continue();
    outgoing.push(u.protocol);return route.abort();
  });
  await p.goto(url,{waitUntil:'domcontentloaded'});
  await shown(p.locator('.welcome'));
  assert.equal(p.url(),origin+'/');
  return p;
}
async function mobile(w){
  await page.setViewportSize({width:w,height:844});
}
async function tab(name){
  if(await button('菜单').isVisible())await click('菜单');
  await button(name,page.locator('nav')).click();
}
try{
  host=await startHost({root,app,env,online:false,extend:api=>createPortal(api)});
  browser=await chromium.launch({env:{...env,LOCALAPPDATA:process.env.LOCALAPPDATA||dir},executablePath,headless:true,
    args:['--disable-background-networking','--disable-component-update','--disable-sync']});
  page=await openPage();
  await verify('01-overview');
  await tab('伙伴管理');
  await click('角色资料');
  await label('问候语').fill('今天去看海吧。');
  holdSave={started:Promise.withResolvers(),resume:Promise.withResolvers()};
  try{
    await click('保存并应用');
    const timer=setTimeout(()=>holdSave?.started.reject(Error('Profile PATCH was not sent')),8000);
    try{await holdSave.started.promise;}finally{clearTimeout(timer);}
    assert(await label('问候语').isDisabled(),'The in-flight request must not silently drop later edits.');
  }finally{holdSave.resume.resolve();holdSave=null;}
  await shown(page.getByRole('status'));
  assert(await label('问候语').isEnabled());
  await verify('02-profile');
  await click('模型与密钥');
  await verify('03-models');
  await click('填写密钥');
  const secret='synthetic-'+randomBytes(16).toString('hex');
  await label('API Key').fill(secret);
  await click('确认并保存');
  await shown(button('更换密钥'));
  assert.ok(!JSON.stringify(await page.evaluate(async()=>await (await fetch('/v1/companions/astra')).json())).includes(secret));
  assert(!await page.locator('body').innerText().then(s=>s.includes(secret)));
  await click('角色资料');
  await label('问候语').fill('我的本地草稿');
  const second=await openPage();
  await button('伙伴管理',second.locator('nav')).click();
  await button('角色资料',second).click();
  await label('问候语',second).fill('另一处改的问候');
  await button('保存并应用',second).click();
  await shown(second.getByRole('status'));
  await shown(button('核对最新资料'));
  await click('保存并应用');
  await shown(page.locator('.toast.err'));
  assert(await label('问候语').isEnabled());
  assert.equal(await label('问候语').inputValue(),'我的本地草稿');
  await click('核对最新资料');
  await click('保留我的修改，其他项用最新值');
  await click('保存并应用');
  await button('保存并应用').waitFor({state:'detached'});
  await second.close();
  assert.equal(await label('问候语').inputValue(),'我的本地草稿');
  console.log('Profile, offline credential replacement, two-browser stale draft conflict and recovery passed.');
  await tab('记忆');
  await click('添加记忆');
  await label('内容').fill('我们约好星期六去看海。');
  await click('保存');
  await shown(page.locator('.memory-row'));
  await click('编辑');
  await label('内容').fill('我们把看海的约定改到了星期天。');
  await click('保存');
  await shown(page.locator('.memory-row').getByText('星期天',{exact:false}));
  await verify('04-memory');
  await click('导出');
  const downloading=page.waitForEvent('download');
  await click('下载 JSON');
  const payload=readFileSync(await (await downloading).path());
  assert.match(payload.toString(),/星期天/);
  assert.doesNotMatch(payload.toString(),/星期六/);
  await click('待跟进事项');
  await click('添加待办');
  await label('内容').fill('周日晚些时候问看海好不好玩。');
  await click('保存');
  await shown(page.locator('.memory-row'));
  await click('完成');
  await shown(page.locator('.empty'));
  await tab('通话中心');
  await shown(page.locator('.call-card'));
  for(const lang of ['中文声线','日语声线'])assert.match(await label(lang).locator('option:checked').textContent(),/声线|未选择/);
  await verify('05-call');
  await page.getByRole('button',{name:/编辑声线/}).click();
  await shown(page.locator('.voice-editor'));
  await verify('06-voices');
  await click('关闭');
  await tab('偏好设置');
  const toggle=page.getByRole('switch',{name:'分多条回复'});
  const before=await toggle.getAttribute('aria-checked');
  await toggle.click();
  await shown(page.locator('button[role=switch][aria-label="分多条回复"][aria-checked="'+(before!=='true')+'"]'));
  await page.reload({waitUntil:'domcontentloaded'});
  await tab('偏好设置');
  assert.notEqual(await toggle.getAttribute('aria-checked'),before);
  await click('切换伙伴');
  await page.locator('dialog .pick').filter({hasText:'大肥鱼'}).click();
  await shown(page.locator('.welcome h1').getByText('大肥鱼'));
  await verify('07-whale');
  await mobile(390);
  await verify('08-mobile');
  await tab('记忆');
  await shown(page.locator('.empty'));
  await click('导入');
  await page.locator('input[type=file]').setInputFiles({name:'notes.json',mimeType:'application/json',buffer:payload});
  await click('确认合并');
  await shown(page.locator('.memory-row'));
  await verify('09-mobile-notes');
  console.log('Edited a note, finished a reminder, verified preferences after reload, exported and imported into a second companion.');
  for(const [name,file] of Object.entries({'概览':'home','伙伴管理':'models','通话中心':'call','偏好设置':'prefs','用量统计':'usage','QQ 连接':'qq','B 站':'bili','本地组件':'components','已配对设备':'devices'})){
    await tab(name);
    if(name==='伙伴管理')await click('模型与密钥');
    await shown(page.locator('.content .card').first());
    await verify('mobile-'+file);
    await mobile(320);await verify('narrow-'+file);await mobile(390);
  }
  await tab('通话中心');
  await page.getByRole('button',{name:/编辑声线/}).click();
  await shown(page.locator('.voice-editor'));await verify('mobile-voices');await click('关闭');
  await click('菜单');await click('退出登录');
  await shown(page.getByText('请重新登录'));
  assert.deepEqual(outgoing,[]);
  assert.deepEqual(issues,[]);
  assert.equal(errors.filter(([code])=>code===412).length,1);
  assert.deepEqual(errors.filter(([code])=>![401,412].includes(code)),[]);
  console.log('All page layouts passed at 390 px and 320 px. No JS errors or external requests.');
}catch(error){
  if(page&&!page.isClosed()){
    if(out)await page.screenshot({path:join(out,'failure.png')}).catch(()=>{});
    console.error('Last visible control:',(await page.locator('body').innerText().catch(()=>'' )).slice(-380),issues,errors);
  }
  throw error;
}finally{
  try{await browser?.close();}finally{await host?.stop({force:true});}
  assert.equal(realpathSync.native(dir),dir);
  assert.equal(dirname(dir),temp);
  assert.match(basename(dir),/^dragonbot-web-check-/);
  rmSync(dir,{recursive:true,maxRetries:4});
}
