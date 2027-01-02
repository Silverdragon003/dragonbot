import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';

const modules=new URL('./node_modules/',import.meta.url);
const {dependencies}=JSON.parse(readFileSync(new URL('./package.json',import.meta.url),'utf8'));
for(const [name,version] of Object.entries(dependencies)){
  const installed=JSON.parse(readFileSync(new URL(name+'/package.json',modules),'utf8'));
  if(installed.version!==version)throw Error('向量依赖版本不兼容，请运行 npm run setup:memory');
}
const require=createRequire(new URL('../package.json',modules));
export const {Tokenizer}=require('@huggingface/tokenizers');
export const {InferenceSession,Tensor}=require('onnxruntime-node');
