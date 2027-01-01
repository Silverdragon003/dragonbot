// QQ syntax and presentation only. The host grants a synchronous, limited
// set of memory operations for the verified private message.
export const help=extras=>'我是 Astra，住在山顶天文台的银龙。照片、梗图和 GIF 都可以发给我。\n'+(extras?extras+'\n':'')+'想听声音就说「打个电话吧」，想让我看看就说「咱们视频一下」\n/通话 或 /视频通话  使用通话中心选好的声音，接听前也能切换\n/中文通话 或 /中文视频通话  直接准备中文声线\n在电脑「通话中心」里可直接拨号、选择声线、设置手机接听时是否开镜头\n/原版通话  这次关闭日语加速\n/语音回复 开 或 关  短消息用语音回复\n/语音回复 中文 或 日语  切换语音条语言，声线在电脑的「QQ」页选择\n/附带中文 开 或 关  语音后另发一条中文\n/声线  切换原生音色（Harema、Marin、Bailin 等），不限定回复语言\n/挂断  挂断或取消邀请\n/搜索 关键词  查公开资料\n/搜索引擎  查看或切换 Exa 和 OpenAI\n/出处  看刚才那条的来源\n/联网  查看搜索模式，支持 开、手动、关\n/人格  让我自我介绍\n/记忆 [页码]  查看长期记忆\n/回忆 主题  搜索相关记忆\n/记住 内容  固定一条偏好\n/忘记 编号  删除一条\n/上下文  查看原话、摘要和缓存用量\n/摘要  查看本机对话摘要\n/清空  清空近期上下文\n/清空记忆  删除全部记忆前确认\n/连发 开 或 /连发 关\n/连发 测试  试试三条消息\n/跟进 [页码]  查看待跟进的事\n/取消跟进 编号  取消一件\n/主动  查看主动聊天状态\n/主动 开 或 /主动 关\n/主动联网 开 或 /主动联网 关\n/状态  查看连接及用量';

export function showNotes(notes){
  return notes.map(n=>n.ref+'. '+(n.pinned?'★ ':'')+n.text).join('\n');
}
function listNotes(actions,page){
  const size=12,{count,items}=actions.notes(page,size);
  if(!count)return '还没有长期记忆。可以发 /记住 一条偏好。';
  const pages=Math.ceil(count/size);
  if(!items.length)return '共 '+pages+' 页，发 /记忆 页码 查看。';
  return '长期记忆 '+count+' 条 · 第 '+page+'/'+pages+' 页（★ 手动）\n'+
    showNotes(items)+'\n'+(page<pages?'下一页 /记忆 '+(page+1)+'\n':'')+
    '/回忆 主题 可搜索，/忘记 编号 可删除。';
}
function followCommand(actions,text){
  const list=/^\/(?:待)?跟进(?:\s*(\d+))?$/.exec(text);
  const cancel=/^\/取消跟进\s*[#＃]?\s*(\d+)$/.exec(text);
  if(!list&&!cancel)return text.startsWith('/取消跟进')?'发 /跟进 查看编号，再发 /取消跟进 编号。':null;
  if(cancel){
    const id=Number(cancel[1]);
    return actions.cancelReminder(id)?'已取消第 '+id+' 号跟进，其他安排不变。':
      '先发 /跟进 看编号，再发 /取消跟进 编号。';
  }
  const reminders=actions.reminders();
  const length=reminders.length;
  if(!length)return '暂时没有待跟进的事。';
  const size=10,pages=Math.ceil(length/size);
  const page=Math.min(pages,Math.max(1,Number(list[1])||1));
  const rows=reminders.slice((page-1)*size,page*size).map(f=>{
    const time=new Date(f.at).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false});
    return '#'+f.id+'　'+time+'　'+f.topic;
  });
  return ['待跟进 '+length+' 件'+(pages>1?' · 第 '+page+'/'+pages+' 页':'')+'，到时看情况再聊。',...rows,
    (page<pages?'/跟进 '+(page+1)+' 查看下一页。':'')+'/取消跟进 编号 可单独取消。'].join('\n');
}

export function describe(actions){
  const data=actions.status(),outreach=data.limits;
  const web=data.browseEnabled===false?'已关闭':!data.enabled?'随主动聊天暂停':!data.browsing?'随联网模式暂停':'已开启';
  return '主动聊天'+(data.enabled?'已开启':'已关闭')+' · 本机 09:00–23:00\n今日已主动发 '+data.pushed+'/'+outreach.limit+' 次，至少间隔 '+outreach.gapMinutes+' 分钟。'+
    '\n主动联网'+web+'，今日已逛 '+(data.browsed??0)+'/'+outreach.lookups+' 次。发 /主动联网 关 可单独暂停。'+
    (data.followCount?'\n待跟进 '+data.followCount+' 件，发 /跟进 查看。':'')+
    (data.enabled&&data.waiting?'\n等你回一句再继续。':'')+
    (data.lastResult==='linkRejected'&&data.browseEnabled===false?'\n上次网址被 QQ 拒收，已暂停主动联网。普通聊天照常。':'')+
    (data.lastResult==='failed'?'\n上次主动发送未获确认，已暂停。请检查 QQ 权限后发 /主动 开。':'');
}
export function command(actions,text){
  const follow=followCommand(actions,text);
  if(follow!==null)return follow;
  if(text==='/主动')return describe(actions);
  const toggle=/^\/主动\s*联网\s*(开|关|状态)?$/.exec(text);
  if(toggle){
    if(toggle[1]==='开'||toggle[1]==='关')actions.setBrowsing(toggle[1]==='开');
    return describe(actions);
  }
  if(/^\/主动\s*[开关]$/.test(text)){
    actions.setOutreach(text.endsWith('开'));
    return describe(actions);
  }
  const page=text.match(/^\/记忆(?:\s*(\d+))?$/);
  if(page)return listNotes(actions,Number(page[1]??1));
  if(text.startsWith('/记住')){
    if(!actions.pin(text.slice(3)))return '请用 /记住 加一条 2–80 字的偏好，避开敏感信息。';
    return '记住啦。重启后也还在，发 /记忆 可以查看。';
  }
  if(text.startsWith('/忘记')){
    const arg=text.slice(3).trim();
    if(!/^[1-9]\d*$/.test(arg)||!actions.forget(Number(arg)))return '先发 /记忆 查看编号，再发 /忘记 编号。';
    return '已删除这条记忆，同时清空近期上下文和待跟进的话题。';
  }
  if(/^\/清空记忆\s*确认$/.test(text)){
    actions.reset({notes:true});return '已清除全部长期记忆、近期上下文、对话摘要和待跟进的话题。';
  }
  if(text.startsWith('/清空记忆'))return '要删除全部长期记忆和近期上下文，请发 /清空记忆 确认。';
  if(text==='/清空'||text==='/reset'){
    actions.reset();return '已清空近期上下文、对话摘要和待跟进的话题。长期记忆保留。';
  }
  return null;
}
