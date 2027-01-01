import {existsSync,readFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {readVoicePaths} from '../../providers/tts/voice-paths.mjs';
import {rvcCatalog} from '../../providers/conversion/rvc-settings.mjs';
import {regular,save} from './files.mjs';

// A link to a trusted installation, not a second copy. Never import a model,
// invoke the supplied Python or write inside the selected RVC directory here.
export function linkRvc(local,folder){
  if(!folder?.trim()||/^[\\/]{2}/.test(folder))throw Error('请指定本机已有的 RVC 目录');
  const home=resolve(folder),before=readVoicePaths(local);
  if(before.error)throw Error(before.error);
  for(const name of ['runtime/python.exe','infer/rtrvc.py','infer/hubert.py','infer/rmvpe.py',
    'tools/cuda_graph.py','assets/hubert_base/config.json','assets/hubert_base/pytorch_model.bin','assets/rmvpe/rmvpe.pt']){
    if(!regular(join(home,name)))throw Error('RVC 目录缺少或无法读取 '+name);
  }
  const inventory=rvcCatalog({...before,rvcHome:home});
  const selected=inventory.models.find(m=>m.id===inventory.defaultId)??inventory.models[0];
  if(!selected)throw Error('assets/weights 下没有可用的 .pth 文件');
  const file=join(local,'config.json');
  const old=existsSync(file)?readFileSync(file):null;
  const config=old?JSON.parse(old.toString('utf8').replace(/^\uFEFF/,'')):{};
  const same=before.rvcHome.toLowerCase()===home.toLowerCase();
  if(!same||!config.rvcHome)config.rvcHome=home;
  if(!same||!inventory.defaultId){
    config.rvcWeights=selected.file;
    delete config.rvcIndex;
    config.rvcIndexRate=0;
  }
  if(old){
    if(JSON.stringify(config)===JSON.stringify(JSON.parse(old.toString('utf8').replace(/^\uFEFF/,''))))return inventory;
    if(!regular(file))throw Error('配置路径异常，未修改');
    save(join(local,'backups','config-before-rvc-'+Date.now()+'.json'),old);
    if(!readFileSync(file).equals(old))throw Error('配置刚被其他程序修改，请重试');
  }
  save(file,JSON.stringify(config,null,2)+'\n',{replace:true});
  return inventory;
}
