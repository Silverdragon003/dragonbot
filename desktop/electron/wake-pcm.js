// AudioContext resamples to 16 kHz. Forward bounded 64 ms blocks of mono
// signed little-endian PCM. The processor's only output remains silent.
registerProcessor('wake-pcm',class extends AudioWorkletProcessor{
  constructor(){
    super();
    this.data=new DataView(new ArrayBuffer(2048));
    this.offset=0;
  }
  process(inputs){
    const samples=inputs[0]?.[0];
    if(!samples)return true;
    for(const sample of samples){
      this.data.setInt16(this.offset,Math.max(-32768,Math.min(32767,Math.round(sample*32768))),true);
      this.offset+=2;
      if(this.offset===2048){
        const {buffer}=this.data;
        this.port.postMessage({buffer,at:currentTime},[buffer]);
        this.data=new DataView(new ArrayBuffer(2048));
        this.offset=0;
      }
    }
    return true;
  }
});
