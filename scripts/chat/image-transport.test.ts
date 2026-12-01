import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { randomUUID } from 'crypto';
import { LocalWorkerClient } from '../../src/chat/harness/LocalWorkerClient';
import { loadHarnessConfig } from '../../src/chat/harness/HarnessConfig';
import { MAX_CONTROL_MESSAGE_BYTES } from '../../src/chat/harness/WorkerLimits';
import { MAX_IMAGE_BYTES } from '../../src/chat/ChatMedia';
import { transportImage } from './fixtures/transport-image';

const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0)) close(); });

test('真实WebSocket往返2.3MB图片工具结果、超过8MiB的分片输入及跨轮图片输出', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'coc-image-wire-'));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const config = loadHarnessConfig(directory); writeFileSync(config.tokenFile, 'a'.repeat(64));
  const image = Buffer.alloc(2_321_292, 7).toString('base64');
  let input = '', receivedImage = '';
  const server = Bun.serve({ port: 0,
    fetch(req, server) { return server.upgrade(req) ? undefined : new Response('upgrade required', { status: 400 }); },
    websocket: { maxPayloadLength: MAX_CONTROL_MESSAGE_BYTES,
      message(ws, raw) {
        const message = JSON.parse(String(raw));
        if (message.type === 'start') ws.send(JSON.stringify({ type: 'ready' }));
        if (message.type === 'stdin') {
          input += message.data;
          if (input.endsWith('\n')) ws.send(JSON.stringify({ type: 'control', id: 'synthetic-image', request: { method: 'tools/call', params: { name: 'view_image' } } }));
        }
        if (message.type === 'control_result') {
          receivedImage = message.result.content[0].data;
          // ACP emits image content in tool updates, across multiple chat turns.
          const chunk = JSON.stringify({ content: { type: 'image', data: receivedImage } }) + '\n';
          ws.send(JSON.stringify({ type: 'stdout', data: Buffer.from(chunk + chunk).toString('base64') }));
          ws.send(JSON.stringify({ type: 'exit', code: 0 }));
        }
      },
    },
  });
  cleanup.push(() => server.stop(true));
  const provider = new LocalWorkerClient({ ...config, brokerUrl: `http://127.0.0.1:${server.port}` });
  const process = await provider.spawn({ groupId: 1, taskId: randomUUID(), runId: randomUUID(), timeoutMs: 2000, role: 'chat' }, 'synthetic',
    { request: async () => ({ content: [{ type: 'image', data: image, mimeType: 'image/png' }] }) });
  const prompt = JSON.stringify({ text: 'x'.repeat(9 * 1024 ** 2) + '狗🐕' }) + '\n';
  process.stdin.write(prompt);
  let outputBytes = 0;
  for await (const chunk of process.stdout) outputBytes += chunk.byteLength;
  expect(await process.exited).toBe(0);
  expect(input).toBe(prompt);
  expect(receivedImage).toBe(image);
  expect(outputBytes).toBeGreaterThan(4 * 1024 ** 2);
}, 10_000);

test('10MiB图片经base64扩张后能完整通过16MiB控制通道和ACP分片输入', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'coc-large-image-wire-'));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const config = loadHarnessConfig(directory); writeFileSync(config.tokenFile, 'a'.repeat(64));
  const image = transportImage(16, MAX_IMAGE_BYTES).toString('base64');
  let input = '', receivedImage = '', controlBytes = 0;
  const server = Bun.serve({ port: 0,
    fetch(req, server) { return server.upgrade(req) ? undefined : new Response('upgrade required', { status: 400 }); },
    websocket: { maxPayloadLength: MAX_CONTROL_MESSAGE_BYTES,
      message(ws, raw) {
        const message = JSON.parse(String(raw));
        if (message.type === 'start') ws.send(JSON.stringify({ type: 'ready' }));
        if (message.type === 'stdin') {
          input += message.data;
          if (input.endsWith('\n')) ws.send(JSON.stringify({ type: 'control', id: 'large-image', request: { method: 'tools/call', params: { name: 'view_image' } } }));
        }
        if (message.type === 'control_result') {
          controlBytes = Buffer.byteLength(String(raw));
          receivedImage = message.result?.content[0].data ?? '';
          ws.send(JSON.stringify({ type: 'exit', code: 0 }));
        }
      },
    },
  });
  cleanup.push(() => server.stop(true));
  const provider = new LocalWorkerClient({ ...config, brokerUrl: `http://127.0.0.1:${server.port}` });
  const process = await provider.spawn({ groupId: 1, taskId: randomUUID(), runId: randomUUID(), timeoutMs: 5000, role: 'chat' }, 'synthetic',
    { request: async () => ({ content: [{ type: 'image', data: image, mimeType: 'image/png' }] }) });
  const prompt = JSON.stringify({ method: 'session/prompt', params: { prompt: [{ type: 'image', data: image, mimeType: 'image/png' }] } }) + '\n';
  process.stdin.write(prompt);
  expect(await process.exited).toBe(0);
  expect(input).toBe(prompt);
  expect(receivedImage).toBe(image);
  expect(controlBytes).toBeGreaterThan(MAX_IMAGE_BYTES);
  expect(controlBytes).toBeLessThan(MAX_CONTROL_MESSAGE_BYTES);
}, 10_000);

test('网页读取保留实际图片候选，并拒绝无界或畸形返回值', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'coc-web-images-'));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const config = loadHarnessConfig(directory); writeFileSync(config.tokenFile, 'a'.repeat(64));
  const image = { url: 'https://example.com/image.jpg', alt: '狗', sourceUrl: 'https://example.com/post', kind: 'original' as const };
  let images: unknown = [image];
  const server = Bun.serve({ port: 0, fetch: () => Response.json({ url: 'https://example.com/search', title: '图片', tree: '结果正文', images }) });
  cleanup.push(() => server.stop(true));
  const provider = new LocalWorkerClient({ ...config, brokerUrl: `http://127.0.0.1:${server.port}` });
  expect((await provider.fetchPublicPage('https://example.com/search')).images).toEqual([image]);
  images = Array.from({ length: 13 }, () => image);
  await expect(provider.fetchPublicPage('https://example.com/search')).rejects.toThrow('图片格式');
  images = [{ ...image, url: 'file:///etc/passwd' }];
  await expect(provider.fetchPublicPage('https://example.com/search')).rejects.toThrow('图片格式');
});
