import test from 'node:test';
import assert from 'node:assert/strict';
import {appendFileSync,existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename,join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {download,sha256} from '../../scripts/setup/files.mjs';
import {packageFiles,preparePackages} from '../../scripts/setup/pypi.mjs';
import {candidates,depot,sourceMode} from '../../scripts/setup/sources.mjs';
import {pythonRequirements} from '../../scripts/setup/tts.mjs';

const read=name=>readFileSync(new URL('../../scripts/setup/'+name,import.meta.url),'utf8');
const files=JSON.parse(read('pypi-files.json'));
const site=url=>new URL(url).host;
const aliyun='mirrors.aliyun.com',tuna='mirrors.tuna.tsinghua.edu.cn',upstream='files.pythonhosted.org';
function scratch(t,source='cn'){
  const root=mkdtempSync(join(tmpdir(),'配音 依赖-'));
  const old=process.env.DRAGONBOT_SOURCE;
  process.env.DRAGONBOT_SOURCE=source;
  t.after(()=>{
    if(old===undefined)delete process.env.DRAGONBOT_SOURCE;
    else process.env.DRAGONBOT_SOURCE=old;
    rmSync(root,{recursive:true,force:true,maxRetries:3});
  });
  return root;
}
test('源码默认国内镜像优先，离线标记与显式选源优先于默认值',t=>{
  scratch(t,'');
  assert.equal(sourceMode(),existsSync(join(depot,'bundle.json'))?'offline':'cn');
  assert.equal(sourceMode('official'),'official');
  assert.equal(sourceMode('auto'),'auto');
  const script=readFileSync(new URL('../../scripts/setup.ps1',import.meta.url),'utf8');
  assert.match(script,/bundle\.json.*\{'offline'\}else\{'cn'\}/);
});
test('三套引擎锁和构建依赖逐一对应到同一份 PyPI 文件表，不修改校验值',async t=>{
  const root=scratch(t),all=new Map();
  const normalize=s=>s.toLowerCase().replace(/[-_.]+/g,'-');
  for(const lang of ['ja','breeze']){
    const main=read('requirements-'+lang+'.txt').trim().split(/\r?\n/).filter(s=>s.includes('=='));
    const plan=await pythonRequirements(main.join('\n'),root,false);
    const pins=packageFiles(plan,root);
    assert.equal(pins.length,main.length+(plan.buildOptions.length?1:0));
    for(const {url,name,file,hash,size} of pins){
      assert.ok([...main,...plan.build.split('\n')].includes(name+' --hash=sha256:'+hash));
      assert.ok(normalize(basename(file)).startsWith(normalize(name.replace('==','-'))));
      assert.equal(size,files[name][0]);
      assert.deepEqual(candidates(url,'cn').map(site),[aliyun,tuna,upstream]);
      if(all.has(name))assert.equal(all.get(name),hash);
      all.set(name,hash);
    }
  }
  assert.deepEqual([...all.keys()].sort(),Object.keys(files).sort());
  const hash=' --hash=sha256:'+sha256('test');
  for(const main of ['unknown==1.0'+hash,'thing @ https://example.invalid/bad.whl'+hash,'wheel==0.45.1'])
    assert.throws(()=>packageFiles({main,buildOptions:[]},root),/清单|锁定/);
});

// Use synthetic bodies with the same sizes as the selected files. No test
// reaches a live mirror or runs code from a downloaded wheel.
function fakePlan(){
  const names=Object.keys(files).filter(name=>files[name][0]>=200000&&files[name][0]<=350000).slice(0,9);
  names.push(...Object.keys(files).filter(name=>files[name][0]>=2000000&&files[name][0]<3000000).slice(0,2));
  return {main:names.map(name=>name+' --hash=sha256:'+sha256(Buffer.alloc(files[name][0]))).join('\n'),buildOptions:[]};
}
test('国内镜像够快时不访问官方源，至多六路并发，重复运行复用缓存且拒绝损坏文件',async t=>{
  const root=scratch(t),plan=fakePlan(),pins=packageFiles(plan,root),calls=[];
  let active=0,peak=0;
  await preparePackages(plan,root,async(url,file,size)=>{
    calls.push(site(url));peak=Math.max(peak,++active);
    await delay(5);
    writeFileSync(file,Buffer.alloc(size));active--;
  });
  assert.equal(calls.length,pins.length);
  assert.equal(peak,6);
  assert.deepEqual([...new Set(calls)],[aliyun,tuna]);
  const never=()=>assert.fail('不得联网');
  await preparePackages(plan,root,never);
  writeFileSync(pins[0].file,'corrupt');
  await assert.rejects(preparePackages(plan,root,never),/校验失败/);
  assert.equal(readFileSync(pins[0].file,'utf8'),'corrupt');
});
test('国内镜像慢时用实际文件比较速度，官方最快就优先分配后续任务',async t=>{
  const root=scratch(t),plan=fakePlan(),calls=[];
  await preparePackages(plan,root,async(url,file,size)=>{
    calls.push(site(url));
    if(site(url)!==upstream)await delay(1200);
    writeFileSync(file,Buffer.alloc(size));
  });
  assert.deepEqual(calls.slice(0,2),[aliyun,tuna]);
  assert.ok(calls.slice(2).length>1&&calls.slice(2).every(host=>host===upstream));
  assert.equal(calls.length,packageFiles(plan,root).length);
});
test('仅官方源不接触镜像，离线不探测',async t=>{
  const root=scratch(t,'official'),plan=fakePlan();
  await preparePackages(plan,root,async(url,file,size,canSwitch)=>{
    assert.equal(site(url),upstream);
    assert.equal(canSwitch,false);
    writeFileSync(file,Buffer.alloc(size));
  });
  process.env.DRAGONBOT_SOURCE='offline';
  await preparePackages(plan,join(root,'offline'),()=>assert.fail('不得联网'));
  assert.equal(existsSync(join(root,'offline')),false);
});
test('整批中断时等在途文件落盘，重跑只续传未完成的文件',async t=>{
  const root=scratch(t,'official'),plan=fakePlan();
  const pins=packageFiles(plan,root);
  let interrupted,inFlight=0;
  await assert.rejects(preparePackages(plan,root,async(_url,file,size)=>{
    if(!interrupted){
      interrupted=file;
      writeFileSync(file,Buffer.alloc(700));
      throw Object.assign(Error('interrupted'),{exitCode:28});
    }
    inFlight++;
    await delay(10);
    writeFileSync(file,Buffer.alloc(size));
    inFlight--;
  }),/interrupted/);
  assert.equal(inFlight,0);
  assert.equal(readFileSync(interrupted).length,700);
  const done=pins.filter(p=>existsSync(p.file));
  assert.ok(done.length>0&&done.length<pins.length);
  let requests=0;
  await preparePackages(plan,root,async(_url,file,size)=>{
    requests++;
    if(file===interrupted)appendFileSync(file,Buffer.alloc(size-700));
    else writeFileSync(file,Buffer.alloc(size));
  });
  assert.equal(requests,pins.length-done.length);
  assert.equal(existsSync(interrupted),false);
  assert.ok(pins.every(p=>existsSync(p.file)));
});
test('慢源保留已下载部分，其他线路都不通时只放宽一次低速限制',async t=>{
  const file=join(scratch(t),'pkg.whl'),url='https://files.pythonhosted.org/packages/test.whl';
  const calls=[];
  await download({url,file,hash:sha256('data'),size:4},(address,part,_,canSwitch)=>{
    calls.push([site(address),canSwitch]);
    if(calls.length===1){
      writeFileSync(part,'da');
      throw Object.assign(Error('slow'),{exitCode:28});
    }
    assert.equal(readFileSync(part,'utf8'),'da');
    if(canSwitch)throw Object.assign(Error('unavailable'),{exitCode:7});
    appendFileSync(part,'ta');
  },()=>candidates(url,'cn'));
  assert.deepEqual(calls,[[aliyun,true],[tuna,true],[upstream,true],[aliyun,false]]);
  assert.equal(readFileSync(file,'utf8'),'data');
});
