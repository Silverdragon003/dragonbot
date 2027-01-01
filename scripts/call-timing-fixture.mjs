// Optional regression probe. Use the normal in-page timer, speech contract,
// encrypted loopback and actual PCM player. The provider and device are fake.
// No model access, measured hardware output, or user files.
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';

export const repetitions=21;
const blocks=6,samples=2400;
export function timingVoice(answer,seen,syntheses){
  return {
    ready:Promise.resolve(),release(){},
    capabilities:{version:1,textInput:'phrase',audioOutput:'clip-and-pcm24',tones:['warm'],cancel:'interrupt'},
    async *synthesize({text,language},format,signal){
      assert.equal(language,'zh');assert.equal(text,answer);assert.equal(format,'pcm24');
      seen();
      const start=performance.now();
      for(let index=0;index<blocks;index++){
        await delay(60,undefined,{signal});
        const bytes=Buffer.alloc(samples*2);
        for(let n=0;n<samples;n++){
          // 20 ms of leading silence must not be counted as speech.
          if(index||n>=480)bytes.writeInt16LE(Math.round(2600*Math.sin(2*Math.PI*n/60)),n*2);
        }
        yield {kind:'pcm',index,bytes};
      }
      syntheses.push(Math.round(performance.now()-start));
      yield {kind:'done',totalSamples:samples*blocks};
    }
  };
}

// Runs in the disposable page only. Capture diagnostics before the next pulse,
// including playback completion and the export, without creating downloads.
function instrument(){
  if(!window.AstraTiming.enabled||!window.callProbe||typeof window.AstraPcm!=='function')throw Error('call timer or PCM unavailable');
  const player=window.AstraPcm;
  const stats=window.callProbe.stats=[];
  // Preserve static methods such as .stop used during graph retirement.
  window.AstraPcm=new Proxy(player,{apply(target,self,[options]){
    return Reflect.apply(target,self,[{...options,finished(value){
      stats.push(value);
      return options.finished(value);
    }}]);
  }});
}
async function readTimings(){
  const object=URL.createObjectURL,click=HTMLAnchorElement.prototype.click;
  let csv;
  try{
    URL.createObjectURL=b=>{csv=b;return 'blob:preview';};
    HTMLAnchorElement.prototype.click=()=>{};
    document.getElementById('timingSave').click();
    if(!csv)throw Error('missing timing report');
    return {csv:await csv.text(),stats:window.callProbe.stats};
  }finally{
    URL.createObjectURL=object;
    HTMLAnchorElement.prototype.click=click;
  }
}
const median=values=>(values[9]+values[10])/2;
export async function measurePlayback(evaluate,until,syntheses){
  await evaluate('('+instrument.toString()+')()');
  // Leave the production call budget (14 turns per minute) in force.
  let next=0;
  for(let i=1;i<=repetitions;i++){
    if(i>1)await delay(Math.max(0,next-performance.now()));
    next=performance.now()+4600;
    await evaluate('window.callProbe.speak()');
    try{await until(()=>evaluate('window.callProbe.stats.length==='+i),'PCM completion '+i);}
    catch(error){
      const state=await evaluate("({mode:document.body.dataset.mode,turns:document.getElementById('timingList').childElementCount,pcm:window.callProbe.stats.length,mic:window.callProbe.track.readyState})");
      throw Error(error.message+' '+JSON.stringify({...state,syntheses:syntheses.length}));
    }
    // Allow the playback receipt to return and the mic gate to reopen.
    await delay(450);
  }
  const {csv,stats}=await evaluate('('+readTimings.toString()+')()');
  const [header,...records]=csv.trim().split(/\r?\n/);
  assert.equal(records.length,repetitions);
  assert.equal(syntheses.length,repetitions);
  assert.equal(stats.length,repetitions);
  assert.equal(header.split(',').length,12);
  const rows=records.map((line,index)=>{
    const [turn,at,total,pause,asr,view,model,prepare,firstPCM,whole,relay,play]=line.split(',').map(n=>n!==''?Number(n):null);
    assert.equal(turn,index+1);
    assert.equal(whole,null);
    assert(at>0&&total>0&&pause>0&&firstPCM>0&&play>=0);
    const {underruns,gapMs}=stats[index];
    assert(Number.isInteger(underruns)&&Number.isInteger(gapMs));
    return {turn,total,pause,asr,view,model,prepare,firstPCM,relay,play,synthesis:syntheses[index],underruns,gapMs};
  });
  const warm=rows.slice(1),values=k=>warm.map(row=>row[k]).sort((a,b)=>a-b);
  return {fixture:'synthetic PCM',unit:'ms',duration:samples*blocks/24,
    first:rows[0],warm:{count:warm.length,median:median(values('total')),p95:values('total')[18],
      medianRTF:Number((median(values('synthesis'))/(samples*blocks/24)).toFixed(3))},
    underruns:rows.reduce((n,r)=>n+r.underruns,0),gapMs:rows.reduce((n,r)=>n+r.gapMs,0),rows};
}
