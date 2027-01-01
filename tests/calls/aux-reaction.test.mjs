import assert from 'node:assert/strict';
import test from 'node:test';
import {avatarDefaults} from '../../apps/call/avatar.mjs';
import {createAuxReactions,judgeReaction,reactionPayload} from '../../providers/realtime/aux-reaction.mjs';
import {createProvider} from '../../providers/llm/provider.mjs';
import {deepseekEndpoint,officialEndpoint,parseCompanion} from '../../providers/profile.mjs';
import {CodexSession} from '../../providers/subscription/codex.mjs';

const settings={
  expressions:{face_1:{kind:'param',id:'ParamCheek'},face_2:{kind:'preset',id:'shy'},annoyed:{kind:'off'}},
  gestures:{move_1:{kind:'motion',index:6},nod:{kind:'off'}},
  rules:{expressions:{
    face_1:{name:'脸红',when:'对方夸奖她',side:'input'},
    face_2:{name:'已停用',when:'对方笑了',side:'input',enabled:false}},
  gestures:{move_1:{name:'挥手',when:'她说晚安',side:'output'},
    tilt:{when:'她提出问题',side:'output'},move_2:{name:'孤立',when:'缺少绑定',side:'both'}}}
};
const {input,output,ids}=createAuxReactions(settings,'full');
const cue={expression:'face_1',gesture:'none',intensity:'medium'};
const message=data=>({type:'message',content:[{type:'output_text',text:JSON.stringify(data)}]});
const result={status:'completed',output:[message(cue)],usage:{input_tokens:91,output_tokens:19,
  input_tokens_details:{cached_tokens:3,cache_write_tokens:8}}};
const bill={tokens:110,usage:{input:91,cached:3,written:8}};

test('listen and speak allowlists project the selected avatar without resource names or other-side rules',()=>{
  const heard=JSON.stringify(reactionPayload(input,'你穿这身真好看！'));
  const said=JSON.stringify(reactionPayload(output,'晚安。'));
  assert.match(heard,/脸红.*对方夸奖她/);
  assert.match(said,/挥手.*她说晚安/);
  assert.doesNotMatch(heard,/move_1|挥手|晚安|tilt|提出问题/);
  assert.doesNotMatch(said,/face_1|脸红|夸奖/);
  assert.doesNotMatch(heard+said,/ParamCheek|motion|index|face_2|已停用|孤立|move_2|annoyed|nod|tail_wag/);
  assert.ok(ids.expression.includes('face_1'));
  assert.ok(ids.gesture.includes('move_1'));
  assert.doesNotMatch(JSON.stringify(ids),/脸红|挥手/);
  const defaults=createAuxReactions(undefined,'full');
  assert.equal(defaults.ids.expression.length,9);
  assert.equal(defaults.ids.gesture.length,6);
  const whale=createAuxReactions(avatarDefaults('whale'),'full');
  for(const menu of [whale.input,whale.output]){
    assert.ok(menu.ids.gesture.includes('tail_wag'));
    assert.match(menu.prompt,/美食/);
    assert.doesNotMatch(menu.prompt,/ParamTailSway/);
  }
  const reduced=createAuxReactions(settings,'reduced');
  assert.deepEqual(reduced.ids.gesture,['none']);
  assert.doesNotMatch(reduced.output.prompt,/挥手/);
  assert.equal(createAuxReactions(settings,'hidden'),undefined);
  assert.equal(createAuxReactions({...settings,intensity:0},'full'),undefined);
});

test('unavailable, blank, sensitive and aborted inputs are not dispatched',async()=>{
  const send=()=>assert.fail('unexpected model request');
  for(const text of [null,'','   ','https://test.invalid/','银行卡号是 12345678']){
    assert.equal((await judgeReaction('',input,text,{send})).tokens,0);
  }
  assert.equal((await judgeReaction('',undefined,'你好',{send})).tokens,0);
  await assert.rejects(judgeReaction('',input,'你好',{send,signal:AbortSignal.abort()}),{name:'AbortError'});
});

test('only a valid side-specific reaction leaves the worker, but invalid results still report usage',async()=>{
  const judge=(value,menu=input)=>judgeReaction('',menu,'你穿这身真好看！',{send:async()=>value});
  assert.deepEqual(await judge({...result,output:[message({...cue,unused:'discard me'})]}),{...bill,reaction:cue});
  assert.deepEqual(await judge(result,output),bill);
  for(const value of [null,{...cue,gesture:'nod'},{...cue,expression:'toString'},{...cue,intensity:['high']},
    {...cue,gesture:'move_1'},{...cue,expression:'face_2'}]){
    assert.deepEqual(await judge({...result,output:[message(value)]}),bill);
  }
  for(const invalid of [{status:'failed'},{status:'incomplete'},{output:[{...message(cue),status:'incomplete'}]},
    {output:[{type:'message',content:[{type:'refusal',refusal:'no'}]}]},
    {output:[{type:'message',content:[{type:'output_text',text:'oops'}]}]}]){
    assert.deepEqual(await judge({...result,...invalid}),bill);
  }
  let attempts=0;
  await assert.rejects(judgeReaction('',input,'早上好',{send:async()=>{attempts++;throw Error('offline');}}),/offline/);
  assert.equal(attempts,1);
});

test('reaction jobs use the configured auxiliary key and model even outside an active call scope',async()=>{
  for(const [source,model,host,token] of [
    ['api','gpt-6-luna',officialEndpoint,'openai-key'],
    ['deepseek','deepseek-v4-pro',deepseekEndpoint,'deep-key'],
    ['custom','custom-aux','http://localhost:8000/v1','custom-key']
  ]){
    const p=parseCompanion({name:'测试伙伴',personality:'私有人设',voiceStyle:'私人声线',
      chatSource:'subscription',callSource:'deepseek',auxSource:source,auxModel:model,apiCallEffort:'low',
      customEndpoint:host,customProtocol:'responses'});
    const send=createProvider(p,'custom-key',async(url,opts)=>{
      assert.equal(url,host+'/responses');
      assert.equal(opts.headers.Authorization,'Bearer '+token);
      const body=JSON.parse(opts.body);
      assert.equal(body.model,model);
      if(source!=='custom')assert.equal(body.reasoning.effort,'low');
      assert.equal(body.text.format.name,'avatar_reaction');
      assert.equal(body.input.length,2);
      assert.equal(body.input[1].content,'你穿这身真好看！');
      assert.doesNotMatch(opts.body,/测试伙伴|私有人设|私人声线|openai-key|deep-key|custom-key/);
      return Response.json({...result,usage:{...result.usage,total_tokens:110}});
    },null,'deep-key');
    assert.deepEqual(await judgeReaction('openai-key',input,'你穿这身真好看！',{send}),{...bill,reaction:cue});
  }
});

test('subscription reactions select the call model and its effort, not the chat or paid API model',async t=>{
  t.mock.method(CodexSession.prototype,'start',async function(){this.threadId='offline';});
  t.mock.method(CodexSession.prototype,'thread',async({model,effort})=>{
    assert.equal(model,'call-choice');assert.equal(effort,'medium');
  });
  t.mock.method(CodexSession.prototype,'rpc',async function(method,params){
    assert.equal(method,'turn/start');
    assert.equal(params.effort,'medium');
    assert.deepEqual(params.outputSchema,input.format.schema);
    assert.doesNotMatch(JSON.stringify(params),/paid-key|chat-choice/);
    this.emit('notice','thread/tokenUsage/updated',{tokenUsage:{last:{totalTokens:105,inputTokens:91,cachedInputTokens:3}}});
    this.emit('notice','turn/completed',{turn:{status:'completed',items:[{type:'agentMessage',text:JSON.stringify(cue)}]}});
    return {};
  });
  const p=parseCompanion({chatSource:'subscription',callSource:'subscription',auxSource:'subscription',
    subscriptionCallModel:'call-choice',subscriptionChatModel:'chat-choice',subscriptionCallEffort:'medium'});
  const send=createProvider(p,'',()=>assert.fail('paid request'));
  assert.deepEqual(await judgeReaction('paid-key',input,'你穿这身真好看！',{send}),
    {reaction:cue,tokens:105,usage:{input:91,cached:3,written:0}});
});
