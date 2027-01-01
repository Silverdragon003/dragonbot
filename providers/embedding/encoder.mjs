import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {modelRoot} from '../../platform/paths.mjs';
import {Tokenizer,InferenceSession,Tensor} from '../../src/memory/engine/runtime.mjs';

const local=name=>join(modelRoot,name);
const read=name=>JSON.parse(readFileSync(local(name),'utf8'));
const tokenizer=new Tokenizer(read('tokenizer.json'),read('tokenizer_config.json'));
const session=await InferenceSession.create(local('model_quantized.onnx'),{
  executionProviders:['cpu'],intraOpNumThreads:2,interOpNumThreads:1,logSeverityLevel:3
});

// BGE-zh uses the first token of the last hidden layer. Each row is unit length.
export async function encode(texts){
  if(!texts.length)return [];
  const rows=texts.map(text=>{
    const {ids}=tokenizer.encode(text.normalize('NFKC').toLowerCase());
    return ids.length>256?[...ids.slice(0,255),ids.at(-1)]:ids;
  });
  const width=Math.max(...rows.map(r=>r.length)),shape=[rows.length,width];
  const input=new BigInt64Array(rows.length*width),mask=new BigInt64Array(input.length);
  for(let i=0;i<rows.length;i++)for(let j=0;j<rows[i].length;j++){
    input[i*width+j]=BigInt(rows[i][j]);
    mask[i*width+j]=1n;
  }
  const {last_hidden_state:out}=await session.run({
    input_ids:new Tensor('int64',input,shape),
    attention_mask:new Tensor('int64',mask,shape),
    token_type_ids:new Tensor('int64',new BigInt64Array(input.length),shape)
  });
  try{
    if(out.dims[2]!==512||out.dims[1]!==width)throw new Error('unexpected vector dimensions');
    return rows.map((_,i)=>{
      const v=out.data.slice(i*width*512,i*width*512+512);
      const norm=Math.hypot(...v);
      if(!(norm>0&&Number.isFinite(norm)))throw new Error('invalid vector');
      for(let j=0;j<v.length;j++)v[j]/=norm;
      return v;
    });
  }finally{out.dispose();}
}
