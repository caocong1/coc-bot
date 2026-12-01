import { afterEach, expect, spyOn, test } from 'bun:test';
import { createHash } from 'crypto';
import sharp from 'sharp';
import { reverseImageSearch } from '../../src/chat/ChatImageSearch';
import { prepareImageForModel, type PreparedImage } from '../../src/chat/ChatImage';
import { buildChatTools, type ToolRuntime } from '../../src/chat/ChatTools';
import type { PublicPage } from '../../src/chat/harness/TaskTypes';
import { transportImage } from './fixtures/transport-image';

const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });
const image: PreparedImage = { data: transportImage(32), mimeType: 'image/png', ext: 'png' };
function uploaded(id: unknown = '12345/abc_123') {
  return Response.json({ blocks: [{ name: { block: 'b-page_type_search-by-image__link' }, params: { cbirId: id } }] });
}
function fetchMock(fn: (url: string, init: RequestInit) => Promise<Response> | Response) {
  const mock = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(
    (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => Promise.resolve(fn(String(url), init ?? {})),
    { preconnect: globalThis.fetch.preconnect }));
  cleanup.push(() => mock.mockRestore()); return mock;
}
const page = (url: string): PublicPage => ({ url, title: 'Image results', status: 200, tree: 'Only a candidate page', images: [
  { url: 'https://avatars.mds.yandex.net/get-images-cbir/12345/abc_123/orig', alt: 'uploaded image', kind: 'preview' },
  { url: 'https://example.com/candidate.png', sourceUrl: 'https://example.com/article', alt: 'unverified candidate', kind: 'original' },
] });

test('反搜上传实际图像字节，凭上传结果构造固定来源页，剔除原上传图的自匹配', async () => {
  let uploadedBytes: Uint8Array | undefined; let calls = 0;
  fetchMock(async (url, init) => {
    expect(new URL(url).origin + new URL(url).pathname).toBe('https://yandex.ru/images/search');
    expect(init.method).toBe('POST'); expect(init.redirect).toBe('error');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    const form = init.body as FormData; const file = form.get('upfile') as Blob;
    expect(file).toBeInstanceOf(Blob);
    uploadedBytes = new Uint8Array(await file.arrayBuffer()); calls++;
    return uploaded();
  });
  const result = await reverseImageSearch('img-12345678', image, async (url) => {
    expect(calls).toBe(1); expect(new URL(url).searchParams.get('cbir_id')).toBe('12345/abc_123');
    return page(url);
  });
  expect(uploadedBytes).toEqual(image.data);
  expect(result.input.uploadSha256).toBe(createHash('sha256').update(image.data).digest('hex'));
  expect(result.status).toBe('candidate_page');
  expect(result.page?.images).toHaveLength(1);
  expect(result.page?.images?.[0].url).toBe('https://example.com/candidate.png');
});

test('第三方搜图强制重新编码，去除EXIF并保留原图摘要与局部范围', async () => {
  const original = await sharp(transportImage(40)).withMetadata({ exif: { IFD0: { Artist: 'private-camera-owner' } } }).png().toBuffer();
  expect((await sharp(original).metadata()).exif?.length).toBeGreaterThan(0);
  const prepared = await prepareImageForModel({ data: original, mimeType: 'image/png', ext: 'png' }, { mode: 'overview', stripMetadata: true });
  expect((await sharp(prepared.data).metadata()).exif).toBeUndefined();
  expect(prepared.preparation?.sourceSha256).toBe(createHash('sha256').update(original).digest('hex'));
  expect(prepared.views?.[0].region).toEqual({ left: 0, top: 0, width: 40, height: 40 });
});

test('提供者失败、无有效图像凭据或验证码页均保留unavailable，不成为来源证据', async () => {
  let response = () => new Response('error', { status: 503 });
  fetchMock(() => response());
  let pageReads = 0;
  const read = async (url: string) => { pageReads++; return page(url); };
  expect((await reverseImageSearch('img-12345678', image, read)).status).toBe('unavailable');
  for (const invalid of ['https://127.0.0.1/private', '../../secrets', '', null]) {
    response = () => uploaded(invalid);
    expect((await reverseImageSearch('img-12345678', image, read)).status).toBe('unavailable');
  }
  expect(pageReads).toBe(0);
  response = () => uploaded();
  const rejected = await reverseImageSearch('img-12345678', image, async () => page('https://yandex.ru/showcaptcha'));
  expect(rejected.status).toBe('unavailable'); expect(rejected.page).toBeUndefined();
  expect(rejected.searchUrl).toContain('cbir_id=');
});

test('上传响应流超限及时取消，不能无限缓冲服务正文', async () => {
  let cancelled = false; let reads = 0;
  fetchMock(() => new Response(new ReadableStream<Uint8Array>({
    pull(controller) { reads++; controller.enqueue(new Uint8Array(64 * 1024)); }, cancel() { cancelled = true; },
  }, { highWaterMark: 0 })));
  const result = await reverseImageSearch('img-12345678', image, async url => page(url));
  expect(result.status).toBe('unavailable'); expect(result.reason).toContain('超限');
  expect(reads).toBe(5); expect(cancelled).toBe(true);
});

test('轮次取消不上传、不继续读结果，也不把取消说成可用证据', async () => {
  const controller = new AbortController(); let pageReads = 0;
  const mock = fetchMock(() => { controller.abort(new Error('turn ended')); return uploaded(); });
  await expect(reverseImageSearch('img-12345678', image, async url => { pageReads++; return page(url); }, { signal: controller.signal })).rejects.toThrow('turn ended');
  expect(pageReads).toBe(0); mock.mockClear();
  await expect(reverseImageSearch('img-12345678', image, async url => page(url), { signal: controller.signal })).rejects.toThrow('turn ended');
  expect(mock).not.toHaveBeenCalled();
});

test('搜图工具在本群来源校验之后才读取，坏区域与不可用浏览器也不外传', async () => {
  let loads = 0;
  const runtime = { groupId: 1, config: { timezone: 'Asia/Shanghai', agentProxy: null },
    store: { getMedia: (ref: string) => ref === 'img-12345678' ? { groupId: 1 } : { groupId: 2 }, getSticker: () => ({ sourceGroupId: 2 }) },
    media: { loadForModel: async () => { loads++; return image; } }, memory: {}, persona: {}, codex: null,
    availableThinkingLevels: () => [] } as unknown as ToolRuntime;
  const tool = buildChatTools(runtime).find(t => t.name === 'reverse_image_search')!;
  const call = (args: Record<string, unknown>) => tool.handler(args, { runtime });
  for (const ref of ['img-87654321', 'stk-87654321', 'file:///secret', 'https://example.com/image']) await expect(call({ image_ref: ref })).rejects.toThrow('本群');
  await expect(call({ image_ref: 'img-12345678', region: { left: 0, top: 0, width: 0, height: 10 } })).rejects.toThrow('region');
  const result = await call({ image_ref: 'img-12345678' });
  expect(JSON.parse((result.content[0] as { text: string }).text).status).toBe('unavailable');
  expect(loads).toBe(0);
});
