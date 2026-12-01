/** Bounded offline inference. Only group-authorized received bytes reach the child. */
import { createHash } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import { resolve } from 'path';
import type { ImageBytes } from './ChatImage';
import { MAX_IMAGE_SOURCE_BYTES, MAX_IMAGE_PIXELS } from './ChatImage';
import { IMAGE_AUTHENTICITY_MODEL as MODEL, IMAGE_AUTHENTICITY_ANIME_MODEL as ANIME, IMAGE_AUTHENTICITY_TRUST as TRUST,
  imageAuthenticityPaths, type ImageAuthenticityModelSpec, type ImageAuthenticityDomain } from './ImageAuthenticityModel';

export interface ImageAuthenticityEvidence {
  status: 'completed'; experimental: true;
  requestedDomain?: ImageAuthenticityDomain;
  input: { sha256: string; bytes: number; width: number; height: number; firstFrameOnly: boolean };
  provenance: { status: 'missing' | 'present' | 'unavailable' | 'failed'; validationState?: string; activeManifest?: string;
    signerTrust: 'trusted' | 'untrusted' | 'not_verified'; validationCodes: string[];
    claims: Array<{ manifest: string; action: string; digitalSourceType: string }>;
    claimsTruncated: boolean; error?: string };
  detector: { model: string; revision: string; weightsSha256: string; rawLogit: number | null; score: number | null; threshold: number;
    signal: 'ai_leaning' | 'below_threshold' | 'not_assessed'; reason?: string; preprocessing: string;
    region: { left: number; top: number; width: number; height: number } | null };
  limitations: string[];
}
export type ImageAuthenticityResult = ImageAuthenticityEvidence | { status: 'disabled' | 'unavailable' | 'failed'; reason: string };

let queue: Promise<void> = Promise.resolve();
let pending = 0;

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise((accept, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    promise.then(accept, reject).finally(() => signal.removeEventListener('abort', abort));
    if (signal.aborted) abort();
  });
}

async function boundedText(stream: ReadableStream<Uint8Array>, limit: number): Promise<string> {
  const reader = stream.getReader(); const chunks: Uint8Array[] = []; let bytes = 0;
  try {
    while (true) {
      const part = await reader.read(); if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > limit) throw new Error('本地图片鉴别进程输出超限');
      chunks.push(part.value);
    }
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
  return Buffer.concat(chunks).toString('utf8');
}

/** Validate at the host boundary as well as in the native worker. */
export function validateImageAuthenticityEvidence(value: unknown, image: ImageBytes, model: ImageAuthenticityModelSpec = MODEL): ImageAuthenticityEvidence {
  const v = value as ImageAuthenticityEvidence;
  const text = (x: unknown, max: number) => typeof x === 'string' && x.length <= max;
  const finite = (x: unknown) => typeof x === 'number' && Number.isFinite(x);
  const pixel = (x: unknown) => Number.isSafeInteger(x) && (x as number) > 0 && (x as number) <= 32768;
  if (!v || v.status !== 'completed' || v.experimental !== true || !v.input || !v.provenance || !v.detector
    || v.input.sha256 !== createHash('sha256').update(image.data).digest('hex') || v.input.bytes !== image.data.byteLength
    || !pixel(v.input.width) || !pixel(v.input.height) || v.input.width * v.input.height > MAX_IMAGE_PIXELS
    || typeof v.input.firstFrameOnly !== 'boolean'
    || !['missing', 'present', 'unavailable', 'failed'].includes(v.provenance.status)
    || !['trusted', 'untrusted', 'not_verified'].includes(v.provenance.signerTrust)
    || (v.provenance.status !== 'present' && v.provenance.signerTrust !== 'not_verified')
    || (v.provenance.validationState !== undefined && !text(v.provenance.validationState, 40))
    || (v.provenance.activeManifest !== undefined && !text(v.provenance.activeManifest, 160))
    || (v.provenance.error !== undefined && !text(v.provenance.error, 300))
    || !Array.isArray(v.provenance.validationCodes) || v.provenance.validationCodes.length > 32
    || v.provenance.validationCodes.some(x => !text(x, 160))
    || !Array.isArray(v.provenance.claims) || v.provenance.claims.length > 32
    || v.provenance.claims.some(c => !c || !text(c.manifest, 160) || !text(c.action, 80) || !text(c.digitalSourceType, 240))
    || typeof v.provenance.claimsTruncated !== 'boolean'
    || (v.provenance.signerTrust === 'trusted' && v.provenance.validationState !== 'Trusted')
    || v.detector.model !== model.id || v.detector.revision !== model.revision || v.detector.weightsSha256 !== model.sha256
    || v.detector.threshold !== model.threshold || !text(v.detector.preprocessing, 240)
    || !Array.isArray(v.limitations) || v.limitations.length > 16 || v.limitations.some(x => !text(x, 400))) {
    throw new Error('本地图片鉴别返回格式或来源不匹配');
  }
  const d = v.detector;
  if (d.signal === 'not_assessed') {
    if (d.rawLogit !== null || d.score !== null || d.region !== null || !text(d.reason, 300)) throw new Error('未运行像素检测不能附带分数或检测范围');
    return v;
  }
  if (Math.min(v.input.width, v.input.height) < 256 || typeof d.rawLogit !== 'number' || typeof d.score !== 'number' || !finite(d.rawLogit) || !finite(d.score) || d.score < 0 || d.score > 1
    || d.signal !== (d.score >= model.threshold ? 'ai_leaning' : 'below_threshold')
    || Math.abs(d.score - 1 / (1 + Math.exp(-Math.max(-80, Math.min(80, d.rawLogit + model.intercept))))) > 0.00001) {
    throw new Error('图片检测分数或校准信号无效');
  }
  const r = d.region;
  if (!r || !Number.isSafeInteger(r.left) || !Number.isSafeInteger(r.top) || r.left < 0 || r.top < 0
    || !pixel(r.width) || !pixel(r.height) || r.left + r.width > v.input.width || r.top + r.height > v.input.height) {
    throw new Error('图片鉴别的实际检测范围无效');
  }
  return v;
}

export class ChatImageAuthenticity {
  constructor(private readonly dataDir: string) {}

  async inspect(load: () => Promise<ImageBytes>, parent?: AbortSignal, domain: ImageAuthenticityDomain = 'general'): Promise<ImageAuthenticityResult> {
    parent?.throwIfAborted();
    if (!['general', 'anime'].includes(domain)) throw new Error('图片鉴别领域只支持 general / anime');
    const model: ImageAuthenticityModelSpec = domain === 'anime' ? ANIME : MODEL;
    const mode = process.env.CHAT_IMAGE_AUTHENTICITY?.trim() || 'local';
    if (mode === 'off') return { status: 'disabled', reason: '本地图片鉴别已关闭，本次未运行检测' };
    if (mode !== 'local') throw new Error('CHAT_IMAGE_AUTHENTICITY 只支持 local / off');
    const paths = imageAuthenticityPaths(this.dataDir);
    if (![paths.python, paths.model, paths.trust, paths.manifest].every(p => existsSync(p))) {
      return { status: 'unavailable', reason: '本地图片鉴别未安装；运行 bun run chat:image-authenticity:install。本次未运行检测' };
    }
    const manifest = JSON.parse(readFileSync(paths.manifest, 'utf8'));
    if (manifest?.model?.sha256 !== MODEL.sha256 || manifest?.model?.revision !== MODEL.revision || manifest?.trust?.sha256 !== TRUST.sha256) {
      return { status: 'unavailable', reason: '图片鉴别安装清单与当前版本不匹配，请重新运行安装命令' };
    }
    if (domain === 'anime' && (!existsSync(paths.animeModel) || manifest?.animeModel?.sha256 !== ANIME.sha256 || manifest?.animeModel?.revision !== ANIME.revision)) {
      return { status: 'unavailable', reason: '二次元专用检测器未安装或版本不符；请重新运行安装命令，本次不使用通用模型替代' };
    }
    if (pending >= 5) return { status: 'unavailable', reason: '本地图片鉴别繁忙，队列已满，本次未检测' };
    const signal = AbortSignal.any([...(parent ? [parent] : []), AbortSignal.timeout(60_000)]);
    pending++; let started = false;
    const job = queue.then(async () => {
      signal.throwIfAborted(); started = true;
      const image = await load(); signal.throwIfAborted();
      if (!image.data.byteLength || image.data.byteLength > MAX_IMAGE_SOURCE_BYTES) throw new Error('图片鉴别输入超过30MiB或为空');
      return this.run(image, signal, model, domain);
    });
    queue = job.then(() => undefined, () => undefined).finally(() => { pending--; });
    try { return await abortable(job, signal); }
    catch (error) {
      if (started) await job.catch(() => undefined); // Reap before callers release input/resources.
      parent?.throwIfAborted();
      return { status: 'failed', reason: signal.aborted ? '本地图片鉴别超时，本次没有可用结论'
        : `本地图片鉴别失败：${error instanceof Error ? error.message.slice(0, 300) : '进程异常'}` };
    }
  }

  private async run(image: ImageBytes, signal: AbortSignal, model: ImageAuthenticityModelSpec, domain: ImageAuthenticityDomain): Promise<ImageAuthenticityEvidence> {
    const paths = imageAuthenticityPaths(this.dataDir);
    const env: Record<string, string> = { PYTHONIOENCODING: 'utf-8', OMP_NUM_THREADS: '2',
      HF_HUB_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1', HF_HUB_DISABLE_IMPLICIT_TOKEN: '1' };
    for (const key of ['PATH', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR']) if (process.env[key]) env[key] = process.env[key]!;
    const proc = Bun.spawn([paths.python, '-I', '-X', 'utf8', '-u', resolve(import.meta.dir, '../../scripts/chat/image-authenticity/inspect.py')],
      { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', windowsHide: true, env });
    const kill = () => { proc.kill(); };
    signal.addEventListener('abort', kill, { once: true });
    try {
      signal.throwIfAborted();
      proc.stdin.write(JSON.stringify({ root: paths.root, mimeType: image.mimeType, model, trust: TRUST }) + '\n');
      proc.stdin.write(image.data); proc.stdin.end();
      const [stdout, _stderr, code] = await Promise.all([
        boundedText(proc.stdout, 64 * 1024), boundedText(proc.stderr, 16 * 1024), proc.exited,
      ]);
      signal.throwIfAborted();
      if (code !== 0) throw new Error('原文件解析或本地推理失败，不能依据本次检测判断');
      return { ...validateImageAuthenticityEvidence(JSON.parse(stdout), image, model), requestedDomain: domain };
    } finally { signal.removeEventListener('abort', kill); kill(); await proc.exited; }
  }
}
