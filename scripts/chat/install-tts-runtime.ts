/** Explicit setup only. Open weights and an isolated Python runtime; synthesis itself stays offline. */
import { createHash } from 'crypto';
import { createReadStream, existsSync, mkdirSync, renameSync } from 'fs';
import { dirname, join, resolve } from 'path';

const root = resolve(process.env.CHAT_DATA_DIR || 'data/chat', 'tts');
const python = join(root, 'venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
const uv = Bun.which('uv');
if (!uv) throw new Error('请先安装 uv，再运行 bun run chat:tts:install');
mkdirSync(root, { recursive: true });
async function run(command: string[]) {
  const proc = Bun.spawn(command, { stdin: 'ignore', stdout: 'inherit', stderr: 'inherit', windowsHide: true });
  if (await proc.exited !== 0) throw new Error('本地 TTS 安装步骤失败，请查看上方输出');
}
if (!existsSync(python)) await run([uv, 'venv', '--python', '3.12', join(root, 'venv')]);
const cpuOnly = process.argv.includes('--cpu');
await run([uv, 'pip', 'install', '--python', python, 'torch==2.9.1', 'torchaudio==2.9.1',
  '--index-url', `https://download.pytorch.org/whl/${cpuOnly ? 'cpu' : 'cu128'}`]);
await run([uv, 'pip', 'install', '--python', python, 'qwen-tts==0.1.1', 'transformers==4.57.3', 'accelerate==1.12.0',
  'soundfile==0.13.1', 'librosa==0.11.0', 'einops==0.8.2']);

const design = process.argv.includes('--voice-design');
const model = `Qwen/Qwen3-TTS-12Hz-1.7B-${design ? 'VoiceDesign' : 'CustomVoice'}`;
const revision = design ? '5ecdb67327fd37bb2e042aab12ff7391903235d3' : '0c0e3051f131929182e2c023b9537f8b1c68adfe';
const directory = join(root, design ? 'voice-design' : 'model');
const files = [
  { name: 'config.json', size: design ? 4421 : 4908 }, { name: 'generation_config.json', size: 245 },
  { name: 'merges.txt', size: 1671839 }, { name: 'vocab.json', size: 2776833 },
  { name: 'tokenizer_config.json', size: 7344 }, { name: 'preprocessor_config.json', size: 127 },
  { name: 'model.safetensors', size: 3833402552, sha256: design
    ? '391e8db219f292c515297cdceeb43e4eae67cdde35fa57e79a6a8a532fca0522'
    : '38b1d5971bdbd982b561cccec982669a53b0537c3cf5e9bd4778ed07bb2f5137' },
  { name: 'speech_tokenizer/config.json', size: 2336 }, { name: 'speech_tokenizer/configuration.json', size: 76 },
  { name: 'speech_tokenizer/preprocessor_config.json', size: 234 },
  { name: 'speech_tokenizer/model.safetensors', size: 682293092, sha256: '836b7b357f5ea43e889936a3709af68dfe3751881acefe4ecf0dbd30ba571258' },
];
async function sha256(path: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}
for (const file of files) {
  const path = join(directory, file.name); mkdirSync(dirname(path), { recursive: true });
  if (existsSync(path) && Bun.file(path).size === file.size && (!file.sha256 || await sha256(path) === file.sha256)) continue;
  // Both official models pin the identical speech tokenizer. Verify and reuse its large weight.
  const reusable = join(root, design ? 'model' : 'voice-design', file.name);
  if (file.name.startsWith('speech_tokenizer/') && file.sha256 && existsSync(reusable)
    && Bun.file(reusable).size === file.size && await sha256(reusable) === file.sha256) {
    await Bun.write(path, Bun.file(reusable)); continue;
  }
  console.log(`Downloading pinned TTS ${file.name} (${Math.round(file.size / 1024 ** 2)} MiB)`);
  const response = await fetch(`https://huggingface.co/${model}/resolve/${revision}/${file.name}?download=true`, { signal: AbortSignal.timeout(1_800_000) });
  if (!response.ok || !response.body) throw new Error(`TTS model download HTTP ${response.status}`);
  const temporary = path + '.part';
  const writer = Bun.file(temporary).writer(); const reader = response.body.getReader(); let bytes = 0;
  const digest = createHash('sha256');
  try {
    while (true) {
      const { done, value } = await reader.read(); if (done) break;
      bytes += value.byteLength;
      if (bytes > file.size) throw new Error('TTS model size mismatch');
      digest.update(value); writer.write(value);
    }
  } finally { await writer.end(); await reader.cancel().catch(() => undefined); reader.releaseLock(); }
  if (bytes !== file.size || (file.sha256 && digest.digest('hex') !== file.sha256)) throw new Error('TTS model failed size/SHA256 verification');
  renameSync(temporary, path);
}
await Bun.write(join(directory, 'runtime.json'), JSON.stringify({ model, revision, license: 'Apache-2.0', files }));
console.log(JSON.stringify({ ready: true, python, modelDir: directory, synthesisNetwork: false, paidApi: false }));
