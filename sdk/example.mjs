// Run with plain Node.js. No credentials, installed packages, devices or network.
// Hosts choose the storage and model; this example keeps everything in RAM.
import {createCompanion,voiceCaps} from '../core/index.mjs';
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';

export async function runExample(){
  let data;
  const storage={
    load(){return data;},
    save(value){data=value;}
  };
  const events=[];
  const memory=[];
  const options={
    id:'observatory',storage,onEvent:event=>events.push(event),
    async ask(history,text){
      memory.push(history);
      return {out:'听到了，'+text,tokens:7,notes:[]};
    }
  };
  const first=createCompanion(options);
  const other=createCompanion({id:'ocean',ask:async()=>({out:'今天去看海。'})});
  first.start();
  other.start();
  await first.chat('周末去看星星。');
  const native=await first.openCall();
  assert.equal(native.context.turns.at(-1).user,'周末去看星星。');
  const user={type:'session.input_transcript.delta',start_ms:20,end_ms:600,event_id:'first',delta:'改成周日吧。'};
  native.transcript(user);
  native.transcript(user);
  native.transcript({type:'session.output_transcript.delta',start_ms:720,end_ms:1600,event_id:'next',delta:'周日见。'});
  await native.close();
  await native.close();
  assert.equal(first.status().turns,2);
  const off=await first.openCall({remember:false});
  off.transcript({...user,delta:'这次不留记录。'});
  off.transcript({type:'session.output_transcript.delta',start_ms:700,end_ms:1200,delta:'好。'});
  await off.close();
  assert.equal(first.status().turns,2);

  // The test voice produces two silent, 125 ms mono PCM chunks at 24 kHz.
  const voice={
    capabilities:voiceCaps({streaming:true,interruptible:true}),
    async *synthesize(job,output,signal){
      assert.equal(output,'pcm24');
      assert.equal(job.language,'zh');
      for(let index=0;index<2;index++){
        signal.throwIfAborted();
        yield {kind:'pcm',index,bytes:new Uint8Array(6000)};
      }
      yield {kind:'done',totalSamples:6000};
    },
    async release(){}
  };
  const speech=await first.openCall({voice,pcmPlayback:true});
  speech.listen({event_id:'utterance',start_ms:0,end_ms:500,delta:'记得带望远镜。'});
  let cursor=-1,id,chunks=0;
  while(true){
    const snapshot=await speech.poll(cursor);
    assert.ok(snapshot,'expected a playback packet');
    const {seq,value}=snapshot;
    cursor=seq;
    assert.notEqual(value.type,'error');
    if(value.type!=='pcm')continue;
    if(!id){
      id=value.id;
      assert.equal(speech.control({id:'old',action:'played'}),false);
      assert.equal(speech.control({id,action:'began'}),true);
      assert.equal(first.status().turns,2);
    }
    chunks+=value.chunks.length;
    if(value.done)break;
  }
  assert.equal(chunks,2);
  assert.equal(speech.control({id,action:'played'}),true);
  assert.equal(speech.control({id,action:'played'}),false);
  await speech.close();
  assert.equal(first.status().turns,3);
  assert.equal(other.status().turns,0);
  await first.stop();
  await other.stop();

  const reloaded=createCompanion(options);
  reloaded.start();
  await reloaded.chat('刚才说到哪儿了？');
  assert.deepEqual(memory.at(-1).filter(x=>x.role==='user').map(x=>x.content),
    ['周末去看星星。','改成周日吧。','记得带望远镜。']);
  assert.equal(events.reduce((sum,e)=>sum+e.tokens,0),21);
  assert.ok(events.every(e=>e.id==='observatory'));
  assert.equal(new Set(events.map(e=>e.runId)).size,2);
  const result={companions:2,turns:reloaded.status().turns,pcmChunks:chunks,usageEvents:events.length};
  await reloaded.stop();
  return result;
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url)
  console.log(JSON.stringify(await runExample()));
