import {readdirSync} from 'node:fs';
import {availableParallelism} from 'node:os';
import {join,relative,sep} from 'node:path';
import {run} from 'node:test';
import {spec} from 'node:test/reporters';
import {fileURLToPath} from 'node:url';

// Keep the system integration fixtures in one queue. In particular, don't
// start multiple Windows Shell, login and ownership checks at the same time.
const serial=new Set([
  'desktop/electron-login','desktop/maintenance','platform/storage',
  'project/checkout','project/portable','project/update',
  'server/control','server/legacy-startup','server/ownership','server/profiles'
]);
const root=fileURLToPath(new URL('../',import.meta.url)),dir=join(root,'tests');
const system=[],migration=[],ordinary=[];
const suffix='.test.mjs';
for(const item of readdirSync(dir,{recursive:true,withFileTypes:true})){
  if(!item.isFile()||!item.name.endsWith(suffix))continue;
  const file=relative(dir,join(item.parentPath,item.name));
  const key=file.slice(0,-suffix.length).split(sep).join('/');
  const path=join('tests',file);
  if(serial.has(key))system.push(path);
  else if(/^server\/(?:handoff-.*|host|legacy-reader|migration)$/.test(key))migration.push(path);
  else ordinary.push(path);
}

async function suite(label,files,concurrency){
  if(!files.length)throw Error('没有找到测试文件');
  console.log(`${label} · ${files.length} 个文件 · 并发 ${concurrency}`);
  const stream=run({cwd:root,files,concurrency});
  let summary;
  stream.on('test:summary',result=>{if(!result.file)summary=result;});
  for await(const chunk of stream.compose(spec))process.stdout.write(chunk);
  if(!summary?.counts.tests)throw Error(label+' 未返回测试结果');
  if(!summary.success)process.exitCode=1;
  console.log(`${label} · ${(summary.duration_ms/1000).toFixed(2)} 秒`);
  return summary.counts;
}

// Both migration scenarios use private temporary homes. Start them early
// so they overlap the short tests, without blocking a slot once they finish.
const start=performance.now(),limit=Math.min(8,availableParallelism());
const parallel=[...migration.sort(),...ordinary.sort()];
system.sort();
const results=limit>1&&system.length&&parallel.length
  ? await Promise.all([suite('系统集成',system,1),suite('独立迁移与常规测试',parallel,limit-1)])
  : [await suite('全部测试',[...system,...parallel],1)];
const total=key=>results.reduce((n,result)=>n+result[key],0);
const seconds=((performance.now()-start)/1000).toFixed(2);
console.log(`共 ${total('tests')} 项 · 通过 ${total('passed')} · 失败 ${total('failed')} · 跳过 ${total('skipped')}`+
  ` · 取消 ${total('cancelled')} · 待办 ${total('todo')} · 耗时 ${seconds} 秒`);
