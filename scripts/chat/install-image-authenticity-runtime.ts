/** Explicit, pinned CPU-only setup. No group image or credentials are submitted. */
import { createHash } from 'crypto';
import { createReadStream, existsSync, mkdirSync, renameSync, rmSync } from 'fs';
import { join, resolve } from 'path';
import { IMAGE_AUTHENTICITY_MODEL as MODEL, IMAGE_AUTHENTICITY_ANIME_MODEL as ANIME, IMAGE_AUTHENTICITY_TRUST as TRUST,
  IMAGE_AUTHENTICITY_REQUIREMENTS, imageAuthenticityPaths } from '../../src/chat/ImageAuthenticityModel';

const paths = imageAuthenticityPaths(resolve(process.env.CHAT_DATA_DIR || 'data/chat'));
mkdirSync(paths.root, { recursive: true });
const uv = Bun.which('uv'); if (!uv) throw new Error('请先安装 uv，再运行 bun run chat:image-authenticity:install');
async function run(args: string[]) {
  const proc = Bun.spawn(args, { stdin: 'ignore', stdout: 'inherit', stderr: 'inherit', windowsHide: true });
  if (await proc.exited !== 0) throw new Error('图片鉴别安装步骤失败');
}
async function sha256(path: string) {
  const hash = createHash('sha256'); for await (const bytes of createReadStream(path)) hash.update(bytes);
  return hash.digest('hex');
}
async function download(url: string, path: string, size: number, hash: string) {
  if (existsSync(path) && Bun.file(path).size === size && await sha256(path) === hash) return;
  const response = await fetch(url, { signal: AbortSignal.timeout(300_000) });
  if (!response.ok || !response.body) throw new Error(`安装资源下载失败 HTTP${response.status}`);
  const temporary = path + '.part'; const writer = Bun.file(temporary).writer(); const reader = response.body.getReader(); let bytes = 0;
  try {
    while (true) {
      const part = await reader.read(); if (part.done) break;
      bytes += part.value.byteLength; if (bytes > size) throw new Error('安装资源超过固定大小');
      writer.write(part.value);
    }
  } finally { await writer.end(); await reader.cancel().catch(() => undefined); reader.releaseLock(); }
  if (bytes !== size || await sha256(temporary) !== hash) { rmSync(temporary, { force: true }); throw new Error('安装资源大小/SHA256校验失败'); }
  renameSync(temporary, path);
}
if (existsSync(paths.manifest)) rmSync(paths.manifest); // Never leave an old readiness claim after partial upgrades.
if (!existsSync(paths.python)) await run([uv, 'venv', '--python', '3.12', join(paths.root, 'venv')]);
await run([uv, 'pip', 'install', '--python', paths.python, ...IMAGE_AUTHENTICITY_REQUIREMENTS]);
console.log('Downloading/verifying general MIT detector (43.8MB), anime Apache-2.0 detector (88.9MB), and pinned official C2PA trust anchors');
await download(`https://huggingface.co/${MODEL.id}/resolve/${MODEL.revision}/${MODEL.filename}?download=true`, paths.model, MODEL.size, MODEL.sha256);
await download(TRUST.source, paths.trust, TRUST.size, TRUST.sha256);
await download(`https://huggingface.co/${ANIME.id}/resolve/${ANIME.revision}/${ANIME.sourceFilename}?download=true`, paths.animeModel, ANIME.size, ANIME.sha256);
await run([paths.python, '-I', '-X', 'utf8', '-c', 'import c2pa, onnxruntime, PIL, numpy; print("Local image authenticity dependencies loaded")']);
await Bun.write(paths.manifest, JSON.stringify({ version: 2, model: MODEL, animeModel: ANIME, trust: TRUST,
  requirements: IMAGE_AUTHENTICITY_REQUIREMENTS, installedAt: new Date().toISOString(), device: 'cpu' }, null, 2));
console.log(JSON.stringify({ ready: true, root: paths.root, model: MODEL.id, animeModel: ANIME.id, device: 'cpu', experimental: true, networkDuringInspection: false }));
