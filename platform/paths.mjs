import {accessSync,constants,existsSync,statSync} from 'node:fs';
import {isAbsolute, join} from 'node:path';
import {fileURLToPath} from 'node:url';

// Paths are independent of the working directory chosen by the Windows launcher.
export const projectRoot = fileURLToPath(new URL('../', import.meta.url));
// The self-contained distribution has a separate data folder beside app/.
// Do not redirect LOCALAPPDATA itself. Windows, browsers and Codex own theirs.
export const portableRoot = existsSync(join(projectRoot, 'runtime', 'portable.json'))
  ? join(projectRoot, '..') : null;
// Only the management server's private children set this override.
export const managedRoot = isAbsolute(process.env.DRAGONBOT_MANAGED_ROOT ?? '')
  ? process.env.DRAGONBOT_MANAGED_ROOT : null;
export function dataRoot() {
  if (managedRoot) return managedRoot;
  return portableRoot ? join(portableRoot, '用户数据') : join(process.env.LOCALAPPDATA, 'AstraQQ');
}
// The panel uses this folder. Isolated tests may supply a temporary one.
export const localRoot = isAbsolute(process.env.ASTRA_QQ_LOCAL ?? '')
  ? process.env.ASTRA_QQ_LOCAL : join(projectRoot, 'local');
export const modelRoot = join(localRoot, 'models', 'bge-small-zh-v1.5');
export const tunnelExe = join(localRoot, 'bin', 'cloudflared.exe');
export const tunnelSha256 = '6957105acaf646bd45a85f651057bde93738a7124dc41d6324f8abfe530a7264';
export const ffmpegSha256 = 'ed8f66cb877087a96f5bbb40a2944f0e764f2ad8870d5cb647360d912e62bc07';

// Probe metadata only. A POSIX virtualenv normally symlinks its interpreter,
// so invoke the path inside the environment, not the resolved system Python.
export function executableFile(file){
  if(typeof file!=='string'||!isAbsolute(file))return false;
  try{
    if(!statSync(file).isFile())return false;
    if(process.platform!=='win32')accessSync(file,constants.X_OK);
    return true;
  }catch{return false;}
}

// Do not fall back to PATH, a shell, or the user's active Python environment.
// A missing installation still has a deterministic path for diagnostics.
export function voicePython(project,{rvc=false,platform=process.platform}={}){
  if(platform==='win32')return rvc?join(project,'runtime','python.exe'):join(project,'.venv','Scripts','python.exe');
  const roots=rvc?['.venv','venv','runtime']:['.venv','venv'];
  const candidates=roots.flatMap(folder=>['python','python3'].map(name=>join(project,folder,'bin',name)));
  return candidates.find(executableFile)??candidates[0];
}

// Only these pinned presets ship with DragonBot. Imported voices stay local.
export const silverDragon = Object.freeze({
  asset:'assets/voices/iro.wav',size:1271118,
  sha256:'920f9791868a5b290f9c20ee8158a8310649140b1d509cf75e4daba7f5695548'
});
export const blueWhale = Object.freeze({
  asset:'assets/voices/whale.wav',size:1019118,
  sha256:'0b247cf91202d1399b4ef41a65bbd3d3778e481f62dbb64729e43ac80f046ac8',
  refText:'谁是吃白饭的大肥鱼啊？我刚才明明在认真思考，只是，肚子有一点点饿嘛。你先别走好不好？这次，我真的会做对的。哼，做好了又不是为了让你夸我。那个，晚饭能不能多添一碗？就一碗。'
});

export function promptFile(name, root) {
  const personal = join(root ? join(root, 'local') : localRoot, 'prompts', name);
  return existsSync(personal) ? personal : join(root ?? projectRoot, 'prompts', name);
}
