// Standalone browser check. Build apps/web first. No accounts or network required.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {randomBytes} from 'node:crypto';
import {basename,dirname,join,resolve} from 'node:path';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {startHost} from '../apps/server/host.mjs';
import {createPortal} from '../apps/server/portal.mjs';
import {stageReferences} from './call-fixture.mjs';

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
stageReferences(join(app,'local'));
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
async function checkCompanionTrash(){
  const name='临时伙伴小海星',greeting='恢复之后再去看海。';
  const dialog=page.getByRole('dialog'),people=page.locator('.people');
  const original=await people.getByRole('button').allTextContents();
  const selected=people.locator('button.selected').filter({hasText:name});
  const row=dialog.getByRole('group',{name,exact:true});
  async function moveToTrash(){
    await click('删除伙伴');
    await button('移入回收站',dialog).click();
    await selected.waitFor({state:'detached'});
    await shown(button('回收站'));
    assert.deepEqual(await people.getByRole('button').allTextContents(),original);
    await click('回收站');
    await shown(row);
  }
  assert(await button('删除伙伴').isDisabled(),'The main companion must be protected.');
  await click('添加伙伴');
  await label('名字',dialog).fill(name);
  await button('创建伙伴',dialog).click();
  await shown(selected);
  await click('角色资料');
  assert.equal(await label('名字').inputValue(),name);
  await label('问候语').fill(greeting);
  await click('保存并应用');
  await button('保存并应用').waitFor({state:'detached'});
  await moveToTrash();
  await verify('03b-companion-trash');
  await button('恢复',row).click();
  await shown(selected);
  await click('角色资料');
  assert.equal(await label('问候语').inputValue(),greeting);
  await moveToTrash();
  await button('彻底删除',row).click();
  const confirm=button('确认彻底删除',dialog),input=label('输入伙伴名字',dialog);
  await input.fill(name+'错');
  assert(await confirm.isDisabled(),'A different companion name must not authorize permanent deletion.');
  await input.fill(name);
  await confirm.click();
  const empty=dialog.getByText('回收站是空的',{exact:true});
  await shown(empty);
  await button('关闭',dialog).click();
  await page.reload({waitUntil:'domcontentloaded'});
  await tab('伙伴管理');
  await shown(button('回收站'));
  assert.deepEqual(await people.getByRole('button').allTextContents(),original);
  await click('回收站');
  await shown(empty);
  await button('关闭',dialog).click();
  console.log('Created, recycled and restored a temporary companion, then deleted it by name.');
}
async function checkVoiceRemoval(){
  const editor=page.locator('.voice-editor'),library=label('共享声线库',editor);
  const source=join(app,'local','tts','references','whale.wav'),original=readFileSync(source);
  await library.selectOption('whale');
  assert.equal(await label('声线名称',editor).inputValue(),'大肥鱼');
  await Promise.all([
    page.waitForEvent('dialog').then(async dialog=>{
      if(dialog.type()==='confirm'&&dialog.message().includes('大肥鱼'))return dialog.accept();
      await dialog.dismiss();
      assert.fail('Expected a deletion confirmation for the temporary whale reference.');
    }),
    button('删除声线',editor).click()
  ]);
  await shown(editor.getByText('已删除「大肥鱼」。',{exact:true}));
  assert.equal(await library.locator('option[value="whale"]').count(),0);
  assert.equal(await button('恢复声线',editor).count(),0);
  assert.equal(await button('从列表移出',editor).count(),0);
  assert(readFileSync(source).equals(original),'Deleting a configured voice must leave the source WAV intact.');
}
try{
  host=await startHost({root,app,env,online:false,extend:api=>createPortal(api)});
  browser=await chromium.launch({env:{...env,LOCALAPPDATA:process.env.LOCALAPPDATA||dir},executablePath,headless:true,
    args:['--disable-background-networking','--disable-component-update','--disable-sync','--mute-audio']});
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
  assert.equal(await label('通话模型').inputValue(),'gpt-live-1.2');
  await label('聊天服务').selectOption('subscription');
  assert.equal(await label('聊天模型').inputValue(),'');
  await label('通话服务').selectOption('subscription');
  await label('通话模型').selectOption('@default');
  assert.equal(await label('通话模型').inputValue(),'@default');
  await shown(label('通话推理强度'));
  await label('通话模型').selectOption('@live');
  assert.equal(await label('通话推理强度').count(),0);
  await click('放弃修改');
  await click('搜索或输入聊天模型 ID');
  await label('搜索或输入模型 ID').fill('custom-test-model');
  await click('使用 ID「custom-test-model」');
  assert.equal(await label('聊天模型').inputValue(),'custom-test-model');
  await click('放弃修改');
  await click('填写密钥');
  const secret='synthetic-'+randomBytes(16).toString('hex');
  await label('API Key').fill(secret);
  await click('确认并保存');
  await shown(button('更换密钥'));
  assert.ok(!JSON.stringify(await page.evaluate(async()=>await (await fetch('/v1/companions/astra')).json())).includes(secret));
  assert(!await page.locator('body').innerText().then(s=>s.includes(secret)));
  assert.equal(await button('刷新模型 · OpenAI API').count(),0,'offline profiles must not discover models');
  // Only this tab sees the synthetic online response. No provider connection,
  // model request or credentials leave the isolated offline backend.
  const reads=[];
  const mock=async route=>{
    const req=route.request(),{pathname}=new URL(req.url());
    if(pathname==='/v1/companions'&&req.method()==='GET'){
      const original=await route.fetch();
      return route.fulfill({response:original,json:{...await original.json(),offline:false}});
    }
    if(pathname.endsWith('/commands')&&req.method()==='POST'&&req.postDataJSON().action==='models'){
      const {source,revision}=req.postDataJSON().params;
      assert.ok(revision);
      reads.push(source);
      const list=source==='subscription'?{defaultModel:'sub-1',realtime:true,models:[
        {id:'sub-1',label:'Subscription One',efforts:['medium'],images:true,window:128000},
        {id:'sub-2',efforts:['low','high'],images:false}]}:
        {chatCount:2,models:[{id:'gpt-new'},{id:'gpt-6.3-astra'},{id:'gpt-live-1.2'},{id:'other-model'}]};
      return route.fulfill({json:{status:'done',result:{source,...list}}});
    }
    return route.fallback();
  };
  await page.route('**/v1/**',mock);
  await page.reload();await tab('伙伴管理');await click('模型与密钥');
  await shown(page.getByText('OpenAI API · 已获取 4 个模型',{exact:true}));
  assert.equal(await label('通话模型').locator('[value="gpt-live-1.2"]').count(),1);
  assert.equal(await label('聊天模型').locator('[value="gpt-live-1.2"]').count(),0);
  await label('聊天模型').selectOption('gpt-new');
  await label('通话服务').selectOption('subscription');
  await shown(page.getByText('OpenAI 订阅 · 已获取 2 个模型',{exact:true}));
  await label('通话模型').selectOption('sub-1');
  assert.equal(await label('通话推理强度').inputValue(),'medium');
  await label('通话辅助模型').selectOption('sub-2');
  assert.deepEqual(reads,['api','subscription']);
  await verify('03a-catalog');
  await click('搜索或输入通话模型 ID');
  await label('搜索或输入模型 ID').fill('Subscription One');
  await shown(page.getByRole('dialog').getByText('sub-1',{exact:true}));
  await click('关闭');
  await click('刷新模型 · OpenAI API');
  await shown(page.getByText('OpenAI API · 已获取 4 个模型',{exact:true}));
  assert.equal(await label('聊天模型').inputValue(),'gpt-new');
  assert.equal(await label('通话模型').inputValue(),'sub-1');
  assert.deepEqual(reads,['api','subscription','api']);
  await page.unroute('**/v1/**',mock);
  await click('放弃修改');
  await page.reload();await tab('伙伴管理');await click('模型与密钥');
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
  await checkCompanionTrash();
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
  await shown(page.locator('.call-center'));
  await shown(page.getByText('尚未安装当前形象'));
  for(const lang of ['中文','日语']){
    await click(lang);
    const voice=label(lang+'声线');
    await shown(voice);
    await shown(page.getByText('编辑'+lang+'声线',{exact:true}));
    assert.equal(await page.getByText('编辑'+(lang==='中文'?'日语':'中文')+'声线',{exact:true}).count(),0);
    assert.equal(await label('变声模型').count(),0);
    assert(await voice.locator('option:checked').textContent());
    await click('参考音');
    await shown(button('停止播放'));
    await click('停止播放');
    await shown(button('参考音'));
  }
  await verify('05-call');
  await page.getByRole('button',{name:/编辑声线/}).click();
  await shown(page.locator('.voice-editor'));
  await verify('06-voices');
  await click('关闭');
  // Simulate an online companion without signing in or placing a call.
  // All the mode checks below are read-only and use the real settings page.
  let previewMode='native',subscription=false,qqState='retry',paused=false;
  const mockCompanion=async route=>{
    const req=route.request(),{pathname}=new URL(req.url());
    if(req.method()!=='GET')return route.fallback();
    if(pathname==='/v1/companions'){
      const response=await route.fetch(),json=await response.json();
      json.offline=false;
      const c=json.companions.find(c=>c.id==='astra');
      Object.assign(c,{callSource:subscription?'subscription':'api',localAsr:false,hasOpenAI:true,qqBound:true,qqPaused:paused});
      Object.assign(c.state,{offline:false,phase:'running',running:true,apply:''});
      Object.assign(c.state.stats,{callAvailable:true,qqState});
      return route.fulfill({response,json});
    }
    if(pathname==='/v1/companions/astra/settings'){
      const response=await route.fetch(),json=await response.json();
      Object.assign(json.preferences,{callSound:previewMode,rvcPitch:0});
      json.ranges.rvcPitch={min:-24,max:24};
      return route.fulfill({response,json});
    }
    return route.fallback();
  };
  await page.route('**/v1/**',mockCompanion);
  const reopen=async name=>{await page.reload({waitUntil:'domcontentloaded'});await tab(name);};
  for(const test of ['zh','ja','native','vc','subscription']){
    subscription=test==='subscription';
    previewMode=subscription?'native':test;
    await reopen('通话中心');
    await shown(page.getByText('Live2D 形象',{exact:true}));
    const contains=async text=>(await page.getByText(text,{exact:true}).count())!==0;
    assert.equal(await contains('项目原生声线'),test==='native');
    assert.equal(await contains('原生声音微调'),test==='native');
    assert.equal(await contains('编辑中文声线'),test==='zh');
    assert.equal(await contains('编辑日语声线'),test==='ja');
    assert.equal(await contains('变调'),test==='vc');
  }
  await reopen('QQ');
  await shown(page.getByText('QQ 正在重连，通话不受影响。'));
  await shown(button('暂停 QQ'));
  await shown(button('重新扫码'));
  paused=true;qqState='paused';
  await reopen('QQ');
  await shown(button('启用 QQ'));
  await mobile(320);await verify('06c-qq-paused');
  await page.setViewportSize({width:1440,height:944});
  await page.unroute('**/v1/**',mockCompanion);
  await page.reload({waitUntil:'domcontentloaded'});
  await tab('偏好设置');
  await shown(button('自动检测'));
  const mode=page.getByRole('group',{name:'联网搜索',exact:true});
  await shown(button('按需',mode));
  assert.equal(await page.getByRole('switch',{name:'登录时启动'}).count(),0);
  assert.equal(await button('停止并退出').count(),0);
  await button('手动',mode).click();
  await shown(mode.locator('button[aria-pressed=true]').filter({hasText:'手动'}));
  assert.equal(await button('自动检测').getAttribute('aria-pressed'),'true');
  assert.equal(await label('自然连发').count(),0);
  assert.equal(await label('QQ 语音回复').count(),0);
  assert(await button('检测连接').isDisabled());
  await button('手动',page.getByRole('group',{name:'代理方式'})).click();
  await label('HTTP 或 HTTPS 代理地址').fill('127.0.0.1:17890');
  await page.getByRole('checkbox',{name:'DeepSeek API'}).check();
  await click('保存代理');
  await shown(page.getByText('已保存 · 手动代理'));
  await verify('06a-network');
  await tab('QQ');
  await shown(page.getByText('QQ 私聊',{exact:true}));
  await shown(button('绑定 QQ'));
  await shown(label('QQ 语音回复'));
  for(const name of ['主动聊天','主动联网','保持模型常驻','附带中文'])await shown(label(name));
  const toggle=page.getByRole('switch',{name:'自然连发'});
  const before=await toggle.getAttribute('aria-checked');
  await toggle.click();
  await shown(page.locator('button[role=switch][aria-label="自然连发"][aria-checked="'+(before!=='true')+'"]'));
  await shown(page.getByText(before==='true'?'尽量合成一条回复，内容太长时才分条。':'闲聊时可以分成 1–3 条发，你接话她就停。'));
  await page.reload({waitUntil:'domcontentloaded'});
  await tab('偏好设置');
  await shown(label('HTTP 或 HTTPS 代理地址'));
  assert.equal(await button('手动',mode).getAttribute('aria-pressed'),'true');
  assert.equal(await label('HTTP 或 HTTPS 代理地址').inputValue(),'http://127.0.0.1:17890');
  assert(await page.getByRole('checkbox',{name:'DeepSeek API'}).isChecked());
  await tab('QQ');
  await shown(toggle);
  assert.notEqual(await toggle.getAttribute('aria-checked'),before);
  await verify('06b-qq');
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
  for(const [name,file] of Object.entries({'概览':'home','伙伴管理':'models','通话中心':'call','偏好设置':'prefs','用量统计':'usage','QQ':'qq','B 站':'bili','本地组件':'components','已配对设备':'devices'})){
    await tab(name);
    if(name==='伙伴管理')await click('模型与密钥');
    await shown(page.locator('.content .card').first());
    await verify('mobile-'+file);
    await mobile(320);await verify('narrow-'+file);await mobile(390);
  }
  await tab('通话中心');
  await click('中文');
  await shown(label('中文声线'));
  await page.getByRole('button',{name:/编辑声线/}).click();
  await shown(page.locator('.voice-editor'));await verify('mobile-voices');
  await checkVoiceRemoval();
  await click('关闭');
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
