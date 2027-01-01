import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {createDialogue} from '../../apps/server/dialogue.mjs';
import {answer} from '../../providers/llm/model.mjs';
import {introduction,persona} from '../../providers/llm/persona.mjs';

test('QQ character introduction is a local owner command and does not enter the memory model',async()=>{
  let calls=0;
  const sent=[];
  const d=createDialogue({owner:'owner',report:()=>{},send:async(t,s)=>sent.push(s),ask:async()=>{calls++;}});
  for(const id of ['other','owner'])await d.handle({kind:'c2c',messageId:id,author:{id},content:'/人格',
    replyTarget:{scope:'c2c',targetId:id,msgId:id}});
  assert.deepEqual(sent,[introduction()]);
  assert(!sent[0].includes('##'));
  assert.equal(calls,0);
});
test('Texts, picture replies and openings use the same role. Role details are not added to memory data.',async t=>{
  const inputs=[];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    inputs.push(JSON.parse(options.body));
    return Response.json({output:[{type:'message',content:[{text:'{"out":"hello"}'}]}]});
  });
  for(const context of [{},{images:[{type:'input_text',text:'a picture'}]},{mode:'active'}]){
    await answer('offline',[],'嗨',context);
  }
  assert.deepEqual(inputs.map(x=>x.text.format.name),['chat_reply','picture_reply','opening']);
  assert.equal(JSON.stringify(inputs.at(-1)).includes('prompt_cache_breakpoint'),false);
  for(const r of inputs){
    assert.equal(r.input[0].role,'developer');
    assert.ok(r.input[0].content[0].text.includes(persona()));
    assert.ok(!JSON.stringify(r.input.slice(1)).includes(persona()));
    assert.ok(!r.instructions);
    assert.equal(r.store,false);
  }
});
