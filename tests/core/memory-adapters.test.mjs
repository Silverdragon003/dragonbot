import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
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
