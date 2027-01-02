import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync,spawnSync} from 'node:child_process';
import {existsSync,linkSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {basename,dirname,join} from 'node:path';
import {tmpdir} from 'node:os';
import {zipSync} from 'fflate';
import {update,main} from '../../scripts/update.mjs';
import {github,channel,newer,development} from '../../scripts/update/github.mjs';
import {commands} from '../../scripts/update/git.mjs';
import {applyArchive,installation,planArchive,rememberSource,trustedTree,unpack,workspace} from '../../scripts/update/archive.mjs';
import {prepareBuild} from '../../scripts/update/build.mjs';
import {claimInstallation} from '../../platform/runtime/install-lock.mjs';

const sha='a'.repeat(40),other='b'.repeat(40),dev='3.0.0-dev',list='scripts/source-files.json';
const stub={approve:async()=>true,log:()=>{},prepare:async()=>[]};
function temp(t){
  const root=mkdtempSync(join(tmpdir(),'DragonBot 更新 [测试] '));
  t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:3}));
  return root;
}
function put(root,name,data){
  const file=join(root,name);
  mkdirSync(dirname(file),{recursive:true});writeFileSync(file,data);
}
const write=(root,files)=>{for(const [name,data] of Object.entries(files))put(root,name,data);};
const read=(root,name)=>readFileSync(join(root,name),'utf8');
function fixture(label,version=dev,extra={}){
  const files={
    'package.json':JSON.stringify({name:'dragonbot',version}),'package-lock.json':'{}',
    '启动 DragonBot.cmd':'start\n','安装环境.cmd':'setup','更新 DragonBot.cmd':'update',
    'apps/desktop/main.mjs':'UI','apps/web/build.mjs':'build','apps/server/host.mjs':label,
    'scripts/setup.mjs':'setup','scripts/start.ps1':'start','scripts/update.mjs':'run',
    'scripts/update/archive.mjs':'zip','scripts/update/github.mjs':'api','scripts/update/git.mjs':'git',
    '.gitignore':'/local/\n/.dragonbot-update-*/\n/apps/web/dist/\n',...extra
  };
  files[list]=JSON.stringify([...Object.keys(files),list]);
  return files;
}
const pack=files=>zipSync(Object.fromEntries(Object.entries(files).map(([name,data])=>['zip-root/'+name,Buffer.from(data)])));
const tree=files=>Object.entries(files).map(([path,data])=>({
  type:'blob',mode:'100644',path,sha:createHash('sha1').update('blob '+Buffer.byteLength(data)+'\0').update(data).digest('hex')
}));
const api=(files,id=sha,version)=>({
  latest:async()=>({sha:id,version,ref:'refs/heads/'+development}),
  source:async hash=>{assert.equal(hash,id);return pack(files);},
  tree:async hash=>{assert.equal(hash,id);return tree(files);}
});
const same=(root,files)=>{
  for(const [name,value] of Object.entries(files))assert.equal(read(root,name),value,name);
  assert(!readdirSync(root).some(name=>name.startsWith('.dragonbot-update-')));
};

test('development follows only dev/3.0, stable follows 3.x releases including annotated tags',async()=>{
  assert.equal(channel(dev),'dev');assert.equal(channel('3.0.0'),'release');
  assert.equal(newer('3.2.10','3.10.0'),true);
  for(const bad of ['2.3.0','v3.1','4.0.0-dev','3.0.0-beta','3.0.0-beta-dev','','03.0.0'])assert.throws(()=>channel(bad));
  const calls=[];
  const client=github(async(url,opts)=>{
    calls.push(url.pathname.split('dragonbot/')[1]);
    assert.equal(opts.redirect,'manual');assert(!opts.headers.Authorization);
    return Response.json(url.pathname.endsWith('latest')?{tag_name:'v3.1.0'}:url.pathname.includes('ref/tags/')?
      {object:{type:'tag',sha:other}}:{object:{type:'commit',sha}});
  });
  assert.deepEqual(await client.latest(dev),{sha,ref:'refs/heads/dev/3.0'});
  assert.equal((await client.latest('3.0.0')).version,'3.1.0');
  assert.deepEqual(calls,['git/ref/heads/dev/3.0','releases/latest','git/ref/tags/v3.1.0','git/tags/'+other]);
  for(const release of [{tag_name:'v2.3.0'},{tag_name:'v3.0.0'},{tag_name:'v3.2.0',draft:true},{tag_name:'v3.2.0',prerelease:true}])
    assert.equal(await github(async()=>Response.json(release)).latest('3.0.0'),null);
  await assert.rejects(main(['--yes','--check']));
  await assert.rejects(main(['--json']));
});

test('version checks reject redirects outside GitHub, partial inventories and untrusted revisions',async()=>{
  for(const location of ['https://other.test/','http://codeload.github.com/x','https://a@api.github.com/x']){
    const remote=github(async()=>Response.redirect(location,302));
    await assert.rejects(remote.source(sha),/地址/);
  }
  await assert.rejects(github(async()=>Response.json({tree:[],truncated:true})).tree(sha),/不完整/);
  await assert.rejects(github(async()=>new Response('',{status:429})).latest(dev),{code:'rateLimit'});
  await assert.rejects(github(async()=>Response.json({object:{type:'commit',sha:'main'}})).latest(dev),/提交编号/);
});

test('read-only checks, current source and cancelled updates do not download or edit a ZIP installation',async t=>{
  const root=temp(t),old=fixture('old'),after=fixture('new');write(root,old);
  for(const [files,check,result] of [[old,true,'current'],[after,true,'available'],[after,false,'cancelled']]){
    const actual=await update(root,{...stub,check,client:{...api(files),source:assert.fail},prepare:assert.fail,
      approve:check?assert.fail:async()=>false});
    assert.equal(actual.result,result);same(root,old);assert(!existsSync(join(root,'local')));
  }
});

test('ZIP update installs only verified changes and preserves unrelated settings, runtime and private data',async t=>{
  const root=temp(t),before=fixture('before',dev,{'apps/desktop/old.mjs':'old'}),after=fixture('after',dev,{'apps/desktop/new.mjs':'new'});
  const own={'local/desktop-profile.json':'mine','local/config.json':'key','node_modules/extra.txt':'keep','local/avatar/user.bin':'model',
    'local/prompts/人格设定.md':'personal','custom.txt':'hello','用户数据/book.dpapi':'vault','.github/workflows/test.yml':'private'};
  write(root,{...before,...own});
  const client=api({...after,'.github/workflows/test.yml':'CI'});
  assert.equal((await update(root,{...stub,client})).result,'updated');
  assert(!existsSync(join(root,'apps/desktop/old.mjs')));
  const saved=readdirSync(join(root,'local/update-backups'))[0];
  assert.equal(read(root,'local/update-backups/'+saved+'/apps/server/host.mjs'),'before');
  same(root,{...own,...after});
  assert.equal(installation(root).revision,sha);
  assert.equal((await update(root,{...stub,client:{...client,tree:assert.fail,source:assert.fail}})).result,'current');
  put(root,'apps/server/host.mjs','user edit');
  await assert.rejects(update(root,{...stub,client:api(fixture('another'),other)}),/本机文件/);
  assert.equal(read(root,'apps/server/host.mjs'),'user edit');
});

test('setup baseline protects local edits on first update, repeated setup cannot bless them',async t=>{
  const root=temp(t),before=fixture('before');write(root,before);
  rememberSource(root);put(root,'apps/server/host.mjs','personal');rememberSource(root);
  await assert.rejects(update(root,{...stub,client:api(fixture('after')),prepare:assert.fail}),/本机文件/);
  assert.equal(read(root,'apps/server/host.mjs'),'personal');
  assert.equal(installation(root).revision,null);
});

test('hash mismatch, cross-channel package, unsafe path, duplicate and link are rejected before any build',async t=>{
  const root=temp(t),before=fixture('before'),after=fixture('after');write(root,before);
  const run=client=>assert.rejects(update(root,{...stub,client,prepare:assert.fail}),/不符|无效|不允许|不一致|重复/);
  await run({...api(after),source:async()=>pack({...after,'scripts/start.ps1':'modified'})});
  await run(api(fixture('stable','3.0.0')));
  for(const name of ['local/config.json','apps/../bad.mjs','scripts/CON.js','apps/web/dist/app.js','.git/foo','apps/desktop/MAIN.mjs'])
    await run(api(fixture('bad',dev,{[name]:'bad'})));
  const rows=tree(after);rows[2].mode='120000';assert.throws(()=>trustedTree(rows));
  linkSync(join(root,'apps/server/host.mjs'),join(root,'mine'));
  await assert.rejects(update(root,{...stub,client:api(after)}),/链接/);
  same(root,before);
});

test('stable locks the package version and accepts only matching release contents',async t=>{
  const root=temp(t);write(root,fixture('before','3.0.0'));
  await assert.rejects(update(root,{...stub,client:api(fixture('after','3.1.1'),sha,'3.1.0')}),/版本/);
  assert.equal((await update(root,{...stub,client:api(fixture('after','3.1.0'),other,'3.1.0')})).result,'updated');
  assert.equal(installation(root).version,'3.1.0');
});

test('busy installations allow checking, block installs and unlock after the last profile stops',async t=>{
  const root=temp(t);write(root,fixture('old'));
  const release=claimInstallation(root),second=claimInstallation(root);
  const opts={...stub,client:api(fixture('new'))};
  try{
    assert.equal((await update(root,{...opts,check:true})).result,'available');
    await assert.rejects(update(root,opts),{code:'installBusy'});release();
    await assert.rejects(update(root,opts),{code:'installBusy'});
  }finally{release();second();}
  const unlock=claimInstallation(root,true);
  try{
    assert.throws(()=>claimInstallation(root),{code:'installBusy'});
    assert.throws(()=>claimInstallation(root,true),{code:'installBusy'});
  }finally{unlock();}
  assert.equal((await update(root,opts)).result,'updated');
});

test('failed build and final readback restore source, receipt and Web bundle together',async t=>{
  const root=temp(t),before=fixture('before'),client=api(fixture('new'));
  write(root,{...before,'apps/web/dist/app.js':'previous'});
  rememberSource(root);
  const record=read(root,'local/github-source.json');
  await assert.rejects(update(root,{...stub,client,prepare:async()=>{throw Error('esbuild');}}),/esbuild/);
  await assert.rejects(update(root,{...stub,client,prepare:async(_r,_f,w)=>{
    put(w.stage,'fresh/app.js','new');
    return [{name:'apps/web/dist',incoming:join(w.stage,'fresh'),backup:join(w.stage,'old'),dir:true}];
  },verify:()=>{
    assert.equal(read(root,'apps/web/dist/app.js'),'new');
    assert.equal(read(root,'apps/server/host.mjs'),'new');
    throw Error('failed sanity check');
  }}),/已恢复/);
  same(root,{...before,'apps/web/dist/app.js':'previous','local/github-source.json':record});
});

test('a local edit made during download is rechecked at publication time',t=>{
  const root=temp(t),before=fixture('before'),next=fixture('new');
  write(root,before);const current=installation(root);
  const plan=planArchive(root,current,unpack(pack(next),trustedTree(tree(next)),current,{sha}),sha);
  const work=workspace(root);
  try{
    put(root,'apps/server/host.mjs','recent');
    assert.throws(()=>applyArchive(root,plan,work),/发生变化/);
  }finally{work.close();}
  assert.equal(read(root,'apps/server/host.mjs'),'recent');
});

test('staged build installs missing app and Web dependencies and skips an unselected vector engine',async t=>{
  const root=temp(t),work=workspace(root),packages={};
  for(const dir of ['','apps/web/','apps/desktop/','providers/embedding/']){
    const pkg={name:dir||'dragonbot',devDependencies:{electron:'45.0.0'}};
    packages[dir+'package.json']=JSON.stringify(pkg);
    packages[dir+'package-lock.json']=JSON.stringify({packages:{'':pkg}});
  }
  const files=new Map(Object.entries({...fixture('test'),...packages})),calls=[];
  const ready=async(dir,runner,local,repair,prepare)=>{
    calls.push([dir.slice(work.stage.length).replaceAll('\\','/'),!!prepare]);
    put(dir,'node_modules/.package-lock.json','{"packages":{}}');
    if(basename(dir)==='desktop'){
      const d=join(dir,'node_modules','electron');
      put(d,'path.txt','electron.exe');put(d,'package.json','{"version":"45.0.0"}');
      for(const file of ['version','electron.exe','icudtl.dat','resources.pak','ffmpeg.dll'])put(d,'dist/'+file,'45.0.0');
    }
  };
  const opts={install:ready,log:()=>{},npm:()=>({}),build:(_exec,_args,{cwd})=>{
    for(const name of ['index.html','app.js','app.css','icon.ico'])put(cwd,'dist/'+name,'new');
  }};
  try{
    const deps=await prepareBuild(root,files,work,opts);
    assert.deepEqual(deps.map(r=>r.name),['node_modules','apps/web/node_modules','apps/desktop/node_modules','apps/web/dist']);
    assert.equal(calls.filter(([,prepare])=>prepare).length,1);
  }finally{work.close();}
  assert(!existsSync(join(root,'apps/web/dist')));
  for(const [removed,expected] of [[false,false],[true,true]]){
    const old=JSON.parse(packages['package-lock.json']);
    old.packages[''].version='3.0.0-dev.1';
    if(removed)old.packages['node_modules/old']={version:'1.0.0'};
    put(root,'package-lock.json',JSON.stringify(old));
    put(root,'node_modules/.package-lock.json','{"packages":{}}');
    const next=workspace(root);
    try{
      const changes=await prepareBuild(root,files,next,opts);
      assert.equal(changes.some(d=>d.name==='node_modules'),expected);
    }finally{next.close();}
  }
});

test('a real Git checkout fast-forwards only the selected branch after build, preserving local files',async t=>{
  if(spawnSync('git',['--version']).error)return t.skip('no Git');
  const dir=temp(t),remote=join(dir,'remote'),root=join(dir,'checkout');
  mkdirSync(remote);mkdirSync(root);
  const git=(cwd,...args)=>execFileSync('git',['-c','user.name=DB test','-c','user.email=test@example.org','-c','commit.gpgsign=false',...args],
    {cwd,encoding:'utf8',windowsHide:true,stdio:'pipe'}).trim();
  git(remote,'init','-q','-b',development);
  write(remote,fixture('first'));git(remote,'add','.');git(remote,'commit','-qm','first');
  git(dir,'clone','-q',remote,root);
  git(root,'remote','set-url','origin','https://github.com/Silverdragon003/dragonbot.git');
  put(root,'local/desktop-profile.json','untouched');
  put(remote,'apps/server/host.mjs','second');git(remote,'commit','-qam','second');
  const head=git(remote,'rev-parse','HEAD'),cmd=commands(root);
  const run=(args,binary)=>cmd(args.map(s=>args[0]==='fetch'&&s==='origin'?remote:s),binary);
  const opts={...stub,git:run,client:api({},head)};
  put(root,'my file','do not touch');
  await assert.rejects(update(root,opts),/未提交/);rmSync(join(root,'my file'));
  await assert.rejects(update(root,{...opts,prepare:async()=>{throw Error('failed build');}}),/failed build/);
  assert.equal(read(root,'apps/server/host.mjs'),'first');
  assert.equal((await update(root,opts)).result,'updated');
  assert.equal(git(root,'rev-parse','HEAD'),head);
  assert.equal(read(root,'local/desktop-profile.json'),'untouched');
  assert.equal(git(root,'status','--porcelain'),'');
  assert.equal((await update(root,opts)).result,'current');
  git(root,'switch','-qc','other');
  await assert.rejects(update(root,opts),/不会切换/);
});
