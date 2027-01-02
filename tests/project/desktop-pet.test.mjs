import {test} from 'node:test';
import assert from 'node:assert/strict';
import {wakeMatcher,voiceGate} from '../../providers/asr/desktop-wake.mjs';
import {createPet} from '../../apps/call/studio/pet.js';

test('wake phrases match one complete utterance, including SenseVoice number formatting',()=>{
  const match=wakeMatcher(['你好银龙','你好大肥鱼','你好银龙二号']);
  assert.equal(match('你好，银龙！'),0);
  assert.equal(match('你好 大肥鱼。'),1);
  assert.equal(match('你好，银龙２号。'),2);
  for(const words of ['你好','刚才有人说你好大肥鱼吗','你好银龙看看这个','大肥鱼','你好银龙你好银龙',''])assert.equal(match(words),-1);
  for(const bad of [[],['你好'],['你好，银龙','你好银龙'],['你好银龙二号','你好银龙2号']])assert.throws(()=>wakeMatcher(bad));
});

test('the streaming gate skips silence, handles split PCM and recovers quiet opening syllables',()=>{
  let frames=0,segment,decodes=0,expected;
  class Vad{
    acceptWaveform(frame){
      assert.equal(frame.length,512);
      frames++;
      if([280,375,470].includes(frames))segment={start:(frames-30)*512,samples:new Float32Array(20*512)};
    }
    isEmpty(){return !segment;}
    front(){return segment;}
    pop(){segment=null;}
  }
  const recognizer={
    createStream(){return {acceptWaveform({samples}){
      // Check the pre-roll across a wrap of the circular buffer. An odd
      // byte boundary must not reverse sign or change the sample count.
      assert.equal(samples.length,12000+20*512+1600);
      assert.equal(samples[0],expected);
    }};},
    decode(){decodes++;},
    getResult(){return {text:decodes===1?'她说你好银龙':'<|zh|>你好大肥鱼。'};}
  };
  const input=voiceGate({sherpa:{Vad},recognizer,sampleRate:16000},wakeMatcher(['你好银龙','你好大肥鱼']));
  assert.equal(input(Buffer.alloc(210*1024)),-1);
  assert.equal(decodes,0);
  for(const [count,pcm,index] of [[70,-12345,-1],[95,1234,1],[95,-2123,1]]){
    const data=Buffer.alloc(count*1024);
    data.writeInt16LE(pcm,((count-30)*512-12000)*2);
    expected=pcm/32768;
    if(decodes===0){
      assert.equal(input(data.subarray(0,1)),-1);
      assert.equal(input(data.subarray(1)),index);
    }else if(decodes===1){
      // Simulate a successful match followed by the first byte of the
      // next 16-bit sample, which is silence at the start of this fixture.
      assert.equal(input(Buffer.concat([data,Buffer.alloc(1)])),index);
    }else assert.equal(input(data.subarray(1)),index);
  }
  assert.equal(decodes,3);
});

test('silent desktop poses follow the pointer, relax and keep shot choice per window',()=>{
  const a=createPet(),b=createPet();
  a.input({action:'look',x:-4,y:2,view:'portrait'},100);
  assert.equal(a.view,'portrait');assert.equal(b.view,'full');
  for(let i=0;i<16;i++)a.pose(100+i*50,.05);
  const pose=a.pose(1000,.05);
  assert.ok(pose.lookX<-.8&&pose.lookX>=-1&&pose.lookY>.8&&pose.lookY<=1);
  assert.equal(b.pose(1000,.05).lookX,0);
  for(let i=0;i<24;i++)a.pose(3800+i*50,.05);
  assert.ok(Math.abs(a.pose(5100,.05).lookY)<.01);
  a.input({action:'pat'},5300);
  assert.equal(a.pose(5600,.05).gesture,'nod');
  assert.equal(a.pose(7400,.05).expression,'neutral');
  a.input({action:'wake'},8000);
  const reaction=a.pose(8350,.05);
  assert.equal(reaction.listen,true);assert.equal(reaction.talking,false);
});
