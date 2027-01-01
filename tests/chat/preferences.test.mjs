import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {createDialogue} from '../../apps/server/dialogue.mjs';
import {initial} from '../../core/memory/memory.mjs';

const clock=new Date(2026,11,17,14).getTime();
function fixture(init={}){
  let db={...initial(clock),...init},fail=false;
  const events=[],messages=[],requests=[];
  const connect=(owner='self')=>createDialogue({
    owner,now:()=>clock,
    openStorage:()=>({load:()=>structuredClone(db),save:x=>{
      if(fail)throw Error('disk');
      db=structuredClone(x);
    }}),
    report:(name,stats)=>events.push({name,...stats}),
    send:async(_,text)=>messages.push(text),
    ask:async(...args)=>{requests.push(args);return {out:'hi'};},
    recall:{mode:'local',prune(){},search:async()=>[]}
  });
  const bot=connect();
  return {bot,connect,events,messages,requests,db:()=>db,fail:()=>{fail=true;}};
}

test('panel settings persist across reconnect with no messages, model requests, or daily budget changes',()=>{
  const x=fixture({waiting:true,browsed:1,pushed:2,turns:[{user:'hello',assistant:'hey'}],
    notes:[{text:'天文台',pinned:true}]});
  x.bot.ready();
  const old=x.db();
  for(const kv of [['multiReply',false],['webMode','manual'],['browsePreference',false],['searchEngine','Exa'],['proactive',false]]){
    assert.equal(x.bot.configure(...kv),'ok');
    assert.equal(x.events.at(-1).name,'preferences');
  }
  for(const k of ['checkAt','lastPush','waiting','turns','notes','pushed','browsed','checks'])assert.deepEqual(x.db()[k],old[k]);
  x.bot.disconnect();
  const bot=x.connect();
  bot.ready();
  const state=x.events.at(-1);
  assert.equal(state.searchEngine,'Exa');
  assert.equal(state.webMode,'manual');
  for(const k of ['proactive','multiReply','browsePreference','browseEnabled'])assert.equal(state[k],false);
  for(const kv of [['proactive',true],['multiReply',true],['browsePreference',true],['searchEngine','OpenAI'],['webMode','off']]){
    assert.equal(bot.configure(...kv),'ok');
  }
  const off=x.events.at(-1);
  assert.equal(off.browsePreference,true);
  assert.equal(off.browseEnabled,false);
  assert.equal(off.searchEngine,'OpenAI');
  bot.configure('webMode','auto');
  assert.equal(x.events.at(-1).browseEnabled,true);
  assert.deepEqual(x.messages,[]);
  assert.deepEqual(x.requests,[]);
});
test('panel never accepts a generic command, unpaired user, invalid values or disconnected changes',()=>{
  const x=fixture();
  assert.equal(x.bot.configure('multiReply',false),'unavailable');
  const unbound=x.connect('');
  unbound.ready();
  assert.equal(unbound.configure('multiReply',false),'unavailable');
  x.bot.ready();
  const before=x.db();
  for(const kv of [['proactive','false'],['multiReply',1],['__proto__',true],['searchEngine','/清空'],['webMode',['manual']],['command','/清空记忆 确认'],['browsePreference',null]]){
    assert.equal(x.bot.configure(...kv),'invalid');
  }
  x.bot.disconnect();
  assert.equal(x.bot.configure('multiReply',false),'unavailable');
  assert.equal(x.db(),before);
  assert.deepEqual(x.messages,[]);
});
test('QQ commands update panel state. In-flight messages cannot race a panel update',async()=>{
  const x=fixture();
  x.bot.ready();
  const receiving=x.bot.handle({kind:'c2c',author:{id:'self'},replyTarget:{scope:'c2c',targetId:'self',msgId:'m'},messageId:'m',content:'/联网 手动'});
  assert.equal(x.bot.configure('webMode','off'),'busy');
  await receiving;
  assert.equal(x.events.at(-1).webMode,'manual');
  assert.equal(x.messages.length,1);
  assert.equal(x.bot.configure('webMode','off'),'ok');
  assert.equal(x.messages.length,1);
});
test('failed preference write retains saved configuration, reports memory error and blocks further writes',()=>{
  const x=fixture({multiReply:true});
  x.bot.ready();x.fail();
  assert.equal(x.bot.configure('multiReply',false),'storage');
  assert.equal(x.events.at(-1).name,'memoryError');
  assert.equal(x.events.at(-1).multiReply,true);
  assert.equal(x.db().multiReply,true);
  assert.equal(x.bot.configure('multiReply',false),'unavailable');
});
