import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as tick,setTimeout as wait} from 'node:timers/promises';
import {speechGate} from '../../core/audio/live-interruption.mjs';
import {conversation} from '../../apps/call/live-hybrid.mjs';
import {liveJapanese} from '../../apps/call/live-japanese.mjs';

const fragment=(i,delta,ms=200)=>({event_id:'evt'+i,delta,start_ms:i*200,end_ms:i*200+ms});
const playing={busy:true,ja:'銀竜の宝物は、ちゃんと守るからね。'};
const clip={sound:'ZmFrZQ==',duration:2400,fmt:'mp3'};
const firstJa='金貨は私が守ってあげるよ。';

test('overlap ignores noise, fillers, laughter, and echoed Japanese without creating a deferred question',()=>{
  for(const sound of [' 嗯。','对对对','啊','哦，原来如此。','嗯嗯嗯嗯','好呀','哈哈哈哈哈','[noise]','（咳嗽声）','[music]','uh-huh','mm-hmm','yeah','咳咳','你继续','我在听','うんうん','そうだね','...']){
    const g=speechGate();
    for(let i=0;i<6;i++)assert.equal(g.push(fragment(i,sound),playing),undefined,sound);
    assert.equal(g.atBoundary(),undefined,sound);
  }
  const g=speechGate();
  for(const [i,x] of ['銀竜の','宝物は、','ちゃんと','守るから','ね。'].entries())assert.equal(g.push(fragment(i,x),playing),undefined);
  assert.equal(g.atBoundary(),undefined);
  g.rememberVoice(playing.ja);
  assert.equal(g.push(fragment(23,'ちゃんと守るからね。')),undefined);
  assert.equal(g.push(fragment(24,'好。')).delta,'好。');
  assert.equal(g.push(fragment(25,'嗯。')).delta,'嗯。');
  assert.equal(g.push(fragment(26,'[noise]')),undefined);
  g.clear();assert.ok(g.push(fragment(27,'ちゃんと守るからね。')));
});

test('a clear stop bypasses minimum duration, including across fragments',()=>{
  for(const word of ['等一下','暂停','别说了','停！','请你先停下','等等','先听我说','打住','不对','先等会儿','Stop!','ちょっと待って','不用说了']){
    const g=speechGate();assert.ok(g.push(fragment(1,word),playing),word);
  }
  const g=speechGate();
  assert.equal(g.push(fragment(1,'等'),playing),undefined);
  assert.deepEqual(g.push(fragment(2,'一下'),playing),{...fragment(2,'等一下'),start_ms:200});
});

test('only contiguous voiced intervals count, not quiet gaps, duplicate timestamps or a single click',()=>{
  const g=speechGate();
  assert.equal(g.push(fragment(0,'我想'),playing),undefined);
  assert.equal(g.push(fragment(1,'跟你'),playing),undefined);
  assert.equal(g.push(fragment(1,'说'),playing),undefined);
  assert.equal(g.push(fragment(2,'一件'),playing),undefined);
  assert.equal(g.push(fragment(3,'事'),playing).delta,'我想跟你说一件事');
  assert.equal(g.push(fragment(4,'哈',1900),playing),undefined);
  assert.equal(g.push(fragment(17,'我想'),playing),undefined);
  assert.equal(g.push(fragment(22,'出门'),playing),undefined);
  assert.equal(g.atBoundary().delta,'出门');
  assert.equal(g.atBoundary(),undefined);
});

function setup(t,direct) {
  const abort=new AbortController(),asked=[],synth=[];
  const voice={ready:Promise.resolve(clip),close(){},speak:async(ja,tone,signal)=>{
    synth.push({ja,signal});return clip;
  }};
  const o={voice,signal:abort.signal,remember:true,settleMs:12,waitMs:110,captionGrace:0,
    translate:async ja=>({out:'字幕'+ja}),delegate:async({question})=>{
      asked.push(question);return {ja:firstJa,out:'我帮你守金币。'};
    }};
  const c=direct?liveJapanese(o):conversation(o);
  t.after(()=>abort.abort());
  async function read(type){
    let n=-1;
    for(let i=0;i<10;i++){
      const r=await c.poll(n);if(!r)break;
      n=r.seq;
      if(r.value.type===type)return r.value;
    }
    throw Error('Missing '+type);
  }
  const begin=m=>assert(c.control({action:'began',id:m.id}));
  const done=m=>assert(c.control({action:'played',id:m.id}));
  async function start(){
    c.start();c.listen(fragment(1,'帮我守着金币'));
    if(direct)c.output(fragment(2,firstJa));
    const item=await read('speak');begin(item);return item;
  }
  return {c,read,start,asked,synth,begin,done};
}

for(const direct of [true,false]){
  const label=direct?'live-ja':'hybrid';
  test(label+' keeps the active clip and memory through backchannels, punctuation and echo',async t=>{
    const {c,start,done,synth,asked}=setup(t,direct),m=await start();
    const v=c.version;
    ['嗯','嗯。','…','[noise]','对对','金貨は','私が守って','あげるよ。','嗯嗯'].forEach((x,i)=>c.listen(fragment(i+3,x)));
    await tick();assert.equal(c.version,v);assert.equal(synth[0].signal.aborted,false);
    done(m);await wait(28);assert.equal(synth.length,1);
    assert.equal(c.resume().length,1);assert.equal(c.resume()[0].user,'帮我守着金币');
    assert.equal(asked.length,direct?0:1);
  });
  test(label+' lets a short follow-up wait for the current clip; a one-word answer while idle still counts',async t=>{
    const {c,start,done,begin,read,asked}=setup(t,direct),m=await start();
    const v=c.version;c.listen(fragment(3,'真的'));c.listen(fragment(4,'吗？'));
    assert.equal(v,c.version);done(m);
    if(direct)c.output(fragment(6,'もちろん。'));
    const n=await read('speak');begin(n);done(n);
    assert.equal(c.resume()[1].user,'真的吗？');
    c.listen(fragment(8,'好。'));if(direct)c.output(fragment(9,'うん。'));
    const x=await read('speak');begin(x);done(x);
    assert.equal(c.resume()[2].user,'好。');
    if(!direct)assert.deepEqual(asked,['帮我守着金币','真的吗？','好。']);
  });
  test(label+' a sustained new turn cancels stale work once and retains all accepted words',async t=>{
    const {c,start,read,begin,done,synth}=setup(t,direct),m=await start();
    const v=c.version;
    ['我来','告诉你','另外'].forEach((x,i)=>c.listen(fragment(3+i,x)));
    assert.equal(v,c.version);
    c.listen(fragment(6,'一件事'));
    assert.equal(synth[0].signal.aborted,true);
    assert.equal(c.control({action:'played',id:m.id}),false);
    assert.equal((await read('listening')).heard,'我来告诉你另外一件事');
    if(direct)c.output(fragment(9,'うん、どうぞ。'));
    const x=await read('speak');begin(x);done(x);
    assert.equal(c.resume().length,1);assert.equal(c.resume()[0].user,'我来告诉你另外一件事');
  });
  test(label+' a short split phrase cannot force a cut or erase remembered turns',async t=>{
    const {c,start,read,begin,done}=setup(t,direct),m=await start();done(m);
    assert.equal(c.resume().length,1);
    c.listen(fragment(5,'还有其他事情吗？'));if(direct)c.output(fragment(6,'ないね。'));
    const n=await read('speak');begin(n);
    c.listen(fragment(8,'别'));c.listen(fragment(9,'保'));c.listen(fragment(10,'存'));
    assert.equal(c.resume().length,1);
    assert.equal(c.control({action:'played',id:n.id}),true);
    assert.equal(c.resume().length,2);
  });
}

for(const [word,rest,gap] of [['宝','物は金貨だよ。',803],['この','まま見張ってるよ。',809]]){
  test('a pause after 。'+word+' does not create two separate audio clips',async t=>{
    const ac=new AbortController(),synth=[];
    t.after(()=>ac.abort());
    t.mock.timers.enable({apis:['setTimeout']});
    const c=liveJapanese({signal:ac.signal,voice:{speak:async ja=>{synth.push(ja);return clip;},close(){}},
      translate:async ja=>({out:'字幕'+ja}),captionGrace:0});
    c.start();c.listen(fragment(1,'继续讲故事'));
    c.output(fragment(2,'任せて。'+word));await tick();
    t.mock.timers.tick(gap);await tick();
    c.output(fragment(6,rest));await tick();
    assert.deepEqual(synth,['任せて。',word+rest]);
  });
}

test('overlapped short question and immediate Live answer play in order and pair separately',async t=>{
  const {c,start,read,begin,done,synth}=setup(t,true),m=await start();
  c.listen(fragment(4,'为什么？'));
  c.output(fragment(7,'大事だからね。'));await tick();
  assert.equal(synth.length,2);assert.equal(synth[0].signal.aborted,false);
  done(m);const n=await read('speak');begin(n);done(n);
  assert.deepEqual(c.resume().map(p=>p.user),['帮我守着金币','为什么？']);
});

test('a soft interjection during synthesis never drops a voice packet or its subtitle',async t=>{
  const d=Promise.withResolvers(),ac=new AbortController();
  t.after(()=>ac.abort());
  const c=liveJapanese({signal:ac.signal,voice:{speak:()=>d.promise,close(){}},translate:async()=>({out:'看到啦。'})});
  c.start();c.listen(fragment(1,'看到没'));c.output(fragment(2,'見えたよ。'));
  c.listen(fragment(4,'哈'));c.listen(fragment(5,'哈'));c.listen(fragment(6,'[noise]'));
  d.resolve(clip);await tick();const e=await c.poll(0);
  assert.equal(e.value.type,'speak');assert.equal(e.value.zh,'看到啦。');assert.equal(e.value.end,400);
  c.control({action:'began',id:e.value.id});c.control({action:'played',id:e.value.id});
  assert.deepEqual(c.resume(),[]);
});
