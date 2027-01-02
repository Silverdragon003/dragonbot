import {effectiveVoice,canUseVoice,voiceName,voiceKey,localKeys,callVoice} from '../../providers/realtime/voice-settings.mjs';
import {nativeMenu,parseTuning,personalVoices,findPersonal} from '../../providers/realtime/native-voice.mjs';
import {acceptsCallOption,callOptions,replaceRemovedVoices} from '../../providers/realtime/call-options.mjs';
import {rvcOptions,rvcSelection,setRvcOption} from '../../providers/conversion/rvc-settings.mjs';
import {companion} from '../../providers/profile.mjs';

// The panel, QQ commands and call invitations read the same live catalog.
// Only status() crosses the public status channel. Native IDs and tuning stay private.
export function speechPreferences({media,profile,canChat,getCall,busy,changed}){
  const {ttsVoices=[],voiceReplies,canConvert,localVoices,onNativeMenu}=media;
  let {rvc,voiceChanges}=media;
  const {save}=profile;
  const canCall=()=>profile.active;
  const delivery={issue:'',source:''};
  // Older vaults followed the call's Japanese voice. Each language can
  // keep following its own call setting or pin a different local speaker.
  const voiceLanguage=()=>profile.data?.qqVoiceLanguage==='zh'?'zh':'ja';
  function qqVoices(){
    const pick=id=>id===''||typeof id==='string'&&/^[a-z][a-z0-9_-]{0,30}$/.test(id)?id:'@call';
    const qqTtsJa=pick(profile.data?.qqTtsJa),qqTtsZh=pick(profile.data?.qqTtsZh),qqVoiceLanguage=voiceLanguage();
    const zh=qqVoiceLanguage==='zh',choice=zh?qqTtsZh:qqTtsJa,key=zh?'ttsZh':'ttsJa';
    // Do not speak with another voice if a pinned WAV is no longer installed.
    const qqVoiceId=choice==='@call'?callOptions(profile.data,ttsVoices)[key]:
      acceptsCallOption(key,choice,ttsVoices)?choice:'';
    return {qqTtsJa,qqTtsZh,qqVoiceLanguage,qqVoiceId,qqVoiceResident:profile.data?.qqVoiceResident!==false};
  }
  const voiceReady=({qqVoiceId,qqVoiceLanguage}=qqVoices())=>
    !!qqVoiceId&&!!voiceReplies?.supports(qqVoiceId,qqVoiceLanguage);
  const qqVoiceOn=()=>profile.data?.qqVoice===true;
  const withCaption=()=>profile.data?.qqVoiceCaption!==false;
  function syncSpeaker(){
    const prefs=qqVoices();
    voiceReplies?.select(canChat()&&qqVoiceOn()&&voiceReady(prefs)?prefs.qqVoiceId:null,
      prefs.qqVoiceLanguage,prefs.qqVoiceResident);
  }
  function refreshVoices(removed,routes=[]){
    voiceReplies?.refresh?.(routes);
    if(canCall()){
      const patch=replaceRemovedVoices(profile.data,ttsVoices,removed);
      if(Object.keys(patch).length){
        if(!save({...profile.data,...patch}))return;
        delivery.issue='';
      }
      if(removed)getCall()?.refreshInvitation?.(removed,ttsVoices.find(v=>v.id===removed)?.language);
      for(const {id,language} of routes)getCall()?.refreshInvitation?.(id,language==='zh'?'ja':'zh');
      syncSpeaker();
      if(!busy())changed();
    }
  }
  function updateVoice(name,value){
    if(name==='qqVoiceLanguage'){
      if(value!=='ja'&&value!=='zh')return 'invalid';
    }else if(name==='qqTtsJa'||name==='qqTtsZh'){
      const key=name==='qqTtsZh'?'ttsZh':'ttsJa';
      if(value!=='@call'&&!acceptsCallOption(key,value,ttsVoices))return 'invalid';
    }else if(typeof value!=='boolean'||(name==='qqVoice'&&value&&!voiceReady()))return 'invalid';
    if(!save({...profile.data,[name]:value}))return 'storage';
    if(name!=='qqVoiceCaption'){
      delivery.issue='';
      syncSpeaker();
    }
    return 'ok';
  }

  const rvcState=()=>({...rvcOptions(profile.data,rvc),rvcReady:!!canConvert?.(rvcSelection(profile.data,rvc))});
  // Private panel channel. Never put custom voice IDs, style instructions
  // or audition text in status.json, a QQ message or the browser invitation.
  function publishNative(){
    if(canCall()&&onNativeMenu)onNativeMenu(nativeMenu(profile.data,localKeys
      .filter(key=>canUseVoice(key,localVoices)).map(key=>({key,name:voiceName(key),group:'本机预设'}))));
  }
  function nativeSetup(){
    if(!canCall()||!profile.persistent)return null;
    return {choice:effectiveVoice(profile.data,localVoices),context:callVoice(profile.data,localVoices),
      personal:personalVoices(profile.data),rvc:rvcOptions(profile.data,rvc),selection:rvcSelection(profile.data,rvc)};
  }
  function editNative(action,value){
    if(!canCall()||!profile.persistent)return 'offline';
    const next={...profile.data};
    if(action==='save'){
      if(busy())return 'busy';
      const tuning=parseTuning(value);
      if(!tuning)return 'invalid';
      next.nativeTuning=tuning;
    }else if(action==='add'){
      const list=personalVoices(profile.data);
      if(list.length>=100||!personalVoices({nativeLibrary:[value]}).length||
         list.some(item=>item.key===value.key||item.id===value.id||item.name===value.name))return 'duplicate';
      next.nativeLibrary=[...list,value];
      next.voiceChoice=value.key;
    }else if(action==='remove'){
      if(busy())return 'busy';
      if(!findPersonal(profile.data,value))return 'invalid';
      next.nativeLibrary=personalVoices(profile.data).filter(item=>item.key!==value);
      if(next.voiceChoice===value)next.voiceChoice='marin';
    }else return 'invalid';
    if(!save(next))return 'storage';
    publishNative();
    if(!busy())changed();
    return 'ok';
  }
  function refreshRvc(catalog){
    // Rebuild only the set of local choices. Each existing invitation
    // already owns a separate snapshot, and a scan never changes the vault.
    rvc=catalog;
    return rvcState();
  }

  function prepareRecord(loaded,existing){
    Object.assign(loaded,replaceRemovedVoices(loaded,ttsVoices,undefined,voiceChanges));
    // Migrate the old Chinese voice preference once. A new companion must
    // never inherit another companion's setting from the shared library.
    if(!acceptsCallOption('audioStreaming',loaded.audioStreaming)){
      const id=callOptions(loaded,ttsVoices).ttsZh;
      loaded.audioStreaming=!existing||ttsVoices.find(v=>v.id===id)?.breezeStreaming!==false;
    }
    voiceChanges=undefined;
  }
  function follow(name){
    if(name!=='ttsJa'&&name!=='ttsZh')return;
    const {qqVoiceLanguage,qqTtsJa,qqTtsZh}=qqVoices();
    const follows=qqVoiceLanguage==='zh'?name==='ttsZh'&&qqTtsZh==='@call':name==='ttsJa'&&qqTtsJa==='@call';
    if(follows){delivery.issue='';syncSpeaker();}
  }
  function status(){
    const selected=qqVoices();
    return {...rvcState(),...selected,qqVoice:qqVoiceOn(),qqVoiceCaption:withCaption(),
      qqVoiceReady:voiceReady(selected),qqVoiceIssue:delivery.issue,qqVoiceSource:delivery.source,
      qqVoicePhase:voiceReplies?.phase??'off',voiceChoice:effectiveVoice(profile.data,localVoices)};
  }
  function command(text){
    const speechCommand=/^\/(语音回复|附带中文)\s*(开|关|状态)?$/.exec(text);
    const languageCommand=/^\/语音回复\s*(中文|日语)$/.exec(text);
    if(speechCommand||languageCommand){
      const change=speechCommand?.[2]||languageCommand?.[1];
      const name=speechCommand?.[1]==='附带中文'?'qqVoiceCaption':'qqVoice';
      const result=languageCommand?updateVoice('qqVoiceLanguage',change==='中文'?'zh':'ja'):
        change==='开'||change==='关'?updateVoice(name,change==='开'):'ok';
      const label=voiceLanguage()==='zh'?'中文':'日语';
      const status=label+'语音回复'+(qqVoiceOn()?'已开':'已关')+'，附带中文'+(withCaption()?'已开':'已关')+'。';
      const answer=result==='storage'?'没能保存，检查一下电脑上的 DragonBot。':
        result==='invalid'?'电脑上还没有可用的'+label+'声线，先用文字聊吧。':
        status+(qqVoiceOn()&&!voiceReady()?label+'声线暂不可用，先用文字聊。':'')+
        (!change||change==='状态'?'\n/语音回复 开 或 关\n/语音回复 中文 或 日语\n/附带中文 开 或 关':'');
      return answer;
    }
    if(/^\/声线/i.test(text)){
      if(companion.localAsr||companion.callSource==='subscription'){
        return companion.localAsr?'这条线路用本地识别和配音。在电脑的「通话中心」选中文或日语就能换声线。':
          'GPT-Live 订阅通话用 Codex 自带的声音。你也可以在通话中心选本地中文或日语配音。';
      }
      const arg=text.slice(3).trim().toLowerCase();
      const choice=voiceKey(arg);
      const selected=effectiveVoice(profile.data,localVoices);
      const next=findPersonal(profile.data,selected)?'自定义声线':voiceName(selected);
      const options=[...localKeys,'marin','bailin','harema'].filter(k=>canUseVoice(k,localVoices)).map(k=>'/声线 '+voiceName(k));
      const hint='发 '+options.join(' 或 ')+' 就能换音色。其他内置声线可按英文名切换，完整列表和调音在电脑「通话设置」里。原生通话里也能开关变声。';
      let answer;
      if(!arg||arg==='状态'){
        answer='「原生」下一通用'+next+'。'+hint;
      }else if(!choice||!canUseVoice(choice,localVoices)){
        answer='下一通仍用'+next+'。'+hint;
      }else{
        const ok=save({...profile.data,voiceChoice:choice});
        answer=ok?'好，「原生」下一通用'+voiceName(choice)+'。'+(getCall()?.phase==='active'?'这通咱们照旧聊。':''):'没能保存声线选择，请检查本机记忆。';
      }
      return answer;
    }
  }
  return {delivery,command,follow,status,prepareRecord,
    qqVoices,voiceReady,qqVoiceOn,withCaption,voiceLanguage,updateVoice,syncSpeaker,refreshVoices,
    nativeSetup,editNative,publishNative,refreshRvc,
    callVoice:record=>callVoice(record,localVoices),
    preview:()=>effectiveVoice(profile.data,localVoices),
    accepts:key=>canUseVoice(key,localVoices)||!!findPersonal(profile.data,key),
    conversion:()=>rvcSelection(profile.data,rvc),
    setRvcOption:(next,name,value)=>setRvcOption(next,rvc,name,value)};
}
