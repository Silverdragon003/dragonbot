import {createRecall as createIndex} from '../../core/memory/recall.mjs';
export {listNotes,showNotes,turnTerms} from '../../core/memory/recall.mjs';

// Preserve the model, query variants and stored vectors of existing vaults.
// Only the host can load the optional on-device inference runtime.
export function createRecall({loadEncoder=async()=>(await import('./engine/encoder.mjs')).encode}={}){
  return createIndex({
    loadEncoder,version:'bge-small-zh-v1.5-75c43b06-q8-cls-v1',dimensions:512,
    formatQuery:q=>'为这个句子生成表示以用于检索相关文章：'+q
  });
}
