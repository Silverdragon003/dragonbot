import {createHash} from 'node:crypto';
import {copyFile, mkdir, mkdtemp, readFile, rename, rmdir, stat, unlink, writeFile} from 'node:fs/promises';
import {dirname, join, resolve} from 'node:path';
import {localRoot, modelRoot, projectRoot} from '../platform/paths.mjs';
import {download, ensureDir} from './setup/files.mjs';
import {installDeps, npmRunner} from './setup/npm.mjs';
import {bgeOrigin,sourceMode} from './setup/sources.mjs';

const manifest = [
  ['LICENSE', 1065, '587a673933425dbc36ec61268d3b954051b2d3ef3c9b322ede357976055ffdd5'],
  ['tokenizer.json', 439125, '48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26'],
  ['tokenizer_config.json', 367, 'e6f3b96db926a37d4039995fbf5ad17de158dfb8f6343d607e4dbaad18d75f5a'],
  ['onnx/model_quantized.onnx', 24010842, '15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc']
];

function verify(bytes, path, size, hash) {
  if (bytes.length !== size || createHash('sha256').update(bytes).digest('hex') !== hash) {
    throw Error('内容与锁定的模型版本不一致，已停止安装。文件 ' + path);
  }
}

async function verifyModel(folder) {
  for (const [path, size, hash] of manifest) {
    verify(await readFile(join(folder, path.split('/').at(-1))), path, size, hash);
  }
}

async function install(from) {
  const parent = dirname(modelRoot);
  await mkdir(parent, {recursive: true});
  // Keep interrupted online downloads across installer runs. Only copy
  // manifest entries into the fresh staging directory, never the cache itself.
  const cache = !from && sourceMode() !== 'offline' && join(localRoot, 'downloads', 'bge-small-zh-v1.5');
  if (cache) {
    ensureDir(dirname(cache));
    ensureDir(cache);
  }
  const staging = await mkdtemp(join(parent, '.bge-'));
  const created = [];
  try {
    for (const [path, size, hash] of manifest) {
      const name = path.split('/').at(-1);
      const license = name === 'LICENSE';
      const dest = join(staging, name);
      created.push(dest);
      if (!license && !from) {
        const file = cache ? join(cache, hash) : dest;
        if (!cache) created.push(dest + '.part');
        await download({url:bgeOrigin + path, file, name, hash, size});
        if (cache) await copyFile(file, dest);
      } else {
        const bytes = await readFile(license ? new URL('../src/memory/engine/BGE-LICENSE.txt', import.meta.url) : join(from, name));
        verify(bytes, path, size, hash);
        await writeFile(dest, bytes, {flag: 'wx'});
      }
    }
    await verifyModel(staging);
    await rename(staging, modelRoot);
  } catch (error) {
    for (const file of created) await unlink(file).catch(() => {});
    await rmdir(staging).catch(() => {});
    throw error;
  }
}

async function main(args) {
  const withDeps = args[0] === '--with-deps';
  if (withDeps) args = args.slice(1);
  const check = args.length === 1 && args[0] === '--check';
  const from = args.length === 2 && args[0] === '--from' && args[1] ? resolve(args[1]) : null;
  if (args.length && !check && !from) throw Error('用法为 node scripts/setup-memory.mjs [--check | --from 目录]');
  if (withDeps && !check) {
    console.log('  1/3  安装向量引擎 · npm 依赖（含 ONNX 运行库）');
    await installDeps(join(projectRoot, 'src', 'memory', 'engine'), npmRunner(localRoot), localRoot);
  }
  if (!check) console.log('  2/3  准备并校验 BGE 中文模型 · 约 24 MB');
  const current = await stat(modelRoot).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!current) {
    if (check) throw Error('尚未安装 BGE，请运行 npm run setup:memory');
    try { await install(from); }
    catch (error) { throw Error('BGE 模型 · ' + error.message); }
  } else {
    // Never replace an existing directory or start inference on an unverified model.
    await verifyModel(modelRoot);
    if (!check) console.log('  已校验本地模型，跳过下载。');
  }
  if (!check) console.log('  3/3  CPU 推理自检 …');
  try {
    const {encode} = await import('../providers/embedding/encoder.mjs');
    const [row] = await encode(['星星']);
    if (row.length !== 512 || !row.every(Number.isFinite)) throw Error('向量输出异常');
  } catch (error) { throw Error('CPU 推理自检 · ' + error.message); }
  console.log('本地 BGE 校验通过，CPU 推理正常。');
}
main(process.argv.slice(2)).catch(error => {
  console.error('向量检索未就绪。' + error.message);
  process.exitCode = 1;
});
