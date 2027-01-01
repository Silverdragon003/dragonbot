import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {createDialogue} from '../../apps/server/dialogue.mjs';
import {initial,command,learn} from '../../core/memory/memory.mjs';
import {createRecall} from '../../providers/embedding/recall.mjs';
import {testWithBge} from '../support/bge.mjs';
import {openVault} from '../../platform/storage/vault.mjs';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,readdirSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

const at=h=>new Date(2026,10,17,h,0).getTime();
function memory(count=75){
  const d=initial(at(6));
  d.notes=Array.from({length:count},(_,i)=>({text:'想去旅行参观第'+(i+1)+'座灯塔',pinned:false}));
  d.notes[0]={text:'家里有只猫叫麻薯',pinned:false};
  return d;
}
function setup(d,extra={}){
  let i=0,time=at(6),current=structuredClone(d);
  const sent=[],calls=[],reports=[];
  const bot=createDialogue({owner:'user',now:()=>time,
    openStorage:()=>({load:()=>structuredClone(current),save:v=>{current=structuredClone(v);}}),
    report:(name,info)=>reports.push({name,...info}),
    send:async(t,s)=>sent.push(s),
    ask:async(h,text,c)=>{calls.push(c);return {out:'收到啦。',tokens:2};},...extra});
  bot.ready();
  return {sent,calls,reports,active:()=>{time=at(13);return bot.tick();},saved:()=>current,msg:(text)=>{
    const messageId=String(++i);
    return bot.handle({kind:'c2c',messageId,author:{id:'user'},content:text,
      replyTarget:{scope:'c2c',targetId:'user',msgId:messageId}});
  }};
}
testWithBge('Local BGE retrieves by meaning alone from a legacy vault with over 40 notes, reuses persisted vectors',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'astra-recall-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const key=randomBytes(32);
  const store=openVault(dir,key,'demo','A');
  const data=memory();
  store.save(data);
  const loaded=store.load(),recall=createRecall();
  const hits=await recall.search(loaded,'我养的宠物叫什么名字？');
  assert.equal(recall.mode,'本地向量 + 关键词');
  assert.equal(hits[0].text,'家里有只猫叫麻薯');
  assert.equal(hits.length,1);
  assert.equal(Object.keys(loaded.vectorIndex.rows).length,75);
  store.save(loaded);
  const files=readdirSync(dir);
  assert.equal(files.length,1);
  const raw=readFileSync(join(dir,files[0]));
  assert(!raw.includes('麻薯'));assert(!raw.includes(Object.values(loaded.vectorIndex.rows)[0]));
  assert.equal(openVault(dir,key,'demo','B').load(),null);
  let encoded=0;
  const next=createRecall({loadEncoder:async()=>{
    const {encode}=await import('../../providers/embedding/encoder.mjs');
    return async texts=>{encoded+=texts.length;return encode(texts);};
  }});
  assert.equal((await next.search(store.load(),'我养的宠物叫什么名字？'))[0].ref,1);
  assert.ok(encoded>0&&encoded<=3);
});
testWithBge('No eviction at 40, no silent manual replacements. Pagination and topic lookup are local',async()=>{
  const d=memory(40);
  const x=setup(d);
  await x.msg('/记住 昵称是星辰');await x.msg('/记忆 4');assert.match(x.sent.at(-1),/41\. ★ 昵称是星辰/);
  assert.equal(x.saved().notes[0].text,'家里有只猫叫麻薯');
  await x.msg('/回忆 我养的宠物叫什么名字？');
  assert.match(x.sent.at(-1),/1\. 家里有只猫叫麻薯/);
  await x.msg('/记忆 42');assert.match(x.sent.at(-1),/共 4 页/);
  assert.equal(x.calls.length,0);
  const old=new Set(Object.keys(x.saved().vectorIndex.rows));
  await x.msg('/忘记 1');
  assert.equal(x.saved().notes.length,40);
  for(const k of Object.keys(x.saved().vectorIndex.rows))old.delete(k);
  assert.equal(old.size,1);
  await x.msg('/回忆 麻薯');
  assert(!x.sent.at(-1).includes('麻薯'));
  await x.msg('/清空记忆 确认');assert.deepEqual(x.saved().vectorIndex.rows,{});
  assert.equal(x.saved().notes.length,0);
  assert(!JSON.stringify(x.reports).includes('麻薯'));
  const increased=memory(63);
  learn(increased,'我喜欢弹钢琴',{notes:[{text:'喜欢弹钢琴',quote:'喜欢弹钢琴',replace:0}]},at(10),[]);
  assert.equal(increased.notes.length,64);
  assert.equal(increased.notes[0].text,'家里有只猫叫麻薯');
});
test('Global references survive ranking. A model cannot replace hidden notes or pinned facts',async()=>{
  const d=memory(66);
  d.notes[54]={text:'最喜欢的颜色是蓝色',pinned:false};
  d.notes[63]={text:'请叫我阿星',pinned:true};
  const r=createRecall();
  const q='我现在最喜欢的颜色是绿色';
  const selected=await r.search(d,q);
  assert(selected.some(n=>n.ref===55));
  assert(!selected.some(n=>n.ref===1));
  assert(selected.some(n=>n.ref===64));
  for(const ref of [1,64,55]){
    learn(d,q,{notes:[{text:'最喜欢的颜色是绿色',quote:'颜色是绿色',replace:ref}]},at(11),selected);
  }
  assert.equal(d.notes.length,66);
  assert.equal(d.notes[0].text,'家里有只猫叫麻薯');
  assert(d.notes.some(n=>n.pinned&&n.text==='请叫我阿星'));
  assert(!d.notes.some(n=>n.text.includes('蓝色')));
  assert.equal(d.notes.at(-1).text,'最喜欢的颜色是绿色');
});
testWithBge('Only a short selection reaches chat, vision and proactive prompts. No embeddings leak',async()=>{
  const d=memory();
  d.notes.push({text:'叫我银翼',pinned:true},{text:'回复简短一点',pinned:true});
  const x=setup(d);
  await x.msg('我养的宠物叫什么名字？');
  assert(x.calls[0].notes.some(n=>n.text.includes('麻薯')));
  assert(!JSON.stringify(x.calls[0]).includes('灯塔'));
  assert(x.calls[0].notes.length<=8);
  assert(!JSON.stringify(x.calls[0]).includes('vectorIndex'));
  await x.msg('旅行参观灯塔有什么建议？');
  assert.equal(x.calls.at(-1).notes.length,8);
  const proactive=memory();
  proactive.follow={at:at(10),topic:'我养的宠物叫什么名字？'};
  const y=setup(proactive);
  await y.active();
  assert.equal(y.calls[0].mode,'active');
  assert.equal(y.calls[0].notes[0].ref,1);
  const z=setup(memory());
  await z.msg('你好');assert.equal(z.calls[0].notes.length,0);
  const pics=[];
  const vision=createDialogue({owner:'user',openStorage:()=>({load:()=>memory(),save:()=>{}}),
    send:async()=>{},report:()=>{},readImages:async()=>[{type:'input_text',text:'image'}],
    ask:async(h,t,c)=>{pics.push(c);return {out:'收到。'};}});
  await vision.handle({kind:'c2c',messageId:'m',author:{id:'user'},content:'我养的宠物叫什么名字？',
    replyTarget:{scope:'c2c',targetId:'user',msgId:'m'},attachments:[{content_type:'image/png'}]});
  assert.equal(pics[0].notes[0].ref,1);assert.equal(pics[0].images.length,1);
});
test('When the encoder is unavailable a local keyword query works, without fetching models or losing memories',async()=>{
  const r=createRecall({loadEncoder:async()=>{throw new Error('unavailable');}});
  const x=setup(memory(),{recall:r});
  await x.msg('麻薯');
  assert.equal(x.calls[0].notes[0].ref,1);assert.equal(r.mode,'关键词');
  assert.equal(x.saved().notes.length,75);
  await x.msg('/回忆 灯塔');
  assert.equal(x.calls.length,1);
  assert.match(x.sent.at(-1),/灯塔/);
});
