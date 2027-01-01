// Mono 16 kHz. Silero's permissive detector finds the phrase boundaries,
// including quiet syllables. A second detector is only needed when there
// is no sustained voicing, e.g. a whisper or a burst of keyboard noise.
const frame=512,padding=1920; // 32 ms frames, 120 ms for soft consonants.

function detect(vad,samples,firstOnly=false){
  const regions=[];
  vad.reset();
  try{
    for(let i=0;i+frame<=samples.length;i+=frame){
      vad.acceptWaveform(samples.subarray(i,i+frame));
      if(firstOnly&&!vad.isEmpty())return true;
    }
    vad.flush();
    if(firstOnly)return !vad.isEmpty();
    while(!vad.isEmpty()){
      const {start,samples:part}=vad.front();
      regions.push([start,start+part.length]);
      vad.pop();
    }
    return regions;
  }finally{vad.clear();}
}

// Find a syllable with a stable pitch for the detector's 120 ms minimum.
// Normalized autocorrelation lets quiet replies pass above the noise floor.
function syllable(samples){
  const size=640,hop=160,windows=9; // 40 ms + 8 hops of 10 ms
  let run=0,previous=0;
  for(let i=0;i+size<=samples.length;i+=hop){
    let sum=0,energy=0,change=0;
    for(let j=i;j<i+size;j++){
      const x=samples[j];
      sum+=x;energy+=x*x;
      if(j>i)change+=(x-samples[j-1])**2;
    }
    const mean=sum/size;
    energy-=mean*sum;
    // Ignore the noise floor, low rumble and high-frequency transients.
    if(energy<=size*0.0025**2||change<0.00065*energy||change>0.42*energy){run=0;continue;}
    let best=0.75,period=0;
    for(let lag=35;lag<=227;lag+=2){ // roughly 70–460 Hz
      let cross=0,power=0;
      for(let j=i+lag;j<i+size;j+=2){
        const x=samples[j]-mean,y=samples[j-lag]-mean;
        cross+=x*y;power+=x*x+y*y;
      }
      if(2*cross>best*power){best=2*cross/power;period=lag;}
    }
    if(!period){run=0;continue;}
    if(Math.abs(period-previous)>period*0.18)run=0;
    previous=period;
    if(++run>=windows)return i+size/2-(windows-1)*hop/2;
  }
  return -1;
}

export function speechSamples(samples,vad,strict){
  const regions=detect(vad,samples);
  const center=syllable(samples);
  if(!regions.length){
    // A short vowel can straddle a Silero boundary. Check once more with
    // half a frame of offset, without ever decoding the audio twice.
    return center>=0&&detect(vad,samples.subarray(frame/2),true)?samples:null;
  }
  if(center<0&&!detect(strict,samples,true))return null;
  // Preserve complete utterances, especially faint final syllables. Only
  // isolate a single word when background occupies most of the recording.
  const [[start,end]]=regions;
  if(regions.length>1||2*(end-start)>=samples.length||center<start||center>=end)return samples;
  return samples.subarray(Math.max(0,start-padding),end+padding);
}
