import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,cpSync,rmSync,readdirSync,readFileSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join,relative,resolve,sep} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';

const root=fileURLToPath(new URL('../',import.meta.url));
const core=join(root,'core');
const allowed=new Set(['node:crypto','node:buffer','node:timers/promises','node:events','node:timers']);
export function audit(folder=core){
  const files=readdirSync(folder,{recursive:true,withFileTypes:true});
  const modules=[];
  for(const entry of files){
    assert.ok(!entry.isSymbolicLink(),'core cannot contain symlinks');
    if(entry.isDirectory())continue;
    const path=join(entry.parentPath,entry.name),name=relative(folder,path);
    assert.match(name,/^(?:package\.json|[\w./\\-]+\.(?:mjs|d\.mts))$/);
    if(name==='package.json')continue;
    const source=readFileSync(path,'utf8');
    assert.doesNotMatch(source,/\b(?:import|require|eval|fetch|Function|Worker)\s*\(|\b(?:process|globalThis)\s*[.\[]/,name);
    for(const [,ref] of source.matchAll(/(?:\bfrom|^\s*import)\s*['"]([^'"\r\n]+)['"]/gm)){
      if(allowed.has(ref))continue;
      assert.ok(ref.startsWith('./')||ref.startsWith('../'),name+' external import '+ref);
      const target=realpathSync(resolve(dirname(path),ref));
      assert.ok(target.startsWith(realpathSync(folder)+sep),name+' crosses the package boundary');
    }
    if(name.endsWith('.mjs'))modules.push(name.split(sep).join('/'));
  }
  return modules.sort();
}

export function verifyIsolation(){
  // On macOS /var is a link to /private/var. Grant just the real package
  // directory that Node's module loader resolves below the child's cwd.
  const modules=audit(),dir=mkdtempSync(join(realpathSync.native(tmpdir()),'dragonbot-core-'));
  try{
    const copy=join(dir,'core');
    cpSync(core,copy,{recursive:true});
    // No SDK files or test harness on disk beside the package. Send the
    // example through stdin. The child cannot open the original checkout.
    const example=readFileSync(join(root,'sdk','example.mjs'),'utf8');
    const input=example+'\nfor(const name of '+JSON.stringify(modules)+
      ')await import("./"+name);\nconsole.log(JSON.stringify(await runExample()));';
    const flag=process.allowedNodeEnvironmentFlags.has('--permission')?'--permission':'--experimental-permission';
    const child=spawnSync(process.execPath,[flag,'--allow-fs-read='+copy,'--no-addons','--input-type=module','-'],{
      cwd:copy,encoding:'utf8',input,timeout:18000,
      env:process.platform==='win32'?{SystemRoot:process.env.SystemRoot}:{}
    });
    if(child.error)throw child.error;
    assert.equal(child.status,0,child.stderr);
    return {modules:modules.length,...JSON.parse(child.stdout)};
  }finally{rmSync(dir,{recursive:true,force:true});}
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url)
  console.log(JSON.stringify(verifyIsolation()));
