// Run after building apps/web. Standalone loopback-only check using a fresh
// offline host, the real pairing QR and independent desktop/mobile browsers.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash,randomBytes,X509Certificate} from 'node:crypto';
import {existsSync,mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {request} from 'node:http';
import {createServer as createHttps} from 'node:https';
import {createRequire} from 'node:module';
import {createServer as createTcp} from 'node:net';
import {tmpdir} from 'node:os';
import {basename,dirname,join,resolve} from 'node:path';
import QRCode from 'qrcode-terminal/vendor/QRCode/index.js';
import levels from 'qrcode-terminal/vendor/QRCode/QRErrorCorrectLevel.js';
import QRUtil from 'qrcode-terminal/vendor/QRCode/QRUtil.js';
import QRRSBlock from 'qrcode-terminal/vendor/QRCode/QRRSBlock.js';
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
const temp=realpathSync.native(tmpdir()),dir=mkdtempSync(join(temp,'dragonbot-phone-check-'));
const app=join(dir,'app'),root=join(dir,'profiles'),master=join(dir,'master');
const env=Object.fromEntries(Object.entries(process.env).filter(([name])=>
  /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|PROGRAMFILES.*|COMMONPROGRAMFILES.*|SYSTEMDRIVE|LANG|LC_ALL)$/i.test(name)));
Object.assign(env,{DRAGONBOT_MASTER_KEY_FILE:master,LOCALAPPDATA:dir,APPDATA:dir,USERPROFILE:dir,HOME:dir,TEMP:dir,TMP:dir,TMPDIR:dir});
const report={at:new Date().toISOString(),platform:process.platform,offline:true,checks:{},screenshots:[]};
const problems=[];
let browser,host,proxy,desktop,site;

// The TLS key never leaves memory. Only the test browser trusts this single
// public key. No certificate store, named key or machine policy is modified.
function ephemeralTLS(){
  if(process.platform==='win32'){
    const code=`
      $ErrorActionPreference='Stop'
      $key=[System.Security.Cryptography.RSACng]::new(2048)
      $req=[System.Security.Cryptography.X509Certificates.CertificateRequest]::new('CN=127.0.0.1',$key,[Security.Cryptography.HashAlgorithmName]::SHA256,[Security.Cryptography.RSASignaturePadding]::Pkcs1)
      $san=[System.Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new()
      $san.AddIpAddress([Net.IPAddress]::Loopback)
      $req.CertificateExtensions.Add($san.Build())
      $now=[DateTimeOffset]::UtcNow
      $cert=$req.CreateSelfSigned($now.AddMinutes(-1),$now.AddMinutes(8))
      try {
        [Console]::WriteLine([Convert]::ToBase64String($cert.RawData))
        [Console]::Write([Convert]::ToBase64String($cert.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Pfx,'fixture')))
      } finally { $cert.Dispose();$key.Dispose() }
    `;
    const exe=join(env.SystemRoot||env.SYSTEMROOT,'System32','WindowsPowerShell','v1.0','powershell.exe');
    const run=spawnSync(exe,['-NoProfile','-NonInteractive','-Command',code],
      {cwd:dir,env,encoding:'utf8',windowsHide:true,timeout:15000});
    assert.equal(run.status,0,'Could not create the temporary loopback certificate');
    const [der,pfx]=run.stdout.trim().split(/\r?\n/);
    return {cert:Buffer.from(der,'base64'),options:{pfx:Buffer.from(pfx,'base64'),passphrase:'fixture'}};
  }
  const run=spawnSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=127.0.0.1',
    '-addext','subjectAltName=IP:127.0.0.1','-keyout','-','-out','-'],{cwd:dir,env,encoding:'utf8',timeout:15000});
  assert.equal(run.status,0,'OpenSSL is required for this standalone check');
  const cert=run.stdout.match(/-----BEGIN CERTIFICATE-----[^-]*-----END CERTIFICATE-----/)[0];
  return {cert,options:{cert,key:run.stdout.replace(cert,'')}};
}
const listen=server=>new Promise((ok,fail)=>{
  server.once('error',fail);
  server.listen(0,'127.0.0.1',()=>{server.off('error',fail);ok(server.address().port);});
});
const close=server=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections?.();});
async function startProxy(options){
  let live=false;
  const socket=createTcp(),port=await listen(socket);
  await close(socket);
  proxy=createHttps(options,(req,res)=>{
    if(!live||req.socket.remoteAddress!=='127.0.0.1'||req.headers.host!==site.host||!req.url.startsWith('/')){
      res.writeHead(503);res.end();return;
    }
    const upstream=request({host:'127.0.0.1',port,path:req.url,method:req.method,agent:false,
      headers:{...req.headers,host:site.host,'x-forwarded-proto':'https'}},incoming=>{
      res.writeHead(incoming.statusCode,incoming.headers);
      incoming.on('error',()=>res.destroy());
      incoming.pipe(res);
    });
    upstream.on('error',()=>{if(!res.headersSent)res.writeHead(503);res.end();});
    res.on('close',()=>upstream.destroy());
    req.pipe(upstream);
  });
  site=new URL('https://127.0.0.1:'+await listen(proxy));
  const state=await host.dispatch({action:'remote-on',confirm:true,origin:site.origin,port});
  assert.equal(state.listener,'http://127.0.0.1:'+port);
  live=true;
  return ()=>{live=false;};
}

// Read only a pristine, byte-mode SVG from the test page. Check it by
// regenerating the entire matrix, including the error-correction modules.
async function scan(svg){
  const image=await svg.evaluate(el=>{
    const n=el.viewBox.baseVal.width-8,rows=Array.from({length:n},()=>Array(n).fill(false));
    for(const [,x,y] of el.querySelector('path').getAttribute('d').matchAll(/M(\d+) (\d+)h1v1h-1z/g))rows[y][x]=true;
    return rows;
  });
  const n=image.length,version=(n-17)/4;
  assert(Number.isInteger(version)&&version>=1&&version<10);
  const layout=new QRCode(version,levels.M);
  layout.mapData=()=>{}; // Get just the finder, alignment and format modules.
  let mask=0;
  for(;mask<8;mask++){
    layout.makeImpl(false,mask);
    if(layout.modules.every((row,y)=>row.every((bit,x)=>bit===null||bit===image[y][x])))break;
  }
  assert(mask<8);
  let bits='',up=true;
  for(let right=n-1;right>0;right-=2,up=!up){
    if(right===6)right--;
    for(let i=0;i<n;i++){
      const y=up?n-1-i:i;
      for(const x of [right,right-1])if(layout.modules[y][x]===null)bits+=Number(image[y][x]!==QRUtil.getMask(mask,y,x));
    }
  }
  const blocks=QRRSBlock.getRSBlocks(version,levels.M).map(({dataCount})=>Array(dataCount));
  let cursor=0;
  for(let col=0;col<Math.max(...blocks.map(b=>b.length));col++)
    for(const block of blocks)if(col<block.length){block[col]=bits.slice(cursor,cursor+8);cursor+=8;}
  const data=blocks.flat().join('');
  assert.equal(data.slice(0,4),'0100');
  const length=parseInt(data.slice(4,12),2);
  const value=Buffer.from(Array.from({length},(_,i)=>parseInt(data.slice(12+8*i,20+8*i),2))).toString('ascii');
  const expected=new QRCode(-1,levels.M);
  expected.addData(value);expected.make();
  assert(JSON.stringify(expected.modules)===JSON.stringify(image),'Pairing QR did not round-trip');
  assert(value.startsWith(site.origin+'/#')&&/^[\w-]{43}$/.test(value.split('#')[1]));
  return value;
}

const button=(p,name)=>p.getByRole('button',{name,exact:true});
const label=(p,name)=>p.getByLabel(name,{exact:true});
const shown=loc=>loc.waitFor({state:'visible'});
const click=(p,name)=>button(p,name).click();
async function tab(p,name){
  if(await button(p,'菜单').isVisible())await click(p,'菜单');
  await click(p.locator('nav'),name);
}
async function pageFor(origin,phone=true){
  const p=await browser.newPage({locale:'zh-CN',serviceWorkers:'block',isMobile:phone,hasTouch:phone,
    viewport:phone?{width:390,height:844}:{width:1440,height:944}});
  p.setDefaultTimeout(14000);
  p.on('pageerror',()=>problems.push('script'));
  p.on('console',m=>{if(/content security policy/i.test(m.text()))problems.push('CSP');});
  await p.context().route('**/*',route=>{
    const u=new URL(route.request().url());
    if(u.origin===origin)return route.continue();
    problems.push('unexpected origin');return route.abort();
  });
  return p;
}
async function capture(p,name){
  await p.evaluate(()=>document.fonts.ready);
  assert(await p.evaluate(()=>[...document.querySelectorAll('body,main,.content,.card,.model-row,.memory-actions,dialog[open]')]
    .every(el=>!el.clientWidth||el.scrollWidth<=el.clientWidth+1)),name+' has horizontal overflow');
  if(out){
    await p.screenshot({path:join(out,name+'.png'),animations:'disabled'});
    report.screenshots.push(name+'.png');
  }
}
async function check(p,key,path,status,method='GET',body){
  const result=await p.evaluate(async({path,method,body})=>{
    const headers={};
    if(method!=='GET'){
      headers['Content-Type']='application/json';
      headers['X-CSRF-Token']=(await (await fetch('/v1/session')).json()).csrf;
      headers['If-Match']=(await fetch('/v1/companions/astra')).headers.get('etag');
      if(body.action)body.requestId=crypto.randomUUID();
    }
    const r=await fetch(path,{method,headers,body:JSON.stringify(body),signal:AbortSignal.timeout(6000)});
    return {status:r.status,error:(await r.json()).error};
  },{path,method,body});
  assert.equal(result.status,status,key);
  if(status===403)assert.equal(result.error,key.startsWith('pending')?'pending':'forbidden',key);
  report.checks[key]=result.status;
}
async function pair(name,edit){
  await click(desktop,'配对手机');
  const qr=desktop.locator('dialog[open] svg.qr');
  await shown(qr);
  const url=await scan(qr);
  const p=await pageFor(site.origin);
  await p.goto(url,{waitUntil:'domcontentloaded'});
  await shown(p.getByText('等待电脑确认',{exact:true}));
  assert(p.url()===site.href,'Pairing code left in the address bar');
  const cookies=await p.context().cookies();
  assert(cookies.length===1&&cookies[0].name.startsWith('__Host-')&&cookies[0].secure&&cookies[0].httpOnly&&cookies[0].sameSite==='Strict');
  const replay=await p.evaluate(async token=>(await fetch('/v1/session',{method:'POST',
    headers:{'Content-Type':'application/json'},body:JSON.stringify({token})})).status,new URL(url).hash.slice(1));
  assert.equal(replay,401);
  report.checks.usedQR=replay;
  await check(p,'pendingRoster','/v1/companions',403);
  await check(p,'pendingEvents','/v1/events',403);
  const review=desktop.getByRole('dialog',{name:'确认手机权限'});
  await shown(review);
  assert((await p.locator('.code').innerText())===(await review.locator('.code').innerText()),'Pairing numbers differ');
  const toggle=label=>review.getByRole('switch',{name:label,exact:true});
  await label(review,'设备名称').fill(name);
  assert(await toggle('允许查看Astra').isChecked());
  assert(!await toggle('允许查看大肥鱼').isChecked());
  for(const permission of ['修改资料和偏好','查看和编辑记忆','发起手机通话'])assert(!await toggle('Astra'+permission).isChecked());
  if(edit){
    await toggle('Astra修改资料和偏好').click();
    await toggle('Astra查看和编辑记忆').click();
  }else{
    await toggle('允许查看Astra').click();
    await toggle('允许查看大肥鱼').click();
  }
  await click(review,'确认配对');
  await shown(p.locator('.welcome'));
  const allowed=edit?'Astra':'大肥鱼';
  assert.equal(await p.locator('h1').innerText(),allowed);
  assert.deepEqual(await p.evaluate(async()=>((await (await fetch('/v1/companions')).json()).companions.map(c=>c.name))),[allowed]);
  await click(p,'菜单');
  await click(p,'切换伙伴');
  assert.deepEqual(await p.locator('dialog[open] .pick').allInnerTexts(),[allowed]);
  await click(p.locator('dialog[open]'),'关闭');
  report.checks[edit?'editCompanion':'readOnlyCompanion']=allowed;
  return p;
}

try{
  mkdirSync(join(app,'local'),{recursive:true});
  writeFileSync(master,randomBytes(32),{mode:0o600});
  const {cert,options}=ephemeralTLS();
  const spki=new X509Certificate(cert).publicKey.export({format:'der',type:'spki'});
  host=await startHost({root,app,env,online:false,extend:api=>createPortal(api)});
  assert(host.offline);
  const {url}=await host.dispatch({action:'web'});
  const origin=new URL(url).origin;
  const deactivate=await startProxy(options);
  // Edge uses LOCALAPPDATA to distinguish Playwright's private --user-data-dir
  // from the machine's default browser directory.
  const browserEnv={...env};
  if(process.platform==='win32')for(const key of ['LOCALAPPDATA','APPDATA','USERPROFILE','USERNAME','USERDOMAIN','ProgramData','COMPUTERNAME'])
    if(process.env[key])browserEnv[key]=process.env[key];
  browser=await chromium.launch({executablePath,env:browserEnv,headless:true,args:[
    '--disable-background-networking','--disable-component-update','--disable-sync','--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--ignore-certificate-errors-spki-list='+createHash('sha256').update(spki).digest('base64')
  ]});
  report.browser=basename(executablePath||'chromium')+' '+browser.version();
  desktop=await pageFor(origin,false);
  await desktop.goto(url,{waitUntil:'domcontentloaded'});
  await shown(desktop.locator('.welcome'));
  const anonymous=await pageFor(site.origin);
  await anonymous.goto(site.href,{waitUntil:'domcontentloaded'});
  await shown(anonymous.getByText('请重新登录'));
  await check(anonymous,'anonymousRoster','/v1/companions',401);
  await check(anonymous,'anonymousMemory','/v1/companions/astra/memory',401);
  await anonymous.close();

  const secret='synthetic-'+randomBytes(16).toString('hex');
  const note='周六和小龙一起去海边看日落。',updated='改到周日去海边看日落，记得带相机。';
  const newest='周日五点海边见，顺路去买冰淇淋。',unsaved='手机里还没保存的约定。';
  await tab(desktop,'伙伴管理');
  await click(desktop,'模型与密钥');
  await click(desktop,'填写密钥');
  await label(desktop,'API Key').fill(secret);
  await click(desktop,'确认并保存');
  await shown(button(desktop,'更换密钥'));
  await tab(desktop,'记忆');
  await click(desktop,'添加记忆');
  await label(desktop,'内容').fill(note);
  await click(desktop,'保存');
  await shown(desktop.locator('.memory-row').getByText(note));
  await tab(desktop,'已配对设备');
  const phone=await pair('手机甲',true);
  const whale=host.status().companions.find(c=>c.name==='大肥鱼').id;
  await capture(phone,'01-astra');
  await tab(phone,'记忆');
  await shown(phone.locator('.memory-row').getByText(note));
  assert.equal(await phone.getByText(/^(导出|导入)$/).count(),0);
  await click(phone,'编辑');
  await label(phone,'内容').fill(updated);
  await click(phone,'保存');
  await shown(phone.locator('.memory-row').getByText(updated));
  await tab(desktop,'记忆');
  await shown(desktop.locator('.memory-row').getByText(updated));
  assert.equal(await desktop.locator('.memory-row').count(),1);
  report.checks.phoneMemoryEdit=true;
  await capture(phone,'02-memory');
  await click(phone,'编辑');
  await label(phone,'内容').fill(unsaved);
  await click(desktop,'编辑');
  await label(desktop,'内容').fill(newest);
  await click(desktop,'保存');
  await shown(desktop.locator('.memory-row').getByText(newest));
  await click(phone,'保存');
  await shown(phone.locator('dialog[open] .toast.err'));
  assert.equal(await label(phone,'内容').inputValue(),unsaved);
  await click(phone.locator('dialog[open]'),'关闭');
  await shown(phone.locator('.memory-row').getByText(newest));
  report.checks.staleMemoryRetained=true;
  await check(phone,'otherProfile','/v1/companions/'+whale,403);
  await check(phone,'otherMemory','/v1/companions/'+whale+'/memory',403);
  await check(phone,'devices','/v1/devices',403);
  await check(phone,'modelConnection','/v1/model-connection',403);
  await check(phone,'credentials','/v1/companions/astra/credential',403,'PUT',{provider:'openai',value:'synthetic-denied',confirm:true});
  await check(phone,'providerSwitch','/v1/companions/astra',403,'PATCH',{chatSource:'custom'});
  await check(phone,'catalog','/v1/companions/astra/commands',403,'POST',{action:'models',params:{source:'subscription'}});
  await check(phone,'memoryExport','/v1/companions/astra/commands',403,'POST',{action:'memory',params:{action:'export'}});
  const fields=await phone.evaluate(async()=>await (await fetch('/v1/companions/astra')).json());
  assert(!JSON.stringify(fields).includes(secret));
  for(const k of ['endpoint','useEnv','useDeepLocal','hasOpenAI','hasCustom','hasDeepSeek','customProtocol','connection']){
    assert(!Object.hasOwn(fields,k)&&!Object.hasOwn(fields.profile,k));
  }
  await tab(phone,'伙伴管理');
  await click(phone,'模型与密钥');
  assert.equal(await phone.getByText(/服务凭据与连接|填写密钥|更换密钥|获取模型|上下文与密钥来源/).count(),0);
  assert(!(await phone.locator('body').innerText()).includes(secret));
  await capture(phone,'03-models');
  console.log('Paired from the desktop QR. Only authorized companion, memory and model fields are visible.');

  const stale='手机里还没保存的问候',latest='电脑刚刚写下的问候';
  await click(phone,'角色资料');
  await label(phone,'问候语').fill(stale);
  await tab(desktop,'伙伴管理');
  await click(desktop,'角色资料');
  await label(desktop,'问候语').fill(latest);
  await click(desktop,'保存并应用');
  await shown(button(phone,'核对最新资料'));
  const saved=phone.waitForResponse(res=>res.request().method()==='PATCH'&&new URL(res.url()).pathname==='/v1/companions/astra');
  await click(phone,'保存并应用');
  assert.equal((await saved).status(),412);
  await shown(phone.locator('.toast.err'));
  assert.equal(await label(phone,'问候语').inputValue(),stale);
  assert.equal(await phone.evaluate(async()=>(await (await fetch('/v1/companions/astra')).json()).profile.greeting),latest);
  report.checks.staleEdit=412;
  await button(phone,'核对最新资料').evaluate(el=>el.scrollIntoView({block:'center'}));
  await capture(phone,'04-conflict');
  await click(phone,'放弃修改');
  await tab(phone,'记忆');
  await shown(phone.locator('.memory-row').getByText(newest));
  await tab(desktop,'已配对设备');
  await click(desktop,'撤销');
  await shown(phone.getByText('请重新登录'));
  assert(!(await phone.locator('body').innerText()).includes(newest));
  await check(phone,'revokedMemory','/v1/companions/astra/memory',401);
  await capture(phone,'05-revoked');
  console.log('Stale PATCH rejected. The unsaved copy survived, then the revoked phone returned to login.');
  const read=await pair('手机乙',false);
  await capture(read,'06-whale');
  await check(read,'readOnlyMemory','/v1/companions/'+whale+'/memory',403);
  await check(read,'readOnlyOther','/v1/companions/astra',403);
  await check(phone,'revokedAgain','/v1/companions',401);
  await click(read,'菜单');
  assert.deepEqual(await read.locator('nav button').allInnerTexts(),['概览','用量统计']);
  await click(read,'收起');
  assert.equal((await host.dispatch({action:'remote-off'})).enabled,false);
  deactivate();
  await shown(read.getByText('请重新登录'));
  assert.equal(await read.locator('.welcome').count(),0);
  assert.equal(await read.evaluate(async()=>(await fetch('/v1/companions')).status),503);
  await check(desktop,'desktopStillAuthorized','/v1/companions',200);
  assert.deepEqual(problems,[]);
  Object.assign(report.checks,{phoneOff:true,otherOrigins:0,clientErrors:0});
}finally{
  try{await browser?.close();}
  finally{
    try{if(proxy)await close(proxy);await host?.stop({force:true});}
    finally{
      assert.equal(realpathSync.native(dir),dir);
      assert.equal(dirname(dir),temp);
      assert.match(basename(dir),/^dragonbot-phone-check-/);
      rmSync(dir,{recursive:true,maxRetries:4});
    }
  }
}
if(out)writeFileSync(join(out,'results.json'),JSON.stringify(report,null,2)+'\n');
console.log('Both independent mobile sessions isolated. Remote shutdown signed the phone out and left desktop management available.');
