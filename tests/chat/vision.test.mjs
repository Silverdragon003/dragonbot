import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {QQBot} from '@tencent-connect/qqbot-nodejs';
import {dispatchEvent} from '@tencent-connect/qqbot-nodejs/protocol';
import {readPictures,pictures,PictureError} from '../../plugins/qq/vision.mjs';
import {createDialogue} from '../../apps/server/dialogue.mjs';
const example={content_type:'image/png',url:'https://multimedia.nt.qq.com.cn/download?fixture=true'};
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64');
test('QQ image-only C2C message routes to vision. No model call or transfer for strangers. Only the caption and scene are available for encrypted chat resumption.',async()=>{
  const sdk=new QQBot({appId:'123456',appSecret:'dummy'});
  const queries=[],sent=[];
  let fetches=0,saved;
  const d=createDialogue({owner:'owner',report:()=>{},
    openStorage:()=>({load:()=>null,save:v=>{saved=JSON.stringify(v);}}),
    readImages:items=>readPictures(items,{request:async()=>{fetches++;return new Response(png);}}),
    ask:async(h,t,c)=>{queries.push({h,t,c});return {out:'懂了！',scene:'工位的梗',notes:[{text:'无效',quote:'工位'}]};},
    send:async(t,s)=>sent.push({t,s})});
  d.ready();sdk.on('message',(_,m)=>d.handle(m));
  for(const [id,who] of [['1','other'],['2','owner']]){
    const ev=dispatchEvent('C2C_MESSAGE_CREATE',{author:{user_openid:who},id,content:'',attachments:[example],timestamp:new Date().toISOString()},'offline');
    await sdk.handleInboundMessage(ev.msg);
  }
  assert.equal(fetches,1);assert.equal(queries.length,1);
  assert.match(queries[0].c.images[1].image_url,/^data:image\/png;base64,/);
  assert(!JSON.stringify(queries).includes('qq.com'));
  assert.deepEqual(sent,[{t:{scope:'c2c',targetId:'owner',msgId:'2'},s:'懂了！'}]);
  const follow=dispatchEvent('C2C_MESSAGE_CREATE',{author:{user_openid:'owner'},id:'3',content:'笑点在哪？',timestamp:new Date().toISOString()},'offline');
  await sdk.handleInboundMessage(follow.msg);
  assert.match(queries[1].h[0].content,/工位的梗/);
  assert(!JSON.stringify(queries[1]).includes('base64'));
  assert(!/base64|qq\.com/.test(saved));
  const {turns,...profile}=JSON.parse(saved);
  assert.match(turns[0].user,/工位的梗/);
  assert(!JSON.stringify(profile).includes('工位'));
});
test('Image type, byte limits and CDN checks run before model upload',async()=>{
  assert.equal(pictures({attachments:[example,{content_type:'voice'}, {filename:'meme.GIF'}]}).length,2);
  const never=async()=>assert.fail('unexpected download');
  await assert.rejects(readPictures(Array(5).fill(example),{request:never}),/10 MB/);
  await assert.rejects(readPictures([{...example,size:40000000}],{request:never}),/10 MB/);
  for(const url of ['file:///secret','http://127.0.0.1/','https://multimedia.nt.qq.com.cn.example.org/path']){
    await assert.rejects(readPictures([{url}],{request:never}),PictureError);
  }
  await assert.rejects(readPictures([example],{request:async()=>new Response('not a picture',{headers:{'content-type':'image/jpeg'}})}),PictureError);
  await assert.rejects(readPictures([example],{request:async()=>new Response(png,{headers:{'content-length':'40000000'}})}),/10 MB/);
});
test('A QQ download credential is only passed to the exact trusted endpoint, never across redirects',async()=>{
  const events=[];
  const request=async(u,opts)=>{
    events.push([u.hostname,opts.headers.Authorization]);
    if(events.length===1)return new Response(null,{status:403});
    if(events.length===2)return new Response(null,{status:302,headers:{Location:'https://gchat.qpic.cn/file'}});
    return new Response(png);
  };
  await readPictures([example],{request,token:async()=>'offline'});
  assert.deepEqual(events,[['multimedia.nt.qq.com.cn',undefined],['multimedia.nt.qq.com.cn','QQBot offline'],['gchat.qpic.cn',undefined]]);
});
test('Unavailable attachments do not lead to made-up descriptions',async()=>{
  let calls=0;const replies=[];
  const d=createDialogue({owner:'owner',report:()=>{},send:async(t,s)=>replies.push(s),
    ask:async()=>{calls++;},readImages:async()=>{throw new Error('no');}});
  await d.handle({kind:'c2c',author:{id:'owner'},messageId:'1',attachments:[example],replyTarget:{scope:'c2c',targetId:'owner',msgId:'1'},content:'好笑吗'});
  assert.equal(calls,0);assert.match(replies[0],/原图/);
});
