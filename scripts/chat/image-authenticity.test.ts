import { afterEach, expect, spyOn, test } from 'bun:test';
import { createHash } from 'crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { ChatImageAuthenticity, validateImageAuthenticityEvidence, type ImageAuthenticityEvidence } from '../../src/chat/ChatImageAuthenticity';
import { IMAGE_AUTHENTICITY_MODEL as MODEL, IMAGE_AUTHENTICITY_ANIME_MODEL as ANIME, IMAGE_AUTHENTICITY_TRUST as TRUST, imageAuthenticityPaths } from '../../src/chat/ImageAuthenticityModel';
import { ChatMedia } from '../../src/chat/ChatMedia';
import { buildChatTools, type ToolRuntime } from '../../src/chat/ChatTools';
import type { ChatStore } from '../../src/chat/ChatStore';
import { transportImage } from './fixtures/transport-image';

const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });
const image = { data: transportImage(256), mimeType: 'image/png', ext: 'png' };
function evidence(): ImageAuthenticityEvidence {
  const score = 1 / (1 + Math.exp(-MODEL.intercept));
  return { status: 'completed', experimental: true,
    input: { sha256: createHash('sha256').update(image.data).digest('hex'), bytes: image.data.byteLength, width: 256, height: 256, firstFrameOnly: false },
    provenance: { status: 'missing', signerTrust: 'not_verified', validationCodes: [], claims: [], claimsTruncated: false },
    detector: { model: MODEL.id, revision: MODEL.revision, weightsSha256: MODEL.sha256, rawLogit: 0, score, threshold: MODEL.threshold,
      signal: 'below_threshold', preprocessing: 'test fixture', region: { left: 0, top: 0, width: 256, height: 256 } },
    limitations: ['score is not a probability of authorship'] };
}
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'coc-authenticity-')); const paths = imageAuthenticityPaths(root);
  const mode = process.env.CHAT_IMAGE_AUTHENTICITY; process.env.CHAT_IMAGE_AUTHENTICITY = 'local';
  cleanup.push(() => { if (mode === undefined) delete process.env.CHAT_IMAGE_AUTHENTICITY; else process.env.CHAT_IMAGE_AUTHENTICITY = mode; rmSync(root, { recursive: true, force: true }); });
  mkdirSync(dirname(paths.python), { recursive: true });
  for (const path of [paths.python, paths.model, paths.trust]) writeFileSync(path, 'stub');
  writeFileSync(paths.manifest, JSON.stringify({ model: MODEL, trust: TRUST }));
  return { root, paths, service: new ChatImageAuthenticity(root) };
}
function child(value: unknown = evidence()) {
  const input: Array<string | Uint8Array> = []; let killed = false;
  return { stdin: { write(bytes: string | Uint8Array) { input.push(bytes); }, end() {} },
    stdout: new Response(JSON.stringify(value)).body!, stderr: new Response('').body!, exited: Promise.resolve(0),
    kill() { killed = true; }, input, killed: () => killed };
}

test('保留实际字节摘要、实验分数和未验证凭据，拒绝分数/模型/范围/信任伪装', () => {
  expect(validateImageAuthenticityEvidence(evidence(), image).provenance.status).toBe('missing');
  const bads = [
    (v: ImageAuthenticityEvidence) => { v.input.sha256 = 'a'.repeat(64); },
    (v: ImageAuthenticityEvidence) => { v.detector.rawLogit = NaN; },
    (v: ImageAuthenticityEvidence) => { v.detector.score = 0.99; v.detector.signal = 'ai_leaning'; },
    (v: ImageAuthenticityEvidence) => { v.detector.weightsSha256 = 'unverified'; },
    (v: ImageAuthenticityEvidence) => { v.detector.region!.width = 300; },
    (v: ImageAuthenticityEvidence) => { v.provenance.signerTrust = 'trusted'; v.provenance.validationState = 'Valid'; },
    (v: ImageAuthenticityEvidence) => { v.input.width = 32768; v.input.height = 32768; },
  ];
  for (const modify of bads) { const value = evidence(); modify(value); expect(() => validateImageAuthenticityEvidence(value, image)).toThrow(); }
  const skipped = evidence(); skipped.detector = { ...skipped.detector, signal: 'not_assessed', rawLogit: null, score: null, region: null, reason: 'low resolution' };
  expect(validateImageAuthenticityEvidence(skipped, image).detector.score).toBeNull();
  skipped.detector.score = 0.99; expect(() => validateImageAuthenticityEvidence(skipped, image)).toThrow('不能附带分数');
});

test('本地子进程收到未经转码的原文件，参数不含URL/云凭据/代理，退出后回收', async () => {
  const f = fixture(); const proc = child(); let options: { env: Record<string, string>; windowsHide: boolean } | undefined;
  const spawn = spyOn(Bun, 'spawn').mockImplementation(((_command: unknown, config: unknown) => { options = config as typeof options; return proc; }) as unknown as typeof Bun.spawn);
  cleanup.push(() => spawn.mockRestore());
  expect((await f.service.inspect(async () => image)).status).toBe('completed');
  expect(proc.input[1]).toEqual(image.data);
  const header = JSON.parse(proc.input[0] as string); expect(header.model.sha256).toBe(MODEL.sha256); expect(header.mimeType).toBe('image/png');
  expect(options!.windowsHide).toBe(true); expect(options!.env.HF_HUB_OFFLINE).toBe('1');
  for (const key of ['DASHSCOPE_API_KEY', 'OPENAI_API_KEY', 'ADMIN_SECRET', 'HTTP_PROXY', 'HTTPS_PROXY', 'PYTHONPATH']) expect(options!.env[key]).toBeUndefined();
  expect(proc.killed()).toBe(true);
});

test('关闭、缺少安装或版本不符均不读取图片、不启动推理', async () => {
  const f = fixture(); let reads = 0; const load = async () => { reads++; return image; };
  const spawn = spyOn(Bun, 'spawn'); cleanup.push(() => spawn.mockRestore());
  process.env.CHAT_IMAGE_AUTHENTICITY = 'off'; expect((await f.service.inspect(load)).status).toBe('disabled');
  process.env.CHAT_IMAGE_AUTHENTICITY = 'local'; writeFileSync(f.paths.manifest, JSON.stringify({ model: { ...MODEL, revision: 'old' }, trust: TRUST }));
  expect((await f.service.inspect(load)).status).toBe('unavailable');
  rmSync(f.paths.model); expect((await f.service.inspect(load)).status).toBe('unavailable');
  expect(reads).toBe(0); expect(spawn).not.toHaveBeenCalled();
});

test('二次元领域绑定专用权重和校准，缺失时不回退通用模型', async () => {
  const f = fixture(); let reads = 0;
  const load = async () => { reads++; return image; };
  expect((await f.service.inspect(load, undefined, 'anime')).status).toBe('unavailable');
  expect(reads).toBe(0);
  writeFileSync(f.paths.animeModel, 'stub');
  writeFileSync(f.paths.manifest, JSON.stringify({ model: MODEL, trust: TRUST, animeModel: ANIME }));
  const value = evidence(); value.detector = { ...value.detector, model: ANIME.id, revision: ANIME.revision,
    weightsSha256: ANIME.sha256, rawLogit: 0, score: 0.5, threshold: ANIME.threshold };
  const proc = child(value);
  const spawn = spyOn(Bun, 'spawn').mockImplementation((() => proc) as unknown as typeof Bun.spawn); cleanup.push(() => spawn.mockRestore());
  const result = await f.service.inspect(load, undefined, 'anime');
  expect(result).toMatchObject({ status: 'completed', requestedDomain: 'anime', detector: { model: ANIME.id, score: 0.5 } });
  expect(JSON.parse(proc.input[0] as string).model.profile).toBe('anime');
  expect(() => validateImageAuthenticityEvidence(value, image)).toThrow();
  expect(validateImageAuthenticityEvidence(value, image, ANIME).detector.weightsSha256).toBe(ANIME.sha256);
});

test('跨群、未知引用、任意路径和额外参数在原文件读取前拒绝，收藏也必须有本群来源', async () => {
  const f = fixture(); let inspections = 0;
  const store = { getMedia: () => ({ groupId: 2 }), getSticker: () => ({ sourceGroupId: 2 }) } as unknown as ChatStore;
  const media = new ChatMedia(store, f.root);
  for (const ref of ['img-12345678', 'gen-12345678', 'stk-12345678', 'file:///secret.png', '../../secret']) {
    expect(() => media.inspectAuthenticity(1, ref)).toThrow();
  }
  const runtime = { groupId: 1, store, media: { inspectAuthenticity: async () => { inspections++; return evidence(); } },
    config: {}, codex: null } as unknown as ToolRuntime;
  const tool = buildChatTools(runtime).find(x => x.name === 'inspect_image_authenticity')!;
  await expect(tool.handler({ image_ref: 'img-12345678', url: 'https://example.com/private' }, { runtime })).rejects.toThrow('只接受image_ref');
  await expect(tool.handler({}, { runtime })).rejects.toThrow('缺少参数'); expect(inspections).toBe(0);
  await expect(tool.handler({ image_ref: 'img-12345678', domain: 'guess' }, { runtime })).rejects.toThrow('domain只支持');
  expect(inspections).toBe(0);
  const content = (await tool.handler({ image_ref: 'img-12345678' }, { runtime })).content[0];
  expect(content.type).toBe('text');
  if (content.type !== 'text') throw new Error('Missing text evidence');
  expect(JSON.parse(content.text)).toMatchObject({ imageRef: 'img-12345678', experimental: true });
});

test('排队取消不读下一张图，运行中取消先等子进程退出', async () => {
  const f = fixture(); let finish!: (code: number) => void; let exited = false; let reads = 0;
  const proc = { ...child(), exited: new Promise<number>(accept => { finish = accept; }),
    kill() { setTimeout(() => { exited = true; finish(-15); }, 10); } };
  const spawn = spyOn(Bun, 'spawn').mockImplementation((() => proc) as unknown as typeof Bun.spawn); cleanup.push(() => spawn.mockRestore());
  const activeController = new AbortController(); const active = f.service.inspect(async () => image, activeController.signal);
  await Bun.sleep(5);
  const waitingController = new AbortController(); const waiting = f.service.inspect(async () => { reads++; return image; }, waitingController.signal);
  waitingController.abort(); await expect(waiting).rejects.toThrow(); expect(reads).toBe(0); expect(exited).toBe(false);
  activeController.abort(); await expect(active).rejects.toThrow(); expect(exited).toBe(true);
  await Bun.sleep(5); expect(spawn).toHaveBeenCalledTimes(1); expect(reads).toBe(0);
});

test('原生失败与过量输出不能成为AI鉴别结论，并终止子进程', async () => {
  const f = fixture();
  for (const proc of [{ ...child({ error: 'native failed' }), exited: Promise.resolve(1) }, child({ padding: 'x'.repeat(70 * 1024) }), child({ status: 'completed' })]) {
    const spawn = spyOn(Bun, 'spawn').mockImplementation((() => proc) as unknown as typeof Bun.spawn);
    try { expect((await f.service.inspect(async () => image)).status).toBe('failed'); expect(proc.killed()).toBe(true); }
    finally { spawn.mockRestore(); }
  }
});
