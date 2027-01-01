import {test} from 'node:test';
import assert from 'node:assert/strict';
import {initial} from '../../core/memory/memory.mjs';
import {createRecall} from '../../core/memory/recall.mjs';
import {createMemoryEditor} from '../../core/memory/editor.mjs';
import {createCallTasks} from '../../core/memory/call-tasks.mjs';

const now=()=>Date.UTC(2026,6,18,12);
const document=(text,extension='.json')=>({kind:'memory',type:'import',action:'preview',
  file:{bytes:new TextEncoder().encode(text),extension}});
const output={kind:'memory',type:'export',action:'preview'};
const confirm=(req,{revision},sections)=>({...req,action:'apply',revision,sections});

test('a fresh companion can edit, export and re-import a call using only memory objects',()=>{
  const source=initial(now()),target=initial(now());
  const edit=createMemoryEditor(undefined,now);
  const list={section:'turns',action:'list'};
  assert.deepEqual(edit(source,list,1).items,[]);
  assert.equal(edit(source,output,1).counts.turns,0);
  const note=edit(source,{section:'notes',action:'list'},1);
  const save=change=>{Object.assign(source,change);};
  assert.equal(edit(source,{section:'notes',action:'add',text:'喜欢桂花乌龙',pinned:true,
    revision:note.revision},1,save).result,'ok');
  source.turns=[{user:'拍到月亮了吗？',assistant:'拍到啦！',source:'call'}];
  source.callSummary={text:'拍到了月亮',turns:1,at:now()};
  source.pendingCalls=[{id:'private-ticket'}];
  source.followUps=[{topic:'private-plan'}];
  const ready=edit(source,output,1);
  assert(!('payload' in ready));
  const exported=edit(source,confirm(output,ready,['notes','turns','callSummary']),1);
  const raw=Buffer.from(exported.payload,'base64').toString('utf8');
  assert.doesNotMatch(raw,/private|followUps|pendingCalls|vectorIndex/);
  const req=document(raw,'.JSON'),preview=edit(target,req,2);
  assert.equal(preview.result,'preview');
  assert.deepEqual(target.notes,[]);
  const apply=confirm(req,preview);
  assert.equal(edit(target,apply,3).result,'conflict');
  assert.equal(createMemoryEditor()(target,apply,2).result,'conflict');
  assert.equal(edit(target,apply,2,change=>{Object.assign(target,change);}).result,'ok');
  assert.deepEqual(target.notes,source.notes);
  assert.deepEqual(target.turns,source.turns);
  assert.deepEqual(target.callSummary,source.callSummary);
  assert.equal(edit(target,apply,2).result,'conflict');
});

test('import validates bytes, parser choice, source lines and withheld credentials without a file reader',()=>{
  const edit=createMemoryEditor(),data=initial(now());
  const preview=req=>edit(data,req,1);
  const text='{"version":2,"notes":[{"text":"看星星"}]}';
  const req=document(text),token=preview(req);
  assert.equal(preview(confirm(document(text,'.txt'),token)).result,'conflict');
  assert.equal(preview(confirm(document(text.replace('星星','月亮')),token)).result,'conflict');
  assert.equal(preview({...req,file:'memory.json'}).result,'file');
  assert.equal(preview({...req,file:{bytes:Uint8Array.of(255),extension:'.txt'}}).result,'format');
  assert.equal(preview({...req,file:{bytes:new Uint8Array(4*1024*1024+1),extension:'.md'}}).result,'tooLarge');
  assert.equal(preview(document('密码是synthetic-test','.txt')).result,'secret');
  assert.deepEqual(preview(document('\n\n- '+ '月'.repeat(2001),'.md')),
    {result:'noteTooLong',noteNumber:1,lineNumber:3});
  assert.equal(preview(document('- 喜欢樱花\n* 喜欢樱花','.md')).counts.duplicates,1);
  assert.deepEqual(data.notes,[]);
});

test('default recall is lexical and can forget a note without damaging retained vectors',async()=>{
  const local=createRecall(),data={notes:[{text:'山上的蓝伞'},{text:'明早去茶园'}]};
  await local.warm();
  assert.equal(local.mode,'关键词');
  assert.equal((await local.search(data,'蓝伞'))[0].ref,1);
  assert(!('vectorIndex' in data));
  const turns=[{user:'我把蓝伞放哪儿了？',assistant:'门边。'}];
  assert.deepEqual(await local.searchTurns(turns,'蓝伞'),turns);
  const semantic=createRecall({dimensions:3,version:'fixture-three',
    loadEncoder:async()=>async items=>items.map(s=>s.includes('茶园')?[0,1,0]:[1,0,0])});
  assert.equal((await semantic.search(data,'雨具'))[0].ref,1);
  assert.equal(Object.keys(data.vectorIndex.rows).length,2);
  const saved=structuredClone(data.vectorIndex);
  await local.sync(data);
  assert.deepEqual(data.vectorIndex,saved);
  data.notes.shift();
  local.prune(data);
  assert.equal(data.vectorIndex.version,'fixture-three');
  assert.equal(Object.keys(data.vectorIndex.rows).length,1);
  assert.deepEqual(await local.search(data,'蓝伞'),[]);
});

test('one consent receipt archives a completed call once and the editor can resolve its reminder',async()=>{
  const state={data:{...initial(now()),pendingCalls:[]},session:[],owner:'fictional',connection:1,stamp:1,allowFollow:true};
  const text='周六去看月亮',pair={user:text+'，记得来问我。',assistant:'说定啦。'};
  let calls=0;
  const tasks=createCallTasks({now,get:()=>state,recall:createRecall(),enqueue:async run=>run(),
    save(next){state.data=next;return true;},
    archive(next,turns){state.session=turns;state.data={...next,turns};return true;},
    async reviewCall(){
      calls++;
      return {summary:text,notes:[{text,kind:'fact',turn:1,quote:text,replace:0}],
        followUps:[{topic:'月亮看到了吗',turn:1,quote:text,hours:24}]};
    }});
  await tasks.finish([pair],tasks.authorize({},false));
  assert.equal(calls,0);
  const receipt=tasks.authorize({},true);
  await tasks.finish([pair],receipt);
  await tasks.finish([pair],receipt);
  assert.equal(calls,1);
  assert.deepEqual(state.data.pendingCalls,[]);
  assert.equal(state.data.turns[0].source,'call');
  assert.equal(state.data.callSummary.text,text);
  assert.equal(state.data.notes[0].text,text);
  const edit=createMemoryEditor(undefined,now),section='followUps';
  const {revision,items}=edit(state.data,{section,action:'list'},1);
  assert.equal(items.length,1);
  const result=edit(state.data,{section,action:'complete',revision,id:items[0].id},1,
    change=>{Object.assign(state.data,change);});
  assert.equal(result.total,0);
  assert.deepEqual(state.data.followUps,[]);
});
