import {test} from 'node:test';
import assert from 'node:assert/strict';
import {localSession} from '../../core/sessions/local-input.mjs';
import {createSightSession,sightConversation} from '../../core/sessions/sight.mjs';
import {transcriptLedger,transcriptStream} from '../../core/sessions/transcript.mjs';

function local(recognize){
  const ctrl=new AbortController(),heard=[],opened=[],closed=[];
  let time=0;
  const session=localSession({recognizer:{recognize,close(){}},timing:true,now:()=>time,
    hybrid:{listen:event=>heard.push(event),stop(){}},signal:ctrl.signal,onClosed:r=>closed.push(r)});
  const hear=(seq,phrase=seq,more=false,read=()=>{
    const pcm=new Uint8Array(3200).fill(1);
    opened.push(pcm);return pcm;
  })=>{
    time+=100;
    return session.hear({seq,phrase,more},read);
  };
  return {session,hear,heard,opened,closed,ctrl};
}

test('one utterance commits once, only after the last packet, even when its final packet is renumbered',async()=>{
  const words=['日落','的时候','去哪儿？','去哪儿？'];
  const f=local(()=>words.shift());
  assert.ok(await f.hear(1,1,true));
  assert.equal(await f.hear(1,1,true),false);
  assert.ok(await f.hear(2,1,true));
  assert.equal(f.heard.length,0);
  assert.ok(await f.hear(3,1));
  assert.equal(await f.hear(4,1),false);
  assert.ok(await f.hear(5));
  assert.equal(await f.hear(6,1),false);
  assert.deepEqual(f.heard.map(e=>[e.delta,e.measure.seq]),[['日落的时候去哪儿？',3],['去哪儿？',5]]);
  assert.equal(f.heard[0].start_ms,0);
  assert.equal(f.heard[0].end_ms,400);
  assert.equal(f.opened.length,4);
  assert.ok(f.opened.every(pcm=>pcm.every(byte=>byte===0)));
  f.session.close();f.session.close();
  assert.deepEqual(f.closed,[{graceful:true,turns:[]}]);
});

test('an unopened packet may retry, but decoder failures and hangup cannot leak unfinished speech',async()=>{
  const late=Promise.withResolvers(),decoding=Promise.withResolvers();
  const words=[()=> '旧句',()=>{throw Error('lost');},()=> '新句',()=>{decoding.resolve();return late.promise;}];
  const f=local(()=>words.shift()());
  assert.equal(await f.hear(1,1,true,()=>null),false);
  assert.ok(await f.hear(1,1,true));
  assert.equal(await f.hear(2,1,true),false);
  assert.equal(await f.hear(3,1),false);
  assert.ok(await f.hear(4));
  const finishing=f.hear(5);
  await decoding.promise;
  f.ctrl.abort();f.session.close();
  late.resolve('迟到了');
  assert.equal(await finishing,false);
  assert.deepEqual(f.heard.map(e=>e.delta),['新句']);
  assert.ok(f.opened.every(pcm=>pcm.every(byte=>byte===0)));
});

test('streamed, final-only and superseded transcripts stay separate for each role and each call',()=>{
  const a=transcriptStream(),b=transcriptStream();
  const first={role:'user',itemId:'one',eventId:'a',text:'看看'};
  assert.deepEqual(a.push(first),{delta:'看看'});
  assert.equal(a.push(first),undefined);
  assert.deepEqual(a.push({...first,eventId:'b'}),{delta:'看看'});
  assert.deepEqual(a.push({role:'assistant',itemId:'one',text:'好',final:true}),{delta:'好'});
  const done={...first,eventId:'c',text:'看看看看',final:true};
  assert.deepEqual(a.push(done),{delta:''});
  assert.equal(a.push({...done,eventId:'d'}),undefined);
  assert.deepEqual(b.push(done),{delta:done.text});
  assert.deepEqual(a.push({...done,eventId:'e',itemId:'two'}),{delta:done.text});
  a.push({role:'user',text:'被打断的',itemId:'three'});
  a.push({role:'user',text:'下一句',itemId:'four'});
  assert.equal(a.push({role:'user',text:'旧终帧',itemId:'three',final:true}),undefined);
  assert.deepEqual(a.push({role:'user',itemId:'four',final:true}),{delta:''});
  a.clear();
  assert.deepEqual(a.push(done),{delta:done.text});
});

test('the ledger pairs only timed speech, keeps delegation ephemeral and isolates redacted exchanges',()=>{
  const stored=transcriptLedger(),privateCall=transcriptLedger({remember:false});
  const push=(id,role,delta,start,end=start+40)=>{
    const event={event_id:id,type:'session.'+role+'_transcript.delta',delta,start_ms:start,end_ms:end};
    for(const stream of [stored,privateCall])stream.append(event);
  };
  push('bad','input','过时',200,40);
  push('a','input','去哪儿？',100);
  push('b','input','现在',0);
  push('a','input','去哪儿？',100);
  push('c','output','去海边。',600);
  push('d','input','验证码是',3100);
  push('e','input','123456',3150);
  push('f','output','没听见',3400);
  push('g','input','看见日落了吗？',5500);
  const history=[{user:'现在去哪儿？',assistant:'去海边。'}];
  assert.deepEqual(stored.resume(),history);
  assert.deepEqual(privateCall.resume(),[]);
  assert.deepEqual(privateCall.request(),{question:'看见日落了吗？',history});
  privateCall.clear();
  assert.equal(privateCall.request(),null);
});

test('visual hints use this call only, filtering sensitive words split across transcripts',()=>{
  const log=sightConversation();
  log.speech('user','那是');log.speech('user','小雨。');log.speech('assistant','这只小猫？');
  log.speech('user','验证码是');log.speech('user','123456');log.speech('assistant','不应传给画面');
  log.speech('user','它去哪儿了？');
  assert.deepEqual(log.snapshot(),{recent:[{user:'那是小雨。',assistant:'这只小猫？'}],currentUser:'它去哪儿了？'});
  log.clear();
  assert.deepEqual(log.snapshot(),{recent:[],currentUser:''});
});

test('already aborted and concurrently aborted utterances revoke unused visual tickets synchronously',async()=>{
  const call=new AbortController(),turn=new AbortController();
  const sight=createSightSession({signal:call.signal,describe:image=>image});
  sight.setView({on:true,version:1});
  const first=sight.ask();
  const waiting=sight.forTurn(first,turn.signal);
  turn.abort();
  let opened=0;
  const upload=ticket=>sight.frame({version:1,ticket},()=>{opened++;return '过期';});
  assert.equal(await upload(first),false);
  assert.equal(await waiting,'');
  const second=sight.ask();
  assert.equal(await sight.forTurn(second,turn.signal),'');
  assert.equal(await upload(second),false);
  assert.equal(opened,0);
  call.abort();
});

test('a source switch while decoding, describing or publishing cannot replace a newer still',async()=>{
  for(const stage of ['decode','describe','publish']){
    const call=new AbortController(),old=Promise.withResolvers(),started=Promise.withResolvers();
    const observed=[],sent=[];
    let time=100;
    const pause=async(signal,value)=>{
      started.resolve(signal);await old.promise;return value;
    };
    const sight=createSightSession({signal:call.signal,now:()=>time,
      describe:(image,meta,abort,context)=>{
        observed.push({meta,context});
        return meta.version===1&&stage==='describe'?pause(abort,image):image;
      },
      publish:async(frame,abort)=>{
        if(!frame)return;
        if(frame.version===1&&stage==='publish')await pause(abort);
        if(!abort.aborted)sent.push(frame);
      }});
    assert.ok(sight.setView({on:true,version:1}));
    const first=sight.ask(),waiting=sight.forTurn(first,call.signal);
    const late=sight.frame({version:1,ticket:first},abort=>stage==='decode'?pause(abort,'过时的画面'):'过时的画面');
    const cancelled=await started.promise;
    assert.ok(sight.setView({on:true,screen:true,version:2}));
    assert.ok(cancelled.aborted);
    assert.equal(await waiting,'');
    assert.equal(sight.setView({on:true,version:1}),false);
    assert.equal(sight.setView({on:true,version:2}),false);
    time=450;
    const ticket=sight.ask(),image='屏幕上有小猫';
    assert.ok(await sight.frame({version:2,ticket},()=>image));
    assert.equal(observed.at(-1).context.previous,'');
    assert.deepEqual(sent,[{source:'screen',version:2,id:ticket,at:450,text:image}]);
    old.resolve();
    assert.equal(await late,false);
    assert.match(await sight.forTurn(ticket,call.signal),/屏幕上有小猫/);
    assert.doesNotMatch(sight.recollections(),/过时的画面/);
    assert.equal(sight.scene,image);
    call.abort();
    assert.equal(sight.scene,'');
    assert.equal(sight.visible,false);
  }
});
