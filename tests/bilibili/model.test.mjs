import {astra} from '../../providers/presets.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createBiliModel} from '../../plugins/bilibili/bili-model.mjs';

const video={title:'机器龙收拾书架',up:'小秋',channel:'科技',about:'从颜色开始。',duration:75,
  comments:['橙色排第二格'],caption:'书都整理好了。',shots:[],cover:'data:image/jpeg;base64,YQ==',
  session:'PRIVATE_COOKIE',owner:'PRIVATE_OWNER'};
const usage={input_tokens:75,input_tokens_details:{cached_tokens:40,cache_write_tokens:5},total_tokens:92};
const bill={usage:{input:75,cached:40,written:5},tokens:92};
const response=value=>({status:'completed',usage,output:[
  {type:'message',content:[{text:JSON.stringify(value)}]},
  {type:'message',phase:'commentary',content:[{text:'not the final answer'}]}
]});
const forbidden=()=>assert.fail('public operation read private state');
const packet=body=>JSON.parse(body.input[1].content[0].text);

test('public picks, comments and replies use only public evidence without resolving private capabilities',async()=>{
  for(const legacy of [false,true]){
    const requests=[];
    const model=createBiliModel({publicBio:legacy?astra.publicBio:undefined,privateInstructions:forbidden,request:async(body,opts)=>{
      requests.push({body,opts});
      return response({choice:1,out:' 这色卡也会读书啊。 ',note:'按颜色排列',extra:'PRIVATE_EXTRA'});
    }});
    for(const mode of ['choose','reply','comment']){
      const job={mode,video,choices:[video],topic:'机器人',message:'这招有用吗？',previous:'能省点时间。',
        get question(){return forbidden();},get context(){return forbidden();},get notes(){return forbidden();}};
      const result=await model(job,{get context(){return forbidden();}});
      const {body,opts}=requests.at(-1);
      assert.equal(opts.timeout,mode==='choose'?15500:40000);
      assert.equal(body.text.format.name,'bili_'+mode);
      assert.equal(body.text.format.strict,true);
      assert.equal(body.tools,undefined);
      assert.equal(body.input[0].content.includes('银龙 Astra'),legacy);
      assert.doesNotMatch(JSON.stringify(body),/PRIVATE_|近期聊天|朋友的问题/);
      const facts=packet(body);
      assert.equal(facts.给你的留言,mode==='reply'?job.message:undefined);
      assert.equal(facts.对方回复的原评论,mode==='reply'?job.previous:undefined);
      if(mode==='choose'){
        assert.equal(body.input[1].content.length,1);
        assert.deepEqual(result,{...bill,choice:1});
      }else{
        assert.equal(body.input[1].content.at(-1).image_url,video.cover);
        assert.deepEqual(result,{...bill,out:'这色卡也会读书啊。',note:'按颜色排列'});
      }
    }
  }
});

test('private video replies see only the last three host-supplied turns, with contact details scrubbed',async()=>{
  const context=[{user:'PRIVATE_OLD',assistant:'太久前的事了'},
    {user:'给我找找',assistant:'好啊'},{user:'https://example.org',assistant:'demo@example.org'},
    {user:'我的号码 12345678901',assistant:'新'.repeat(225)}];
  for(const mode of ['watch','pick','share']){
    const model=createBiliModel({
      privateInstructions:rules=>'本次私聊人格 '+rules,
      request:async(body,opts)=>{
        assert.equal(opts.timeout,40000);
        assert.equal(body.max_output_tokens,mode==='watch'?1800:1000);
        assert.match(body.input[0].content,/本次私聊人格/);
        assert.doesNotMatch(JSON.stringify(body),/PRIVATE_|example\.org|12345678901/);
        assert.deepEqual(packet(body).近期聊天,[['给我找找','好啊'],['[网页]','[邮箱]'],['我的号码 [号码]','新'.repeat(220)]]);
        assert.equal(packet(body).朋友的问题,mode==='watch'?'她拿的什么？':'');
        assert.equal(body.input[1].content.at(-1).image_url,'data:image/jpeg;base64,Yg==');
        return response({out:'一本小说。',note:'颜色'});
      }
    });
    const result=await model({mode,question:'她拿的什么？',context:[{user:'PRIVATE_SPOOF'}],
      video:{...video,shots:[{time:3,image:'data:image/jpeg;base64,Yg=='}]}},
      {context:mode==='watch'?()=>context:context});
    assert.deepEqual(result,{...bill,out:'一本小说。',note:'颜色'});
  }
});

test('unsupported jobs and pre-aborted work never reach the provider; a late reply only returns its usage',async()=>{
  const controller=new AbortController();
  const {signal}=controller;
  let calls=0;
  const model=createBiliModel({privateInstructions:forbidden,request:async(_body,opts)=>{
    calls++;
    assert.equal(opts.signal,signal);
    controller.abort();
    return response({out:'不该看到',note:'或者记住'});
  }});
  for(const mode of ['',undefined,'publish','constructor','__proto__']){
    await assert.rejects(model({mode,video}),/Unsupported video job/);
  }
  assert.deepEqual(await model({mode:'comment',video},{signal}),bill);
  await assert.rejects(model({mode:'watch',video},{signal}),{name:'AbortError'});
  assert.equal(calls,1);
});

test('unconfirmed output, refusals and invalid picks never supply publishable content',async()=>{
  const run=(answer,job)=>createBiliModel({request:async()=>answer})(job);
  for(const choice of [0,2,-1,1.5,'1',null]){
    assert.deepEqual(await run(response({choice}),{mode:'choose',choices:[video]}),{...bill,choice:0});
  }
  for(const answer of [
    {...response({out:'不要发'}),status:'incomplete'},
    {status:'completed',usage,output:[{type:'message',content:[{text:'{'}]}]},
    {status:'completed',usage,output:[{type:'message',content:[{type:'refusal',text:'{"out":"不要发"}'}]}]},
    {status:'completed',usage,output:[]}
  ])assert.deepEqual(await run(answer,{mode:'comment',video}),bill);
});
