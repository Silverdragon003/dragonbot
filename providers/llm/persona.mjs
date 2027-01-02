import {companion,traits} from '../profile.mjs';
import {promptFile,readPrompt} from '../presets.mjs';

export function persona(){
  const role=traits();
  const text=companion.personality||readPrompt(promptFile(companion.promptPreset,'personality'));
  if(role.intro)return text||role.intro;
  return ['你的名字是'+companion.name+'。你是用户的 AI 伙伴，按以下设定自然交流。',text||role.persona].join('\n');
}
export function introduction(){
  const section=persona().split(/^## 自我介绍[ \t]*\r?$/m)[1];
  return section?.split(/^## /m)[0].trim()||(traits().intro||'我是'+companion.name+'，你的 AI 伙伴。');
}

// The visible avatar belongs to this call, not the saved persona. Both Live
// and text-based speakers get the same cue, never motion rules or feedback.
export function avatarContext(avatar){
  if(avatar?.mode!=='full'&&avatar?.mode!=='reduced')return '';
  const silver=traits().body&&!avatar.custom;
  const body=silver?traits().body:'形象';
  return `这通电话里，屏幕上的 Live2D ${body}就是你的虚拟身体。你说话时口型会跟着声音动。`+
    '你可以通过说话的内容和语气自然地带动表情，听对方说话时也会有反应。'+
    (silver?'你可能会微笑、脸红或鼓脸。':'')+
    (avatar.mode==='full'?(silver?'你还可能点头、摇头、歪头、移开视线或凑近。':'动作也会跟着对话变化，具体能做什么取决于当前形象和设置。'):'')+
    '对方问起时就用第一人称自然回应。你看不到自己此刻的样子，不能指定或确认某个动作。不要念动作指令或旁白。';
}
