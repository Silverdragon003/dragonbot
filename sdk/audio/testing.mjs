import assert from 'node:assert/strict';
import {Buffer} from 'node:buffer';
import test from 'node:test';
import timers from 'node:timers/promises';
import {createVoiceContract,parseVoiceCaps,voiceCaps} from './index.mjs';

// The same half second of silence is available in both output modes, so a
// player can exercise decoding as well as the contract without audio assets.
const samples=12000;
function silentWav(){
  const bytes=Buffer.alloc(44+samples*2);
  bytes.write('RIFF');bytes.writeUInt32LE(bytes.length-8,4);
  bytes.write('WAVEfmt ',8);bytes.writeUInt32LE(16,16);
  bytes.writeUInt16LE(1,20);bytes.writeUInt16LE(1,22);
  bytes.writeUInt32LE(24000,24);bytes.writeUInt32LE(48000,28);
  bytes.writeUInt16LE(2,32);bytes.writeUInt16LE(16,34);
  bytes.write('data',36);bytes.writeUInt32LE(bytes.length-44,40);
  return bytes;
}

export function createMockVoice({streaming=true,interruptible=true,tones=['warm','soft'],
  firstPartMs=0,intervalMs=0}={}){
  const lifetime=new AbortController(),requests=[];
  return {
    capabilities:voiceCaps({streaming,interruptible,tones}),requests,
    get closed(){return lifetime.signal.aborted;},
    async *synthesize(job,output,signal){
      const stop=interruptible?AbortSignal.any([signal,lifetime.signal]):lifetime.signal;
      stop.throwIfAborted();
      requests.push({job,output,signal});
      if(firstPartMs>0)await timers.setTimeout(firstPartMs,undefined,{signal:stop});
      stop.throwIfAborted();
      if(output==='clip'){
        yield {kind:'clip',mime:'audio/wav',bytes:silentWav(),durationMs:samples/24};
        return;
      }
      if(output!=='pcm24'||!streaming)throw Error('unsupported speech output');
      for(let index=0;index<2;index++){
        if(index&&intervalMs>0)await timers.setTimeout(intervalMs,undefined,{signal:stop});
        stop.throwIfAborted();
        yield {kind:'pcm',index,bytes:Buffer.alloc(samples)};
      }
      stop.throwIfAborted();
      yield {kind:'done',totalSamples:samples};
    },
    async release(){lifetime.abort();}
  };
}

// Exercise a prewarmed adapter in the same queue used by production. No
// player, file output, engine selection or transport is involved here.
export async function verifyVoiceContract(open,{language='zh',text}={}){
  const audio=createVoiceContract(),voice=await open();
  assert.equal(typeof voice?.release,'function','ReadyVoice.release is required');
  try{
    const capabilities=parseVoiceCaps(voice.capabilities);
    assert.ok(capabilities,'invalid ReadyVoice capabilities');
    assert.equal(typeof voice.synthesize,'function','ReadyVoice.synthesize is required');
    const request={language,line:text??(language==='ja'?'明日は一緒に出かけよう。':'明天一起出门吧。'),
      tone:capabilities.tones[0]};
    const receiver={pcmPlayback:true};
    const pcm=capabilities.audioOutput==='clip-and-pcm24';
    assert.equal(audio.usePcm(voice,false,language,receiver),false);
    assert.equal(audio.usePcm(voice,true,language,{}),false);
    assert.equal(audio.usePcm(voice,true,language,receiver),pcm);
    const clip=await audio.renderSpeech(voice,{...request,streaming:false,onChunk:assert.fail});
    assert.ok(clip.sound,'full clip is required even when PCM is supported');
    let chunks=0,pcmMs;
    if(pcm){
      const result=await audio.renderSpeech(voice,{...request,streaming:true,onChunk:()=>chunks++});
      // The host may safely retry as a clip before the first byte escapes.
      // That is recovery, not a valid PCM implementation for this test.
      assert.ok(chunks&&!result.sound,'advertised PCM fell back to a clip');
      pcmMs=result.duration;
    }

    const stop=new AbortController();
    let delivered=0;
    const cancelled=audio.renderSpeech(voice,{...request,streaming:pcm,signal:stop.signal,
      onChunk(){delivered++;stop.abort();}});
    if(!pcm){
      // Let the empty worker queue enter the clip iterator, then interrupt
      // before it can publish a completed clip.
      await Promise.resolve();
      stop.abort();
    }
    await assert.rejects(cancelled,{name:'AbortError'});
    // A discard-only worker can still be busy. The next job must wait for
    // the iterator to drain and work on the same voice after interruption.
    const again=await audio.renderSpeech(voice,request);
    assert.ok(again.sound,'voice did not recover after cancellation');
    assert.equal(delivered,pcm?1:0,'late audio after cancellation');
    return {capabilities,clipMs:clip.duration,chunks,...(pcm?{pcmMs}:{})};
  }finally{
    await voice.release();
  }
}

export function testVoiceContract(name,open,options){
  return test(name,async()=>{await verifyVoiceContract(open,options);});
}
