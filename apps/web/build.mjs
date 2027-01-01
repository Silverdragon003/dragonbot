import {build} from 'esbuild';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import {copyFileSync,mkdirSync,readFileSync} from 'node:fs';
import {join} from 'node:path';

const root=fileURLToPath(new URL('.',import.meta.url));
// The preview archives and the server deliver the JS bundle without the
// build-time node_modules tree. Preserve the complete upstream notices there.
function bundleNotices(){
  const notices=new Map();
  for(const name of ['react','react-dom','scheduler','lucide-react']){
    const bytes=readFileSync(join(root,'node_modules',name,'LICENSE'));
    const expected=name==='lucide-react'?
      '3c57143f22dac950efebf84002e360bba5458c7b90fe583b0667aaaef1a7256e':
      'da6d3703ed11cbe42bd212c725957c98da23cbff1998c05fa4b3d976d1a58e93';
    if(createHash('sha256').update(bytes).digest('hex')!==expected)throw Error('请核对管理页依赖许可 '+name);
    const text=bytes.toString('utf8').trimEnd();
    if(!notices.has(text))notices.set(text,[]);
    notices.get(text).push(name);
  }
  return [...notices].map(([text,packages])=>'/*! '+packages.join(', ')+'\n'+text+'\n*/').join('\n');
}

export async function buildManagement(out=join(root,'dist'),source=root){
  mkdirSync(out,{recursive:true});
  await build({absWorkingDir:source,entryPoints:['app.tsx'],outdir:out,bundle:true,minify:true,legalComments:'inline',banner:{js:bundleNotices()},
    jsx:'automatic',format:'esm',target:['es2022','safari16'],nodePaths:[join(root,'node_modules')],
    define:{'process.env.NODE_ENV':'"production"'}});
  copyFileSync(join(source,'index.html'),join(out,'index.html'));
  copyFileSync(join(source,'../../assets/astra.ico'),join(out,'icon.ico'));
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  await buildManagement();
  console.log('DragonBot 管理页已生成。');
}
