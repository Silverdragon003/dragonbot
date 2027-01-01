import {createMemoryEditor as createEditor} from '../../core/memory/editor.mjs';
import {importMemory} from './import.mjs';

export function createMemoryEditor(policy,now=Date.now){
  return createEditor(policy,now,{importMemory});
}
