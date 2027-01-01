// Optional, offline browser check. Build web/manage first. Point
// DRAGONBOT_PLAYWRIGHT at a local Playwright package if it is not installed
// here. No user profile, microphone, camera, model, tunnel or QQ is needed.
import assert from 'node:assert/strict';
import {measurePlayback,repetitions} from './call-timing-fixture.mjs';
import {callFixture,until,installSyntheticDevice,first,second,question,answer} from './call-fixture.mjs';
import {existsSync,mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {basename,dirname,isAbsolute,join} from 'node:path';

const require=createRequire(import.meta.url);
const playwright=process.env.DRAGONBOT_PLAYWRIGHT;
if(playwright)assert(isAbsolute(playwright),'DRAGONBOT_PLAYWRIGHT must be absolute');
const {chromium}=require(playwright||'playwright');
const browserPath=process.env.DRAGONBOT_BROWSER||[chromium.executablePath(),...['ProgramFiles','ProgramFiles(x86)'].flatMap(key=>{
  const home=process.env[key];
  return home?[join(home,'Microsoft','Edge','Application','msedge.exe'),join(home,'Google','Chrome','Application','chrome.exe')]:[];
})].find(path=>existsSync(path));
assert(browserPath,'Install a Chromium browser for Playwright');

async function run(root){
  const timing=process.argv.includes('--timing');
  assert(!timing||!process.argv.includes('--race'),'choose --timing or --race');
  const {service,portal,observed,origins,refused,vaults,rows,syntheses}=await callFixture(root,{timing});
  let browser;
  try{
    assert.deepEqual((await service.startAll()).map(s=>s.phase),['running','running']);
    const {url}=await portal.dispatch({action:'web'});
    origins.add(new URL(url).origin);
    browser=await chromium.launch({executablePath:browserPath,headless:true,args:['--mute-audio',
      '--use-fake-device-for-media-stream','--disable-background-networking','--disable-component-update',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
    const context=await browser.newContext({serviceWorkers:'block',viewport:{width:1440,height:900}});
    context.setDefaultTimeout(12000);
    const pageErrors=[];
    context.on('page',page=>page.on('pageerror',err=>pageErrors.push(String(err.stack||err.name).replace(/#[^\s"']+/g,'#[redacted]').replace(/\b[a-f0-9]{32,}\b/gi,'[redacted]').slice(0,450))));
    await context.route('**/*',route=>{
      if(origins.has(new URL(route.request().url()).origin))return route.continue();
      refused.push('unexpected browser destination');return route.abort();
    });
    await context.addInitScript(installSyntheticDevice);
    const management=await context.newPage();
    await management.goto(url,{waitUntil:'domcontentloaded'});
    const dial=management.getByRole('button',{name:'语音通话',exact:true});
    const read=async(id,suffix)=>management.evaluate(async path=>{
      const response=await fetch(path);
      if(!response.ok)throw Error('unexpected management status '+response.status);
      return response.json();
    },'/v1/companions/'+id+'/'+suffix);
    async function exercise(id,other,remember){
      const start=observed.length;
      const prior=service.status(other).call.phase;
      assert.equal(service.status(id).call.phase,'idle');
      await dial.click();
      const link=management.getByRole('dialog').getByRole('link',{name:'打开接听页'});
      const [call]=await Promise.all([context.waitForEvent('page'),link.click()]);
      await call.locator('body[data-mode="ready"]').waitFor();
      assert.equal(await call.evaluate(()=>window.callProbe.opens),0);
      assert.equal(service.status(id).call.phase,'ready');
      assert.equal((await read(other,'settings')).call.localUrl,undefined);
      assert.deepEqual(observed.slice(start),[[id,'opening'],[id,'ready']]);
      assert(await call.locator('#remember').isChecked());
      if(!remember)await call.locator('#rememberPreference').click();
      assert.equal(await call.locator('#remember').isChecked(),remember);
      await call.locator('#start').click();
      await call.locator('body[data-mode="active"]').waitFor();
      await until(()=>service.status(id).call.phase==='active','first heartbeat');
      assert.equal(await call.evaluate(()=>window.callProbe.opens),1);
      const active=(await read(id,'settings')).call;
      assert.equal(active.phase,'active');assert.equal(active.localUrl,undefined);
      assert.equal((await read(other,'settings')).call.phase,prior);
      const race=process.argv.includes('--race');
      const played=req=>req.url().endsWith('/api/action')&&req.postDataJSON().action==='played';
      let withheld,receipts=0;
      if(timing)call.on('response',res=>{if(res.ok()&&played(res.request()))receipts++;});
      if(race)await call.route('**/api/action',route=>{
        if(!played(route.request()))return route.fallback();
        if(withheld)return route.abort();
        withheld=route; // Intentionally hold the final acknowledgement until /end.
      });
      const measure=timing&&!remember;
      const receipt=measure?null:race?call.waitForRequest(played):call.waitForResponse(res=>played(res.request()));
      if(!measure)await call.evaluate(()=>window.callProbe.speak());
      if(measure){
        const report=await measurePlayback(script=>call.evaluate(script),until,syntheses);
        assert.equal(receipts,repetitions);
        console.log(JSON.stringify({web:report}));
        await call.locator('#hangup').click();
      }else if(race){
        const playedId=(await receipt).postDataJSON().id;
        assert.ok(playedId);
        const ended=call.waitForRequest(req=>req.url().endsWith('/api/end'));
        await call.locator('#hangup').click();
        assert.equal((await ended).postDataJSON().played,playedId);
        await until(()=>service.status(id).call.phase==='ended','end before receipt');
        await withheld.abort();
      }else{
        assert.equal((await (await receipt).json()).accepted,true);
        await call.locator('#hangup').click();
      }
      await call.locator('body[data-mode="ended"]').waitFor();
      assert.equal(await call.evaluate(()=>window.callProbe.track.readyState),'ended');
      await call.close();
      await until(()=>service.status(id).call.phase==='ended'&&service.status(id).stats.turns===Number(remember),'archive');
      await dial.waitFor();
      const saved=await read(id,'memory?section=turns');
      assert.deepEqual(saved.items,remember?[{id:'1',user:question,assistant:answer}]:[]);
      const turns=Array(measure?repetitions:1).fill(['asr','reply','speech']).flat();
      assert.deepEqual(observed.slice(start),['opening','ready','connecting','active',...turns,'ended'].map(k=>[id,k]));
      await management.getByRole('button',{name:'记忆',exact:true}).click();
      await management.getByRole('button',{name:'近期对话',exact:true}).click();
      if(remember)await management.locator('.memory-row').filter({hasText:question}).filter({hasText:answer}).waitFor();
      else await management.getByText('还没有近期对话',{exact:true}).waitFor();
    }
    await exercise(first,second,true);
    assert.equal((await read(second,'memory?section=turns')).total,0);
    await management.getByRole('button',{name:'切换伙伴',exact:true}).click();
    await management.getByRole('dialog').getByRole('button',{name:rows[1].name}).click();
    await management.locator('nav').getByRole('button',{name:'通话中心',exact:true}).click();
    await exercise(second,first,false);
    assert.deepEqual(vaults.get(first).load().turns,[{user:question,assistant:answer,source:'call'}]);
    assert.deepEqual(vaults.get(second).load().turns,[]);
    assert.deepEqual(refused,[]);
    assert.deepEqual(pageErrors,[]);
    const order=process.argv.includes('--race')?'withheld playback receipt → hangup with final receipt':'played → hangup';
    console.log('PASS '+basename(browserPath)+' × 2: management → invitation → synthetic microphone → encrypted audio → mock reply → '+order+'. Memory UI and vault: one saved turn, none with retention off.');
  }finally{
    await browser?.close();
    await portal.close();
    await service.close({force:true});
  }
}

const parent=realpathSync.native(tmpdir()),root=mkdtempSync(join(parent,'dragonbot-web-call-'));
try{await run(root);}
catch(error){
  // Never print a one-time browser URL or session capability in a test log.
  console.error(String(error.stack||error).replace(/#[^\s"']+/g,'#[redacted]'));
  process.exitCode=1;
}finally{
  assert.equal(realpathSync.native(root),root);
  assert.equal(dirname(root),parent);
  assert.match(basename(root),/^dragonbot-web-call-[a-z0-9]+$/i);
  rmSync(root,{recursive:true,maxRetries:3});
}
