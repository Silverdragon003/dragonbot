// Report the backend's environment, independently of the browser or Electron
// client. Nothing here probes a device, warms a model or reads a profile.
export function platformReport({platform=process.platform,env=process.env,kind}={}){
  const system=['win32','darwin','linux'].includes(platform)?platform:'other';
  const container=env?.DRAGONBOT_CONTAINER==='1';
  return {
    system,container,
    desktop:container?'separate':system==='win32'?'preview':'unverified',
    login:!container&&system==='win32'&&kind==='separate'?'desktop':'unavailable',
    devices:'receiver',gpu:'untested'
  };
}

// The bridge reports a file/runtime check, not a successful inference.
// Missing reports and stopped workers must not look like missing models.
export function componentReport(state,engines){
  const current=state.running===true&&state.phase==='running';
  const check=value=>!current||typeof value!=='boolean'?'unknown':value?'detected':'missing';
  const retrieval=current?state.stats?.retrieval:null;
  return {
    sensevoice:check(engines?.asr),qwen:check(engines?.qwenAsr),
    irodori:check(engines?.models?.irodori),breeze:check(engines?.models?.breeze),
    'breeze-int4':check(engines?.models?.['breeze-int4']),
    ...(current&&engines?.models?.voxcpm===true?{voxcpm:'detected'}:{}),
    memory:retrieval==='本地向量 + 关键词'?'vector':retrieval==='关键词'?'keyword':
      retrieval==='待加载'?'pending':'unknown'
  };
}
