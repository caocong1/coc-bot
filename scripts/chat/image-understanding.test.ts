import { afterEach, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync, truncateSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ChatMedia, MAX_IMAGE_BYTES } from '../../src/chat/ChatMedia';
import { MAX_IMAGE_SOURCE_BYTES, MAX_IMAGE_VIEW_BYTES } from '../../src/chat/ChatImage';
import { createHash } from 'crypto';
import type { ChatStore } from '../../src/chat/ChatStore';
import { transportImage } from './fixtures/transport-image';

const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });
const png = transportImage(16);

function fixture(reply: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const directory = mkdtempSync(join(tmpdir(), 'coc-web-image-'));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const fetchImage = Object.assign(async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => reply(String(url), init),
    { preconnect: globalThis.fetch.preconnect });
  const mocked = spyOn(globalThis, 'fetch').mockImplementation(fetchImage);
  cleanup.push(() => mocked.mockRestore());
  const store = {} as ChatStore;
  return { media: new ChatMedia(store, directory), mocked, directory, store };
}

test('公开候选图沿相对重定向读取真实字节和最终来源，不依赖响应MIME', async () => {
  const urls: string[] = [];
  const { media } = fixture((url, init) => {
    urls.push(url);
    expect(init?.redirect).toBe('manual');
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    return urls.length === 1 ? new Response(null, { status: 302, headers: { location: '/original.png' } })
      : new Response(png, { headers: { 'content-type': 'text/plain' } });
  });
  const image = await media.loadWebForModel('https://8.8.8.8/thumbnail');
  expect(urls).toEqual(['https://8.8.8.8/thumbnail', 'https://8.8.8.8/original.png']);
  expect(image.url).toBe(urls[1]);
  expect(image.data).toEqual(new Uint8Array(png));
  expect(image.mimeType).toBe('image/png');
});

test('任意URL入口拒绝内网、非HTTPS、凭据和非443端口，发请求前结束', async () => {
  const { media, mocked } = fixture(() => { throw new Error('不应联网'); });
  for (const url of ['https://127.0.0.1/a', 'https://[::1]/a', 'file:///C:/secret', 'http://8.8.8.8/a',
    'https://user:password@8.8.8.8/a', 'https://8.8.8.8:8443/a']) {
    await expect(media.loadWebForModel(url)).rejects.toThrow();
  }
  expect(mocked).not.toHaveBeenCalled();
});

test('每次重定向重新校验公开地址，不能跟到内网或HTTP', async () => {
  for (const location of ['https://127.0.0.1/private', 'http://8.8.8.8/image.png']) {
    const { media, mocked } = fixture(() => new Response(null, { status: 302, headers: { location } }));
    mocked.mockClear();
    await expect(media.loadWebForModel('https://8.8.8.8/image.png')).rejects.toThrow();
    expect(mocked).toHaveBeenCalledTimes(1);
  }
});

test('重定向循环有限退出', async () => {
  const { media, mocked } = fixture(() => new Response(null, { status: 302, headers: { location: '/loop' } }));
  await expect(media.loadWebForModel('https://8.8.8.8/loop')).rejects.toThrow('重定向次数');
  expect(mocked).toHaveBeenCalledTimes(4);
});

test('未声明大小的超限流及时停止并回收，不把全响应缓冲后才检查', async () => {
  let pulls = 0, cancelled = false;
  const { media } = fixture(() => new Response(new ReadableStream<Uint8Array>({
    pull(controller) { pulls++; controller.enqueue(new Uint8Array(1024 ** 2)); },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 })));
  await expect(media.loadWebForModel('https://8.8.8.8/oversized')).rejects.toThrow('图片太大');
  expect(pulls).toBe(31);
  expect(cancelled).toBe(true);
});

test('声明超限、HTML伪装图片与HTTP失败均拒绝', async () => {
  const replies = [
    () => new Response(png, { headers: { 'content-length': String(MAX_IMAGE_SOURCE_BYTES + 1) } }),
    () => new Response('<html>not an image</html>', { headers: { 'content-type': 'image/png' } }),
    () => new Response('not found', { status: 404 }),
  ];
  for (const reply of replies) {
    const { media } = fixture(reply);
    await expect(media.loadWebForModel('https://8.8.8.8/image.png')).rejects.toThrow();
  }
});

test('QQ和公开候选图接受30MiB原图并压缩，原图摘要与来源保持一致', async () => {
  const bytes = transportImage(2800, MAX_IMAGE_SOURCE_BYTES);
  expect(bytes.byteLength).toBe(30 * 1024 ** 2);
  const { media, store } = fixture(() => new Response(bytes, { headers: { 'content-length': String(bytes.length) } }));
  const ref = 'img-12345678';
  Object.assign(store, { getMedia: () => ({ ref, url: 'https://8.8.8.8/qq.png' }) });
  for (const image of [await media.loadForModel(ref), await media.loadWebForModel('https://8.8.8.8/public.png')]) {
    expect(image.data.byteLength).toBeLessThanOrEqual(MAX_IMAGE_VIEW_BYTES);
    expect(image.preparation!.sourceSha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(image.preparation!.sourceBytes).toBe(MAX_IMAGE_SOURCE_BYTES);
    expect(image.preparation!.sourceWidth).toBe(2800);
    expect(image.mimeType).toBe('image/png');
  }
}, 15_000);

test('流式QQ图片超过30MiB一字节即拒绝，声明超限提前取消', async () => {
  for (const declared of [false, true]) {
    let pulls = 0, cancelled = false;
    const { media, store } = fixture(() => new Response(new ReadableStream<Uint8Array>({
      pull(controller) { pulls++; controller.enqueue(new Uint8Array(pulls === 1 ? MAX_IMAGE_SOURCE_BYTES : 1)); },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 }), { headers: declared ? { 'content-length': String(MAX_IMAGE_SOURCE_BYTES + 1) } : {} }));
    Object.assign(store, { getMedia: () => ({ url: 'https://8.8.8.8/qq.png' }) });
    await expect(media.loadForModel('img-12345678')).rejects.toThrow('上限 30 MiB');
    expect(pulls).toBe(declared ? 0 : 2);
    expect(cancelled).toBe(true);
  }
});

test('本地大图生成有界预览且保留收藏原文件，超过30MiB拒绝', async () => {
  const { media, directory, store, mocked } = fixture(() => { throw new Error('本地看图不应联网'); });
  const path = join(directory, 'sticker.png');
  const bytes = transportImage(1600, MAX_IMAGE_BYTES);
  Object.assign(store, { getSticker: () => ({ filePath: path }) });
  writeFileSync(path, bytes);
  const image = await media.loadForModel('stk-12345678');
  expect(image.data.byteLength).toBeLessThanOrEqual(MAX_IMAGE_VIEW_BYTES);
  expect(readFileSync(path).equals(bytes)).toBe(true);
  truncateSync(path, MAX_IMAGE_SOURCE_BYTES + 1);
  await expect(media.loadForModel('stk-12345678')).rejects.toThrow('30 MiB');
  expect(mocked).not.toHaveBeenCalled();
});

test('轮次取消阻止请求并中止进行中的候选图读取', async () => {
  const controller = new AbortController();
  const { media, mocked } = fixture((_url, init) => new Promise((_resolve, reject) => {
    expect(init?.signal).toBeDefined();
    init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true });
    controller.abort(new Error('轮次已取消'));
  }));
  await expect(media.loadWebForModel('https://8.8.8.8/image.png', controller.signal)).rejects.toThrow('轮次已取消');
  expect(mocked).toHaveBeenCalledTimes(1);
  mocked.mockClear();
  await expect(media.loadWebForModel('https://8.8.8.8/image.png', controller.signal)).rejects.toThrow('轮次已取消');
  expect(mocked).not.toHaveBeenCalled();
});
