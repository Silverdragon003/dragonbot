import {createHash} from 'node:crypto';
import {createReadStream, existsSync} from 'node:fs';
import {delimiter,join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {blueWhale, ffmpegSha256, modelRoot, localRoot, projectRoot, tunnelExe, tunnelSha256} from '../platform/paths.mjs';
import {electronReady, supportedNode, webReady} from './setup/desktop.mjs';
import {voicePaths, referenceCatalog} from '../providers/tts/voice-paths.mjs';
import {canSpeak,hasModel,hasEngine} from '../providers/tts/live-speech.mjs';
import {asrAvailable,qwenAsr} from '../providers/asr/local-asr.mjs';
import {canConvert} from '../providers/conversion/live-vc-worker.mjs';
import {loadAvatar,avatarRuntimes} from '../apps/call/avatar.mjs';

const compact=process.argv.includes('--compact');
function report(label, ok, help, required = false) {
  if(compact&&(ok||!required))return;
  const state = ok ? '通过' : required ? '缺少' : '可选';
  console.log('[' + state + '] ' + label + (ok ? '' : ' · ' + help));
  if (required && !ok) process.exitCode = 1;
}
async function matches(file, expected) {
  if (!expected) return false;
  const hash = createHash('sha256');
  try {
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    return hash.digest('hex') === expected;
  } catch {
    return false;
  }
}
console.log('只检查本机文件和运行环境。不会登录账号、打开摄像头或调用外部 API。');
report('Node.js ' + process.version, supportedNode(), '请使用 Node.js 22.13 或更新版本', true);
const windows=process.platform==='win32'&&process.arch==='x64';
const basic='运行安装环境.cmd，选择 0 安装 3.0 基础环境';
report('Web 管理页', webReady(join(projectRoot,'apps','web')), windows?basic:'运行 npm ci --prefix apps/web --ignore-scripts 和 node apps/web/build.mjs', true);
report('Electron 桌面端', electronReady(join(projectRoot,'apps','desktop'),process.platform),
  windows?basic:'如需桌面端，运行 npm ci --prefix apps/desktop --ignore-scripts 和 npm run runtime --prefix apps/desktop', windows);
for (const name of ['@tencent-connect/qqbot-nodejs', '@tencent-connect/qqbot-connector', 'qrcode-terminal/vendor/QRCode/index.js', 'ws', 'fflate', 'silk-wasm']) {
  let ok = false;
  try { ok = existsSync(new URL(import.meta.resolve(name))); } catch {}
  report(name, ok, windows?basic:'请运行 npm ci --ignore-scripts', true);
}
// Importing the agents also catches incomplete transitive dependencies.
for (const [name, agent] of [['undici', 'ProxyAgent'], ['https-proxy-agent', 'HttpsProxyAgent']]) {
  let ok = false;
  try { ok = typeof (await import(name))[agent] === 'function'; } catch {}
  report(name, ok, windows?basic:'请运行 npm ci --ignore-scripts', true);
}
for (const name of ['scripts/dragonbot.mjs', 'scripts/desktop.mjs', 'scripts/start.ps1', 'platform/windows/shortcuts.ps1', 'apps/desktop/main.mjs', 'apps/desktop/launcher.mjs',
                    '更新 DragonBot.cmd','scripts/update.mjs','scripts/update/archive.mjs','scripts/update/build.mjs',
                    'scripts/update/git.mjs','scripts/update/github.mjs','platform/runtime/install-lock.mjs',
                    'platform/windows/desktop-link.mjs','platform/windows/desktop-link.ps1','apps/desktop/maintenance.mjs',
                    'apps/server/host.mjs', 'apps/server/portal.mjs', 'apps/server/management.mjs', 'apps/server/desktop.mjs',
                    'providers/subscription/proxy.mjs', 'providers/subscription/proxy-settings.mjs', 'providers/subscription/proxy-check.mjs', 'providers/subscription/network.mjs',
                    'apps/server/companion-tools.mjs', 'providers/profile.mjs', 'providers/llm/provider.mjs',
                    'providers/realtime/native-preview.mjs', 'providers/realtime/native-studio.mjs', 'providers/realtime/native-voice.mjs',
                    'apps/server/bridge.mjs', 'platform/imports.mjs', 'platform/storage/import.mjs', 'providers/tts/voice-import.mjs',
                    'apps/server/speech-host.mjs', 'providers/tts/speech-ipc.mjs', 'providers/tts/speech-pool.mjs',
                    'providers/tts/voice-styles.mjs', 'providers/tts/runtime/style-presets.json',
                    'platform/storage/editor.mjs', 'core/memory/export.mjs', 'apps/call/client/live.html',
                    'apps/call/studio/preview.html', 'apps/call/studio/preview.css', 'apps/call/studio/preview.js',
                    'presets/astra/personality.md', 'presets/astra/voice.md', 'presets/whale/personality.md', 'presets/whale/voice.md',
                    'providers/llm/call-skill.md', 'assets/astra.ico']) {
  report(name, existsSync(join(projectRoot, name)), '请检查源码是否完整', true);
}

if (existsSync(modelRoot)) {
  const result = spawnSync(process.execPath, [join(projectRoot, 'scripts', 'setup-memory.mjs'), '--check'],
    {windowsHide: true, timeout: 60000});
  report('BGE 向量检索', result.status === 0, '请运行 node scripts/setup-memory.mjs --check 诊断');
} else {
  report('BGE 向量检索', false, '当前使用关键词，可运行 npm run setup:memory');
}
report('手机隧道 · 按需启动', await matches(tunnelExe, tunnelSha256), '按需启动需要指定版本的 local/bin/cloudflared.exe，已有连接器和电脑直连不受影响');
report('FFmpeg',(process.env.PATH??'').split(delimiter).some(dir=>dir&&existsSync(join(dir,'ffmpeg.exe')))||
  await matches(join(localRoot,'bin','ffmpeg.exe'),ffmpegSha256),
  '可运行安装环境.cmd 选 FFmpeg，未安装时本机语音可使用 WAV');
report('个人插画', existsSync(join(localRoot, 'assets', 'astra-ns.jpg')), '未配置时使用默认界面');
const dragon=loadAvatar();
const renderers=avatarRuntimes();
report('LangCore 渲染组件',renderers.has('/dragon-runtime.js'),'安装方式见 docs/可选组件.md');
report('Cubism Web 渲染组件',renderers.has('/cubism-core.js'),'可用官方 5 R6 压缩包安装');
report((dragon?.custom?'自选动态形象':'银龙动态形象')+(dragon?.decisions?' · 已允许 Decisions 表情':''),!!dragon,'使用静态头像，安装方式见 docs/可选组件.md');
report('大肥鱼 · 蓝鲸女仆',!!loadAvatar(undefined,'whale'),'运行安装环境.cmd 选择 11，不安装也能使用大肥鱼人格');
report('本地识别 · SenseVoice',asrAvailable(),'运行安装环境.cmd 选择 10，或选 4 使用 Qwen3-ASR');
report('本地识别 · Qwen3-ASR 0.6B INT8',asrAvailable(undefined,qwenAsr),'运行安装环境.cmd 选择 4，使用 CPU，和 SenseVoice 可任选其一');
if (voicePaths.error) {
  report('本机语音配置', false, voicePaths.error, true);
} else {
  const clips = referenceCatalog();
  const builtIn=hasEngine('irodori')&&!voicePaths.referenceSha256;
  if(builtIn)report('内置银龙声线 · 仅日语',clips.some(v=>v.id==='iro'&&v.bundled&&v.language==='ja'),
    '请从完整源码恢复 assets/voices/iro.wav',true);
  if(hasModel('zh')&&!voicePaths.referenceVoices?.some(v=>v.id==='whale')){
    const whale=clips.find(v=>v.id==='whale'&&v.bundled&&v.language==='zh');
    report('内置大肥鱼声线 · 仅中文',!!whale&&canSpeak('zh',whale.id),
      '请从完整源码恢复 '+blueWhale.asset+'，并检查中文配音引擎',true);
  }
  const configured=clips.filter(v=>!v.bundled);
  const expected = Number(!!voicePaths.referenceSha256) + (voicePaths.referenceVoices?.length ?? 0);
  if(hasEngine('voxcpm'))report('VoxCPM 2 引擎文件（旧版兼容）',true);
  report('Breeze TTS 2 INT4 引擎文件（中文）',hasEngine('breeze-int4'),'运行安装环境.cmd 选择 1 自动安装，或选 I 连接已有目录');
  report('Breeze TTS 2 原版引擎文件（中文）',hasEngine('breeze'),'运行安装环境.cmd 选择 2 自动安装，或选 B 连接已有目录');
  report('Irodori 引擎文件（仅日语）',hasEngine('irodori'),'运行安装环境.cmd 选择 3 安装 Irodori');
  for(const [lang,name] of [['zh','中文'],['ja','日语']]){
    if(hasModel(lang))report(name+' 可用参考音',clips.some(clip=>canSpeak(lang,clip.id)),
      '可在通话中心导入对应语言的声线，已导入的个人声线请在面板查看');
  }
  if(expected)report('配置文件中的参考声线 '+configured.length+' / '+expected,configured.length===expected,'请核对 references 下的 WAV 文件和 SHA-256');
  if(!compact&&(hasModel('zh')||hasModel('ja')))console.log('面板导入的声线请在「通话中心 → 编辑声线」查看，此处不读取私人声线库。');
  report('RVC 变声文件', canConvert(), '请检查独立的 RVC 运行环境和音色权重');
}
console.log('语音检查不加载 GPU 模型。账号权限与密钥由启动后的面板检查。');
