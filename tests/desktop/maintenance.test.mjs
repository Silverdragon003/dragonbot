import {systemShell} from '../../platform/windows/powershell.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {tmpdir} from 'node:os';
import {maintenance} from '../../apps/desktop/maintenance.mjs';
import {desktopArgs} from '../../apps/desktop/launcher.mjs';
import {desktopShortcut} from '../../platform/windows/desktop-link.mjs';
import {projectRoot} from '../../platform/paths.mjs';

function temporary(t){
  const root=mkdtempSync(join(tmpdir(),'DB3 中文 [desktop] '));
  t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:4}));
  return root;
}
function put(root,name,bytes='file'){
  const target=join(root,name);
  mkdirSync(dirname(target),{recursive:true});writeFileSync(target,bytes);
  return target;
}

test('the maintenance bridge accepts no paths, credentials or installation switches from the renderer',async t=>{
  const root=temporary(t),version='3.0.0-dev',node=process.execPath;
  put(root,'package.json',JSON.stringify({version}));put(root,'scripts/source-files.json');
  const script=put(root,'scripts/update.mjs'),cmd=put(root,'更新 DragonBot.cmd');
  const calls=[],targets=[];
  const action=maintenance({node,root,platform:'win32',shell:{showItemInFolder:path=>targets.push(path)},
    shortcut:async input=>{assert.deepEqual(input,{root,node});return 'DragonBot 3.0';},
    exec:async(file,args,options)=>{
      calls.push(1);
      assert.equal(file,node);assert.deepEqual(args,[script,'--check','--json']);
      assert.equal(options.cwd,root);assert.equal(options.windowsHide,true);
      assert(!Object.keys(options.env).some(k=>/TOKEN|SECRET|KEY|NODE_OPTIONS|ELECTRON/i.test(k)));
      return {stdout:JSON.stringify({version,channel:'dev',result:'available',target:'bad0c0de'})};
    }});
  assert.equal(action.info.checkable,true);
  assert.throws(()=>action.locate(),{code:'unsupported'});
  const responses=await Promise.all([action.check('--yes'),action.check()]);
  assert.equal(calls.length,1);
  assert.deepEqual(responses,[{available:true,target:'bad0c0de'},{available:true,target:'bad0c0de'}]);
  action.locate('other.exe');assert.deepEqual(targets,[cmd]);
  assert.equal(await action.shortcut({desktop:'invalid'}),'DragonBot 3.0');
  const noShell=maintenance({node,root,platform:'linux',exec:async()=>({stdout:'{"result":"available"}'})});
  await assert.rejects(noShell.shortcut(),{code:'unsupported'});
  await assert.rejects(noShell.check(),{code:'updateFailed'});
  const limited=maintenance({root,node,exec:async()=>{throw Object.assign(Error(),{code:2});}});
  await assert.rejects(limited.check(),{code:'rateLimit'});
  rmSync(cmd);
  const preview=maintenance({root,node,exec:assert.fail});
  assert.equal(preview.info.checkable,false);
  await assert.rejects(preview.check(),{code:'unsupported'});
});

test('shortcut data cannot be combined with other profile or Chromium flags',()=>{
  const arg='--dragon-node='+process.execPath;
  for(const extra of ['--attach','--online','--app=bad','--no-sandbox','--root='+tmpdir()])
    assert.throws(()=>desktopArgs([arg,'--configured',extra],true));
});

test('Windows creates and replaces a real Unicode shell link in a private folder without touching an unrelated link',
  {skip:process.platform!=='win32'},async t=>{
    const root=temporary(t),desktop=join(root,'桌面'),node=process.execPath;
    mkdirSync(desktop);
    const dir=join(realpathSync.native(root),'apps','desktop');
    const exe=put(dir,'node_modules/electron/dist/electron.exe');
    put(dir,'main.mjs');put(root,'assets/astra.ico');
    const options={root,node,desktop};
    assert.equal(await desktopShortcut(options),'DragonBot');
    assert.equal(await desktopShortcut(options),'DragonBot');
    const file=join(desktop,'DragonBot.lnk');
    const info=execFileSync(systemShell(),
      ['-NoProfile','-NonInteractive','-Command',
        '. ([ScriptBlock]::Create([IO.File]::ReadAllText($env:TEST_LINK_LIBRARY))); $x=Get-DragonShortcut $env:TEST_LINK_FILE; [Console]::Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($x|ConvertTo-Json -Compress))))'],
      {env:{...process.env,TEST_LINK_LIBRARY:join(projectRoot,'platform/windows/shortcuts.ps1'),TEST_LINK_FILE:file},windowsHide:true,encoding:'utf8'});
    const saved=JSON.parse(Buffer.from(info,'base64').toString('utf8'));
    assert.equal(saved.target.toLowerCase(),exe.toLowerCase());
    assert.equal(saved.args,'"'+dir+'" "--dragon-node='+node+'" --configured');
    const other=join(root,'另一份 3.0');
    put(other,'apps/desktop/node_modules/electron/dist/electron.exe');
    put(other,'apps/desktop/main.mjs');put(other,'assets/astra.ico');
    const original=readFileSync(file);
    assert.equal(await desktopShortcut({...options,root:other}),'DragonBot 3.0');
    assert.deepEqual(readFileSync(file),original);
    assert.equal(readdirSync(desktop).length,2);
  });
