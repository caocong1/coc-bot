/** Explicit installation of the pinned local B voice. Generation never downloads models. */
import { createHash } from 'crypto';
import { createReadStream, existsSync, mkdirSync, renameSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { COSYVOICE_MODEL_REVISION, COSYVOICE_SOURCE_REVISION, LOCAL_COSYVOICE_MODEL, TIANJIN_REFERENCE_SHA256, TIANJIN_REFERENCE_TEXT } from '../../src/chat/ChatAudioConfig';

const root = resolve(process.env.CHAT_DATA_DIR || 'data/chat', 'tts/cosyvoice3');
const source = join(root, 'source');
const python = join(root, 'venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
const uv = Bun.which('uv');
const git = Bun.which('git');
if (!uv || !git) throw new Error('CosyVoice3安装需要uv和git');
mkdirSync(root, { recursive: true });
async function run(command: string[], capture = false): Promise<string> {
  const proc = Bun.spawn(command, { stdin: 'ignore', stdout: capture ? 'pipe' : 'inherit', stderr: 'inherit', windowsHide: true });
  const output = capture ? await new Response(proc.stdout).text() : '';
  if (await proc.exited !== 0) throw new Error('CosyVoice3安装失败，请查看上方输出');
  return output.trim();
}
if (!existsSync(join(source, '.git'))) {
  await run([git, 'clone', '--no-checkout', '--filter=blob:none', 'https://github.com/FunAudioLLM/CosyVoice.git', source]);
  await run([git, '-C', source, 'checkout', '--detach', COSYVOICE_SOURCE_REVISION]);
}
if (await run([git, '-C', source, 'rev-parse', 'HEAD'], true) !== COSYVOICE_SOURCE_REVISION) throw new Error('CosyVoice3现有源码版本不同，请保留现有目录并使用新的安装目录');
if (await run([git, '-C', source, 'status', '--porcelain'], true)) throw new Error('CosyVoice3源码存在本地修改，安装器不会覆盖');
await run([git, '-C', source, 'submodule', 'update', '--init', '--depth', '1']);
if (!existsSync(python)) await run([uv, 'venv', '--python', '3.10', join(root, 'venv')]);
await run([uv, 'pip', 'install', '--python', python, 'torch==2.3.1', 'torchaudio==2.3.1', '--index-url',
  `https://download.pytorch.org/whl/${process.argv.includes('--cpu') ? 'cpu' : 'cu121'}`]);
await run([uv, 'pip', 'install', '--python', python,
  '--build-constraints', resolve(import.meta.dir, 'tts/cosyvoice-build-constraints.txt'),
  '--requirements', resolve(import.meta.dir, 'tts/cosyvoice-requirements.txt')]);
await Bun.write(join(root, 'installed-requirements.txt'), await run([uv, 'pip', 'freeze', '--python', python], true) + '\n');

const repository = `FunAudioLLM/${LOCAL_COSYVOICE_MODEL}`;
const response = await fetch(`https://huggingface.co/api/models/${repository}/revision/${COSYVOICE_MODEL_REVISION}?blobs=true`, { signal: AbortSignal.timeout(30000) });
if (!response.ok) throw new Error(`CosyVoice3模型清单HTTP ${response.status}`);
const metadata = await response.json() as { sha: string; siblings: Array<{ rfilename: string; size: number; lfs?: { sha256: string } }> };
if (metadata.sha !== COSYVOICE_MODEL_REVISION) throw new Error('CosyVoice3模型提交不匹配');
const names = ['CosyVoice-BlankEN/config.json', 'CosyVoice-BlankEN/generation_config.json', 'CosyVoice-BlankEN/merges.txt',
  'CosyVoice-BlankEN/model.safetensors', 'CosyVoice-BlankEN/tokenizer_config.json', 'CosyVoice-BlankEN/vocab.json',
  'campplus.onnx', 'config.json', 'configuration.json', 'cosyvoice3.yaml', 'flow.pt', 'hift.pt', 'llm.pt', 'speech_tokenizer_v3.onnx'];
async function sha256(path: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}
async function download(url: string, path: string, size?: number, expectedHash?: string) {
  mkdirSync(dirname(path), { recursive: true });
  if (existsSync(path) && (size === undefined || Bun.file(path).size === size) && (!expectedHash || await sha256(path) === expectedHash)) return;
  console.log(`Downloading ${path.slice(root.length + 1)}${size ? ` (${Math.round(size / 1024 ** 2)} MiB)` : ''}`);
  const result = await fetch(url, { signal: AbortSignal.timeout(1800000) });
  if (!result.ok || !result.body) throw new Error(`CosyVoice3下载HTTP ${result.status}`);
  const writer = Bun.file(path + '.part').writer(); const reader = result.body.getReader();
  const hash = createHash('sha256'); let bytes = 0; let last = Date.now();
  try {
    while (true) {
      const part = await reader.read(); if (part.done) break;
      bytes += part.value.length;
      if (bytes > (size ?? 4 * 1024 ** 2)) throw new Error('CosyVoice3下载大小超限');
      hash.update(part.value); writer.write(part.value);
      if (Date.now() - last > 10000) { console.log(`Downloaded ${Math.round(bytes / 1024 ** 2)} MiB`); last = Date.now(); }
    }
  } finally { await writer.end(); await reader.cancel().catch(() => undefined); reader.releaseLock(); }
  if ((size !== undefined && size !== bytes) || (expectedHash && expectedHash !== hash.digest('hex'))) throw new Error('CosyVoice3文件大小/SHA-256校验失败');
  renameSync(path + '.part', path);
}
const files = [];
for (const name of names) {
  const file = metadata.siblings.find(item => item.rfilename === name);
  if (!file || !Number.isSafeInteger(file.size) || file.size <= 0 || (file.size > 4 * 1024 ** 2 && !/^[a-f0-9]{64}$/.test(file.lfs?.sha256 ?? ''))) throw new Error(`CosyVoice3模型清单无效：${name}`);
  await download(`https://huggingface.co/${repository}/resolve/${COSYVOICE_MODEL_REVISION}/${name}?download=true`, join(root, 'model', name), file.size, file.lfs?.sha256);
  files.push(file);
}
const referenceUrl = 'https://raw.githubusercontent.com/QwenAudio/FunAudioLLM.github.io/master/cosyvoice3/audio/prompt/dialect/tianjin_wav000_0192_tianjin_dialect_3_64_0_53600_addLeadSil80_addTrailSil160_trim_db27.wav';
await download(referenceUrl, join(root, 'tianjin-reference.wav'), 112364, TIANJIN_REFERENCE_SHA256);
await Bun.write(join(root, 'model/runtime.json'), JSON.stringify({ repository, revision: COSYVOICE_MODEL_REVISION, sourceRevision: COSYVOICE_SOURCE_REVISION, license: 'Apache-2.0', files }, null, 2));
await Bun.write(join(root, 'reference.json'), JSON.stringify({ url: referenceUrl, sha256: TIANJIN_REFERENCE_SHA256, transcript: TIANJIN_REFERENCE_TEXT,
  use: 'B zero-shot reference from official research demo; model license is not a reference redistribution license.' }, null, 2));
console.log(JSON.stringify({ ready: true, model: LOCAL_COSYVOICE_MODEL, python, modelDir: join(root, 'model'), voice: 'tianjin_male', mode: 'zero_shot', synthesisNetwork: false, paidApi: false }));
