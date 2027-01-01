// Run after installing the pinned compiler in apps/web. Parse the source,
// including type-only imports and lazy imports, without executing a provider.
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import {posix} from 'node:path';
import {audit} from './check-core.mjs';

const ts=createRequire(new URL('../apps/web/package.json',import.meta.url))('typescript');
const project=new URL('../',import.meta.url);
const source=file=>readFileSync(new URL(file,project),'utf8');
const files=new Set(JSON.parse(source('scripts/source-files.json')));
const code=/\.(?:mjs|js|ts|tsx|mts)$/;
const layers={
  core:['core'],
  sdk:['sdk','core'],
  platform:['platform','core','sdk'],
  providers:['providers','platform','core','sdk'],
  plugins:['plugins','providers','platform','core','sdk']
};
const errors=[],edges=new Map(),qqSdk=new Set();
let count=0,imports=0;
for(const file of files){
  if(!/^(apps|providers|plugins|platform|core|sdk|src)\//.test(file)||!code.test(file))continue;
  count++;
  const ast=ts.createSourceFile(file,source(file),ts.ScriptTarget.Latest,true);
  const from=file.split('/')[0];
  function report(node,message){
    const {line}=ast.getLineAndCharacterOfPosition(node.getStart(ast));
    errors.push(file+':'+(line+1)+' '+message);
  }
  function check(node,value,dynamic=false){
    imports++;
    if(!value||!ts.isStringLiteralLike(value)){
      // Only the verified 2.x reader may resolve code outside the project.
      if(file!=='apps/server/legacy-reader.mjs')report(node,'dynamic module path');
      return;
    }
    const spec=value.text;
    if(!spec.startsWith('.')){
      if(spec==='electron'&&!file.startsWith('apps/desktop/'))report(node,'Electron belongs to the desktop app');
      if(spec.startsWith('@tencent-connect/')){
        if(!file.startsWith('plugins/qq/'))report(node,'QQ dependency outside the adapter');
        if(!dynamic)qqSdk.add(file);
      }
      if(from==='sdk'&&!spec.startsWith('node:'))report(node,'external SDK dependency '+spec);
      return;
    }
    const requested=posix.normalize(posix.join(posix.dirname(file),spec));
    const target=[requested,requested+'.ts',requested+'.tsx',requested.replace(/\.js$/,'.ts'),
      requested.replace(/\.js$/,'.tsx')].find(name=>files.has(name));
    if(!target){report(node,'missing source '+requested);return;}
    if(!dynamic){
      if(!edges.has(file))edges.set(file,new Set());
      edges.get(file).add(target);
    }
    const to=target.split('/')[0];
    // The optional embedding environment has an existing 2.x install path.
    if(file==='providers/embedding/encoder.mjs'&&target==='src/memory/engine/runtime.mjs')return;
    if(layers[from]&&!layers[from].includes(to))report(node,'forbidden dependency on '+target);
    if(target.startsWith('plugins/bilibili/')&&!file.startsWith('plugins/bilibili/')&&
       !(file==='apps/server/bridge.mjs'&&dynamic))report(node,'Bilibili must remain removable');
    if(target.startsWith('apps/desktop/')&&!file.startsWith('apps/desktop/'))
      report(node,'desktop import outside Electron');
    if(file.startsWith('apps/web/')&&!target.startsWith('apps/web/')&&!target.startsWith('sdk/'))
      report(node,'backend import in management client');
  }
  function visit(node){
    if(ts.isImportDeclaration(node)||ts.isExportDeclaration(node)&&node.moduleSpecifier)
      check(node,node.moduleSpecifier);
    else if(ts.isImportTypeNode(node)&&ts.isLiteralTypeNode(node.argument))
      check(node,node.argument.literal);
    else if(ts.isCallExpression(node)){
      if(node.expression.kind===ts.SyntaxKind.ImportKeyword)check(node,node.arguments[0],true);
      else if(ts.isIdentifier(node.expression)&&node.expression.text==='require')check(node,node.arguments[0]);
    }
    ts.forEachChild(node,visit);
  }
  visit(ast);
}
// A lazy-loaded module may import its SDK statically. Walk all eager
// edges from the independent startup surfaces to catch transitive imports.
const startup=new Set(['apps/server/bridge.mjs','apps/server/speech-host.mjs',
  'apps/server/companion-tools.mjs','apps/server/host.mjs','apps/desktop/main.mjs']);
for(const entry of startup){
  if(!files.has(entry))errors.push('missing startup module: '+entry);
  if(qqSdk.has(entry))errors.push('loads QQ SDK before binding: '+entry);
  if(entry.startsWith('plugins/bilibili/'))errors.push('loads optional plugin at startup: '+entry);
  for(const next of edges.get(entry)??[])startup.add(next);
}
const isolated=audit();
for(const file of isolated)if(!files.has('core/'+file))errors.push('missing from source manifest: core/'+file);
if(errors.length)throw Error(errors.join('\n'));
console.log(JSON.stringify({modules:count,imports,core:isolated.length,startup:startup.size}));
