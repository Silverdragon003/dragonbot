import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {installCompanion} from '../../providers/profile.mjs';
import {connectSubscription} from '../../providers/subscription/voice.mjs';
import {transcriptLedger} from '../../providers/realtime/live-model.mjs';
import {transcriptLedger as ledger} from '../../core/sessions/transcript.mjs';

test('the realtime adapter forwards timed speech once and aborts publication on source changes',async t=>{
  assert.equal(transcriptLedger,ledger);
  installCompanion({callSource:'subscription',name:'测试伙伴',personality:'只用虚构台词。'});
  const client=new EventEmitter(),ctrl=new AbortController(),closed=Promise.withResolvers();
  const writing=Promise.withResolvers(),release=Promise.withResolvers();
  t.after(()=>{release.resolve();ctrl.abort();});
  const notify=(method,data)=>client.emit('notice','thread/realtime/'+method,data);
  client.start=client.close=async()=>{};
  client.thread=async()=>{client.threadId='mock';};
  client.rpc=async(method,data,options)=>{
    if(method==='thread/realtime/start')notify('sdp',{sdp:'v=0\r\nm=audio 9'});
    if(method==='thread/realtime/appendText'&&data.text.startsWith('当前镜头')){
      writing.resolve(options.signal);
      await release.promise;
    }
    return {};
  };
  let time=0;
  const live=await connectSubscription({client,sdp:'offer',context:{},signal:ctrl.signal,now:()=>time,
    remember:true,onClosed:closed.resolve,describe:async image=>image});
  const word={role:'user',delta:'去哪儿？',eventId:'start',itemId:'question'};
  const answer={role:'assistant',text:'去海边。',item_id:'response'};
  time=100;
  notify('transcript/delta',word);notify('transcript/delta',word);
  notify('transcript/done',{role:'user',itemId:'question',text:word.delta});
  notify('transcript/done',{role:'user',itemId:'question',text:word.delta});
  time=750;
  notify('transcript/done',answer);notify('transcript/done',answer);
  const {sight}=live;
  assert.ok(sight.setView({version:1,on:true}));
  const ticket=sight.ask(),labels=[];
  const stale=sight.frame({version:1,ticket,packet:'一把旧伞'},
    {openImage:(packet,label)=>{labels.push(label);return packet;}});
  const writingSignal=await writing.promise;
  assert.deepEqual(labels,['sight:1:'+ticket]);
  assert.ok(sight.setView({version:2,on:true,screen:true}));
  assert.ok(writingSignal.aborted);
  release.resolve();
  assert.equal(await stale,false);
  assert.equal(sight.scene,'');
  live.close();
  assert.deepEqual(await closed.promise,{graceful:true,turns:[{user:word.delta,assistant:answer.text}]});
});
