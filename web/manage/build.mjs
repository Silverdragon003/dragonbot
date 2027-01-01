import {build} from 'esbuild';
import {fileURLToPath} from 'node:url';
import {copyFileSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';

const root=fileURLToPath(new URL('.',import.meta.url)),out=join(root,'dist');
mkdirSync(out,{recursive:true});
await build({absWorkingDir:root,entryPoints:['app.tsx'],outdir:out,bundle:true,minify:true,legalComments:'inline',
  jsx:'automatic',format:'esm',target:['es2022','safari16'],define:{'process.env.NODE_ENV':'"production"'}});
copyFileSync(join(root,'index.html'),join(out,'index.html'));
copyFileSync(join(root,'../../assets/astra.ico'),join(out,'icon.ico'));
console.log('DragonBot 管理页已生成。');
