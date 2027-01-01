// One input, one silent output. No microphone monitoring or audio on the network.
class AstraPcm extends AudioWorkletProcessor{
  constructor({processorOptions}={}){
    super();
    // While filming, the same PCM deliveries can clock the picture when
    // the browser throttles background timers. Keep audio-only batches big.
    this.size=processorOptions?.video?Math.round(sampleRate/30):4096;
    this.block=new Int16Array(this.size);this.cursor=0;this.done=false;
    this.port.onmessage=()=>{
      if(this.done)return;
      this.done=true;
      this.send();
      this.port.postMessage(null);
    };
  }
  send(){
    if(!this.cursor)return;
    const data=this.cursor===this.block.length?this.block:this.block.slice(0,this.cursor);
    this.port.postMessage(data,[data.buffer]);
    this.block=new Int16Array(this.size);this.cursor=0;
  }
  process(inputs,outputs){
    if(this.done)return false;
    const values=inputs[0]?.[0],frames=outputs[0][0].length;
    for(let i=0;i<frames;i++){
      const x=Math.max(-1,Math.min(1,values?.[i]||0));
      this.block[this.cursor++]=Math.round(x*32767);
      if(this.cursor===this.block.length)this.send();
    }
    return true;
  }
}
registerProcessor('astra-pcm',AstraPcm);
