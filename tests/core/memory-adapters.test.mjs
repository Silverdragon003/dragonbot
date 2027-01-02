import {test} from 'node:test';
import assert from 'node:assert/strict';
import {copyFileSync,mkdirSync,mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createMemoryEditor} from '../../platform/storage/editor.mjs';
import {createRecall} from '../../providers/embedding/recall.mjs';
import {initial} from '../../core/memory/memory.mjs';
import {initial as coreInitial} from '../../core/memory/memory.mjs';
import {createMemoryEditor as pureEditor} from '../../core/memory/editor.mjs';

test('the existing import entry reads the selected document again and never trusts inbound raw bytes',t=>{
  const dir=mkdtempSync(join(tmpdir(),'dragonbot-memory-adapter-'));
  t.after(()=>rmSync(dir,{recursive:true,maxRetries:3}));
  const file=join(dir,'fixture.MD'),text='- 喜欢海边看日出';
  writeFileSync(file,text);
  assert.equal(initial,coreInitial);
  const data=initial(1),edit=createMemoryEditor();
  const request={kind:'memory',type:'import',action:'preview',file};
  const upload={...request,file:{extension:'.md',bytes:Buffer.from(text)}};
  const preview=edit(data,request,1);
  assert.equal(preview.result,'preview');
  assert.deepEqual(preview.counts,pureEditor()(data,upload,1).counts);
  assert.deepEqual(edit(data,upload,1),{result:'file'});
  const apply={...request,action:'apply',revision:preview.revision};
  writeFileSync(file,'- 改成了别的内容');
  assert.deepEqual(edit(data,apply,1),{result:'conflict'});
  assert.deepEqual(data.notes,[]);
  writeFileSync(file,text);
  assert.equal(edit(data,apply,1,change=>{Object.assign(data,change);}).result,'ok');
  assert.deepEqual(data.notes,[{text:'喜欢海边看日出',pinned:false}]);
});

test('BGE loads only the 3.0 installation and fails closed on missing or mismatched packages',async t=>{
  const root=mkdtempSync(join(tmpdir(),'dragonbot-bge-'));
  t.after(()=>rmSync(root,{recursive:true,maxRetries:3}));
  const current=join(root,'providers','embedding'),legacy=join(root,'src','memory','engine');
  mkdirSync(current,{recursive:true});
  for(const file of ['runtime.mjs','package.json'])
    copyFileSync(new URL('../../providers/embedding/'+file,import.meta.url),join(current,file));
  const {dependencies}=JSON.parse(readFileSync(join(current,'package.json'),'utf8'));
  const runtime=pathToFileURL(join(current,'runtime.mjs'));
  function install(folder,name,marker,version=dependencies[name]){
    const dir=join(folder,'node_modules',name);
    mkdirSync(dir,{recursive:true});
    writeFileSync(join(dir,'package.json'),JSON.stringify({version}));
    writeFileSync(join(dir,'index.js'),'module.exports='+JSON.stringify({Tokenizer:marker,Tensor:marker}));
  }
  const tokenizer='@huggingface/tokenizers',onnx='onnxruntime-node';
  install(legacy,tokenizer,'old');
  install(legacy,onnx,'old');
  await assert.rejects(import(runtime+'?legacy'),{code:'ENOENT'});
  install(current,tokenizer,'new');
  await assert.rejects(import(runtime+'?incomplete'),{code:'ENOENT'});
  install(current,onnx,'new','0.0.0');
  await assert.rejects(import(runtime+'?stale'),/版本不兼容/);
  install(current,onnx,'new');
  const ready=await import(runtime+'?ready');
  assert.equal(ready.Tokenizer,'new');
  assert.equal(ready.Tensor,'new');
});

test('the BGE adapter preserves lazy loading, query instructions and existing 512-byte rows',async()=>{
  const note='最喜欢的茶是玉露',inputs=[];
  let loads=0;
  const loadEncoder=async()=>{
    loads++;
    return async items=>{
      inputs.push([...items]);
      return items.map(()=>Float32Array.from({length:512},(_,i)=>i===5?1:0));
    };
  };
  const first=createRecall({loadEncoder}),data={notes:[{text:note}]};
  assert.equal(loads,0);
  assert.equal(first.mode,'待加载');
  const [result]=await first.search(data,'饮料');
  assert.equal(result.text,note);
  assert.equal(loads,1);
  assert.equal(data.vectorIndex.version,'bge-small-zh-v1.5-75c43b06-q8-cls-v1');
  assert.equal(Buffer.from(Object.values(data.vectorIndex.rows)[0],'base64').length,512);
  assert.deepEqual(inputs[0],[note]);
  assert.deepEqual(inputs[1],['饮料','为这个句子生成表示以用于检索相关文章：饮料']);
  inputs.length=0;
  const next=createRecall({loadEncoder});
  await next.sync(structuredClone(data));
  assert.equal(loads,2);
  assert.deepEqual(inputs,[]);
  await next.searchTurns([{user:note,assistant:'记住啦。'}],'饮料');
  assert.deepEqual(inputs[0],['为这个句子生成表示以用于检索相关文章：饮料']);
});
