import {pathToFileURL} from 'node:url';
import {openAsrEngine} from './local-asr-runtime.mjs';
import {senseAsr} from './local-asr.mjs';

// The panel sends phrases once, then 16 kHz mono PCM. No companion ID,
// transcription, wave data or confidence score is ever sent back to it.
export const wakeKey=text=>typeof text==='string'
  ?text.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]/gu,'')
    .replace(/[零一二三四五六七八九](?=号)/gu,n=>String('零一二三四五六七八九'.indexOf(n))):'';
export function wakeMatcher(phrases){
  if(!Array.isArray(phrases)||!phrases.length||phrases.length>64)throw Error('phrases');
  const keys=phrases.map(wakeKey);
  if(keys.some(key=>!/^([\p{L}\p{N}]){3,20}$/u.test(key))||new Set(keys).size!==keys.length)throw Error('phrase');
  return text=>keys.indexOf(wakeKey(text));
}

// Only decode completed, short utterances. Long-running conversations and
// music should not cause repeated transcription of overlapping windows.
export function voiceGate({sherpa,recognizer,sampleRate},match){
  const frame=new Float32Array(512);
  const vad=new sherpa.Vad({sileroVad:{model:'silero_vad.onnx',threshold:.59,
    minSpeechDuration:.2,minSilenceDuration:.46,maxSpeechDuration:6,windowSize:frame.length},
    sampleRate,numThreads:1,provider:'cpu',debug:0},10);
  // A soft greeting can precede the detected vowel by several syllables.
  // Keep just the last 8 s in RAM, never overlap the previous utterance.
  const recent=new Float32Array(sampleRate*8);
  let count=0,lsb=-1,written=0,previous=0;
  return chunk=>{
    // Even after a match, consume the rest of this chunk. A pipe read can
    // end halfway through a sample; the next read must stay aligned.
    let hit=-1;
    for(const byte of chunk){
      if(lsb<0){lsb=byte;continue;}
      frame[count++]=(lsb+(byte>=128?byte-256:byte)*256)/32768;lsb=-1;
      if(count<frame.length)continue;
      recent.set(frame,written%recent.length);
      written+=frame.length;
      vad.acceptWaveform(frame);
      count=0;frame.fill(0);
      while(!vad.isEmpty()){
        const {start,samples}=vad.front();
        const from=Math.max(0,previous,start-.75*sampleRate,written-recent.length);
        const end=Math.min(written,start+samples.length+.10*sampleRate);
        previous=end;
        let utterance;
        try{
          if(hit>=0||samples.length<sampleRate*.25||samples.length>sampleRate*5.5||from>=end)continue;
          utterance=new Float32Array(end-from);
          const at=from%recent.length,first=Math.min(utterance.length,recent.length-at);
          utterance.set(recent.subarray(at,at+first));
          if(first<utterance.length)utterance.set(recent.subarray(0,utterance.length-first),first);
          const stream=recognizer.createStream();
          stream.acceptWaveform({sampleRate,samples:utterance});
          recognizer.decode(stream);
          const text=recognizer.getResult(stream).text.replace(/<\|[^|]*\|>/gu,'');
          hit=match(text);
        }finally{utterance?.fill(0);samples.fill(0);vad.pop();}
      }
    }
    return hit;
  };
}

export async function main(){
  let input='',accept;
  for await(let bytes of process.stdin){
    if(!accept){
      const cut=bytes.indexOf(10);
      input+=bytes.toString('ascii',0,cut<0?bytes.length:cut);
      if(input.length>16384)throw Error('config');
      if(cut<0)continue;
      const match=wakeMatcher(JSON.parse(input).words);input='';
      accept=voiceGate(await openAsrEngine(senseAsr,'zh'),match);
      process.stdout.write('ready\n');
      bytes=bytes.subarray(cut+1);
    }
    const index=accept(bytes);
    bytes.fill(0);
    if(index>=0){
      process.stdout.write('wake '+index+'\n');
      break;
    }
  }
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  main().catch(()=>{process.exitCode=1;});
}
