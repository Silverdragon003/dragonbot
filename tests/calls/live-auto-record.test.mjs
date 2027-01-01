import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createCalls,recordingMode} from '../../apps/call/live.mjs';
import {createDialogue} from '../../apps/server/dialogue.mjs';
import {initial} from '../../core/memory/memory.mjs';
import {openVault} from '../../platform/storage/vault.mjs';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,readdirSync,rmdirSync,unlinkSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

test('recording is opt-in, per owner, and separate from messages, memories and voice selection',async()=>{
  const t=Date.UTC(2026,11,17,10);
  const db=new Map(), reports=[], hooks=[];
  let fail=false;
  function connect(owner='a'){
    return createDialogue({
      owner,now:()=>t,voiceFactory:api=>{hooks.push(api);return {stop(){}};},
      openStorage:id=>({load:()=>structuredClone(db.get(id)??initial(t)),
        save:data=>{if(fail)throw Error('disk');db.set(id,structuredClone(data));}}),
      report:(name,stats)=>reports.push({name,...stats}),
      send(){assert.fail('setting must be local');},ask(){assert.fail('no model needed');},
      recall:{mode:'local',prune(){},search:async()=>[]}
    });
  }
  let bot=connect();
  const get=()=>hooks.at(-1).recordingDefault();
  assert.equal(get(),'off');
  assert.equal(bot.configure('autoRecord','video'),'unavailable');
  bot.ready();
  const old=structuredClone(db.get('a'));
  assert.equal(get(),'off');
  assert.equal(reports.at(-1).autoRecord,'off');
  for(const invalid of [null,undefined,1,true,false,'on','video ','AUDIO',{},['video']]){
    assert.equal(recordingMode(invalid),'off');
    assert.equal(bot.configure('autoRecord',invalid),'invalid');
  }
  for(const mode of ['audio','off','video']){
    assert.equal(bot.configure('autoRecord',mode),'ok');
    assert.equal(get(),mode);
    assert.equal(reports.at(-1).name,'preferences');
    assert.equal(reports.at(-1).autoRecord,mode);
    assert.deepEqual(db.get('a'),{...old,autoRecord:mode});
    assert(!('autoRecord' in await hooks.at(-1).readContext()));
  }
  bot.disconnect();assert.equal(get(),'off');
  bot=connect('b');bot.ready();assert.equal(get(),'off');bot.disconnect();
  bot=connect();bot.ready();assert.equal(get(),'video');
  fail=true;
  assert.equal(bot.configure('autoRecord','audio'),'storage');
  assert.equal(db.get('a').autoRecord,'video');assert.equal(get(),'off');
  bot.disconnect();
  fail=false;db.set('a',{...old,autoRecord:'invalid'});
  bot=connect();bot.ready();assert.equal(get(),'off');
  bot.disconnect();
});

test('the installed storage format restores the choice after a cold start',t=>{
  const dir=mkdtempSync(join(tmpdir(),'astra-call-test-')),key=randomBytes(32);
  t.after(()=>{
    for(const f of readdirSync(dir))if(/^memory-[a-f0-9]+\.enc$/.test(f))unlinkSync(join(dir,f));
    rmdirSync(dir);
  });
  let current;
  function start(){
    const bot=createDialogue({
      owner:'dummy',openStorage:owner=>openVault(dir,key,'demo',owner),
      voiceFactory:hooks=>{current=hooks.recordingDefault;return {stop(){}};},
      report(){},recall:{mode:'local',prune(){},search:async()=>[]}
    });
    bot.ready();
    return bot;
  }
  let bot=start();
  for(const chosen of ['video','audio','off']){
    assert.equal(bot.configure('autoRecord',chosen),'ok');
    bot.disconnect();bot=start();
    assert.equal(current(),chosen);
  }
  bot.disconnect();
});

const offer='v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=fingerprint:sha-256 F1:02\r\na=ice-ufrag:uFrG\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n';
for(const [label,before,request,after,want] of [
  ['off by default',undefined,'video',undefined,undefined],
  ['audio confirmed','audio','audio','audio','audio'],
  ['video confirmed','video','video','video','video'],
  ['opt-out or old client','video',undefined,'video',undefined],
  ['disabled on PC during setup','video','video','off',undefined],
  ['PC changed audio to video','audio','audio','video',undefined],
  ['PC changed video to audio','video','video','audio',undefined],
  ['invalid client choice','video',true,'video',undefined],
  ['setting unavailable','error','audio','error',undefined]
]){
  test('automatic recording with '+label,async t=>{
    let mode=before,reads=0,providerOpts;
    const calls=createCalls({
      key:'mock',readContext:()=>({}),available:()=>false,
      recordingDefault:before===undefined?undefined:()=>{reads++;if(mode==='error')throw Error('unavailable');return mode;},
      expose:async({port})=>({origin:'http://127.0.0.1:'+port,stop(){}}),
      provider:async opts=>{providerOpts=opts;mode=after;return {sdp:'mock',close(){}};}
    });
    t.after(()=>calls.stop());
    const {origin,hash}=new URL(await calls.invite());
    const token=hash.slice(1);
    const post=(path,data)=>fetch(origin+'/api/'+path,{method:'POST',
      headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify(data)});
    assert.equal((await post('check',{token:'invalid'})).status,410);
    assert.equal(reads,0);
    const check=await post('check',{token});
    assert.equal(check.status,200);
    assert.equal((await check.json()).autoRecord,recordingMode(before));
    const response=await post('session',{token,control:'a'.repeat(48),sdp:offer,mode:'native',autoRecord:request});
    assert.equal(response.status,201);
    const confirmed=await response.json();
    assert.equal(confirmed.autoRecord,want);
    assert.equal(Object.hasOwn(confirmed,'autoRecord'),want!==undefined);
    assert.equal(providerOpts.remember,false);
    assert(!Object.hasOwn(providerOpts,'autoRecord'));
    assert.equal((await post('check',{token})).status,410);
  });
}
