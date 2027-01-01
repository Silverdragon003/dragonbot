import {createNativePreview} from './native-preview.mjs';
import {networkFailure} from '../subscription/network.mjs';
import {designSpec,makeVoice,parseTuning} from './native-voice.mjs';

// This API belongs only to the selected local panel's private pipe. No
// invitation endpoint, chat command or automatic startup action can use it.
export function nativeStudio({key,dialogue,progress,calling,previews=createNativePreview({key,progress}),design=makeVoice}){
  let creating,closed=false;
  async function handle(item){
    const {action,request}=item;
    if(!Number.isSafeInteger(request)||request<1||closed)return {result:'invalid'};
    const state=dialogue.nativeSetup();
    if(!state)return {result:'offline'};
    if(action==='save'){
      const tuning=parseTuning(item.tuning);
      if(!tuning)return {result:'invalid'};
      if(creating)return {result:'busy'};
      previews.cancel();
      return {result:dialogue.editNative('save',tuning)};
    }
    if(action==='preview'){
      if(calling()||creating)return {result:'busy'};
      if(item.choice!==state.choice)return {result:'changed'};
      if(item.mode==='vc'&&Object.keys(state.rvc).some(k=>item.rvc?.[k]!==state.rvc[k]))return {result:'changed'};
      const tuning=parseTuning(item.tuning);
      if(!tuning)return {result:'invalid'};
      return previews.play(item,{...state.context,nativeTuning:tuning},state.selection);
    }
    if(action==='remove'||action==='detail'){
      const record=state.personal.find(v=>v.key===item.choice);
      if(!record)return {result:'changed'};
      if(action==='detail')return {result:'ok',record};
      if(creating||previews.busy)return {result:'busy'};
      return {result:dialogue.editNative('remove',item.choice)};
    }
    if(!['create','link'].includes(action))return {result:'invalid'};
    const spec=designSpec(item);
    if(!spec||item.confirmed!==true)return {result:'invalid'};
    if(state.personal.length>=100||state.personal.some(v=>v.name===spec.name||v.id===spec.id))return {result:'duplicate'};
    if(creating||previews.busy||calling())return {result:'busy'};
    creating=new AbortController();
    try{
      const output=await design(spec,key,creating.signal);
      if(closed)return {result:'cancelled'};
      if(output.result!=='ok')return output;
      const result=dialogue.editNative('add',output.record);
      // Preserve a recovery handle after a successful remote creation and a
      // failed local write. Never send this handle to the normal state stream.
      return {result,...(result!=='ok'&&action==='create'?{recovery:output.record.id}:{})};
    }catch(error){return {result:networkFailure(error)==='timeout'?'timeout':'network'};}
    finally{creating=null;}
  }
  return {handle,cancel:previews.cancel,refresh:previews.refresh,
    close(){closed=true;creating?.abort();previews.close();}};
}
