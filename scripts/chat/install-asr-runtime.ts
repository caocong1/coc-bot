/** Explicit setup only: a native Python venv and pinned offline ASR weights under runtime data. */
import { createHash } from 'crypto';
import { createReadStream, existsSync, mkdirSync, renameSync } from 'fs';
import { join, resolve } from 'path';

const root = resolve(process.env.CHAT_DATA_DIR || 'data/chat', 'asr');
mkdirSync(root, { recursive: true });
const python = join(root, 'venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
const uv = Bun.which('uv');
if (!uv) throw new Error('请先安装 uv，再运行 bun run chat:asr:install');
async function run(command: string[]) {
  const proc = Bun.spawn(command, { stdin: 'ignore', stdout: 'inherit', stderr: 'inherit', windowsHide: true,
    env: { ...process.env, HF_HUB_DISABLE_IMPLICIT_TOKEN: '1', HF_HUB_DISABLE_TELEMETRY: '1' } });
  if (await proc.exited !== 0) throw new Error(`ASR 安装步骤失败：${command[0]}`);
}
if (!existsSync(python)) await run([uv, 'venv', '--python', '3.12', join(root, 'venv')]);
// faster-whisper 1.2.1 uses PyAV's metadata_errors argument, removed in newer PyAV releases.
await run([uv, 'pip', 'install', '--python', python, 'faster-whisper==1.2.1', 'ctranslate2==4.8.4', 'av==16.1.0']);
const model = 'mobiuslabsgmbh/faster-whisper-large-v3-turbo';
const revision = '0a363e9161cbc7ed1431c9597a8ceaf0c4f78fcf';
const weightsSha256 = 'e76620f83d5f5b69efd3d87e3dc180c1bd21df9fbebacfd4335e5e1efcc018da';
const directory = join(root, 'model'); mkdirSync(directory, { recursive: true });
const files = [{ name: 'model.bin', size: 1617884929 }, { name: 'config.json', size: 2263 },
  { name: 'preprocessor_config.json', size: 340 }, { name: 'tokenizer.json', size: 2710337 }, { name: 'vocabulary.json', size: 1068114 }];
async function sha256(path: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}
for (const file of files) {
  const path = join(directory, file.name);
  if (existsSync(path) && Bun.file(path).size === file.size && (file.name !== 'model.bin' || await sha256(path) === weightsSha256)) continue;
  console.log(`Downloading pinned ASR ${file.name} (${Math.round(file.size / 1024 ** 2)} MiB)`);
  const response = await fetch(`https://huggingface.co/${model}/resolve/${revision}/${file.name}?download=true`, { signal: AbortSignal.timeout(600_000) });
  if (!response.ok || !response.body) throw new Error(`ASR model download HTTP${response.status}`);
  const temporary = path + '.part';
  const writer = Bun.file(temporary).writer();
  const reader = response.body.getReader();
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > file.size) throw new Error('ASR model size mismatch');
      writer.write(value);
    }
  } finally { await writer.end(); await reader.cancel().catch(() => undefined); reader.releaseLock(); }
  if (bytes !== file.size || (file.name === 'model.bin' && await sha256(temporary) !== weightsSha256)) throw new Error('ASR model failed size/SHA256 verification');
  renameSync(temporary, path);
}
await Bun.write(join(directory, 'runtime.json'), JSON.stringify({ model, revision, weightsSha256 }));
console.log(JSON.stringify({ ready: true, python, modelDir: join(root, 'model'), device: 'cpu', computeType: 'int8', networkDuringTranscription: false }));
