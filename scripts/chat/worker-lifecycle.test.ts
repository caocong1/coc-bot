import { afterEach, expect, spyOn, test } from 'bun:test';
import type { Subprocess } from 'bun';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { randomUUID } from 'crypto';
import { WorkerProcess } from '../../src/chat/harness/WorkerProcess';
import { loadBrokerConfig, startLocalWorkerBroker } from '../../src/chat/harness/LocalWorkerBroker';

const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });
async function until(check: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 4000;
  while (!await check()) { if (Date.now() > deadline) throw new Error('lifecycle condition timed out'); await Bun.sleep(10); }
}
function child(flush: () => number | Promise<number> = () => 0) {
  let out!: ReadableStreamDefaultController<Uint8Array>, err!: ReadableStreamDefaultController<Uint8Array>;
  let stdoutCancelled = false, stderrCancelled = false, code: number | null = null, endCount = 0, killCount = 0;
  let finish!: (code: number) => void;
  const writes: string[] = [];
  const stdout = new ReadableStream<Uint8Array>({ start(c) { out = c; }, cancel() { stdoutCancelled = true; } });
  const stderr = new ReadableStream<Uint8Array>({ start(c) { err = c; }, cancel() { stderrCancelled = true; } });
  const exited = new Promise<number>((resolve) => { finish = resolve; });
  const exit = (value = 0) => {
    if (code !== null) return;
    code = value;
    try { out.close(); } catch { /* cancelled */ }
    try { err.close(); } catch { /* cancelled */ }
    finish(value);
  };
  const proc = { stdout, stderr, exited, get exitCode() { return code; },
    stdin: { write(text: string) { writes.push(text); return Buffer.byteLength(text); }, flush, end() { endCount++; return 0; } },
    kill() { killCount++; exit(143); },
  } as unknown as Subprocess<'pipe', 'pipe', 'pipe'>;
  cleanup.push(exit);
  return { proc, writes, exit, out: () => out, err: () => err,
    get stdoutCancelled() { return stdoutCancelled; }, get stderrCancelled() { return stderrCancelled; },
    get endCount() { return endCount; }, get killCount() { return killCount; } };
}
function brokerFixture() {
  const directory = mkdtempSync(join(tmpdir(), 'coc-worker-lifecycle-'));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const children: ReturnType<typeof child>[] = [];
  const spawn = spyOn(Bun, 'spawn').mockImplementation((() => {
    const next = child(); children.push(next); return next.proc;
  }) as typeof Bun.spawn);
  cleanup.push(() => spawn.mockRestore());
  const config = { ...loadBrokerConfig(directory), port: 0, apiKey: 'test-only' };
  const broker = startLocalWorkerBroker(config); cleanup.push(() => broker.stop());
  const url = `http://127.0.0.1:${broker.server.port}`;
  const headers = { authorization: `Bearer ${readFileSync(config.tokenFile, 'utf8')}`, 'content-type': 'application/json' };
  const spec = () => ({ groupId: 1, taskId: randomUUID(), runId: randomUUID(), timeoutMs: 1000 });
  const health = async () => await (await fetch(url + '/health', { headers })).json() as { activeHelpers: number; liveWorkers: number; oneShotRequests: number };
  return { broker, url, headers, spec, children, health };
}

test('输入依次等待flush，多字节预算包含正在写入的数据，取消释放排队内容', async () => {
  let unblock!: (value: number) => void;
  const gate = new Promise<number>((resolve) => { unblock = resolve; });
  const f = child(() => gate);
  const helper = new WorkerProcess(f.proc, 60_000, 12, 10); cleanup.push(() => helper.finish());
  const first = helper.write('中文'); const second = helper.write('abc');
  const rejectedFirst = first.catch((e: Error) => e.message), rejectedSecond = second.catch((e: Error) => e.message);
  expect(f.writes).toEqual(['中文']);
  expect(() => helper.write('more')).toThrow('待写入内容超限');
  helper.stop(); unblock(0);
  expect(await rejectedFirst).toContain('停止'); expect(await rejectedSecond).toContain('停止');
  expect(f.writes).toEqual(['中文']);
  await until(() => f.killCount === 1);
  helper.stop(); expect(f.endCount).toBe(1);
});

test('截止或停止会取消两条输出流，回收锁并终止不响应EOF的子进程', async () => {
  const f = child(); const helper = new WorkerProcess(f.proc, 25, undefined, 10);
  const consume = async (stream: ReadableStream<Uint8Array>) => { for await (const _ of helper.read(stream)) { /* drain */ } };
  const reading = Promise.allSettled([consume(f.proc.stdout), consume(f.proc.stderr), helper.waitForExit()]);
  await until(() => f.killCount === 1);
  expect((await reading).every((r) => r.status === 'rejected')).toBe(true);
  expect(f.stdoutCancelled && f.stderrCancelled).toBe(true);
  expect(f.proc.stdout.locked || f.proc.stderr.locked).toBe(false);
});

test('真实子进程完整收到分块中文输入，正常退出时保留stdout和stderr尾部', async () => {
  const proc = Bun.spawn([process.execPath, '--no-env-file', '-e',
    'const s=await Bun.stdin.text(); process.stdout.write(s); process.stderr.write("结尾😀");'],
    { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
  const helper = new WorkerProcess(proc, 30_000); cleanup.push(() => helper.finish());
  const collect = async (stream: ReadableStream<Uint8Array>) => { const chunks = []; for await (const chunk of helper.read(stream)) chunks.push(chunk); return Buffer.concat(chunks).toString('utf8'); };
  const output = collect(proc.stdout), error = collect(proc.stderr);
  const text = '中文😀长内容\n'.repeat(10_000);
  for (let i = 0; i < text.length; i += 1024) await helper.write(text.slice(i, i + 1024));
  helper.endInput();
  expect(await output).toBe(text); expect(await error).toBe('结尾😀'); expect(await helper.waitForExit()).toBe(0);
  helper.finish(); expect(proc.stdout.locked || proc.stderr.locked).toBe(false);
}, 30_000);

test('HTTP请求断开会取消一次性helper，释放并发槽与两个输出流', async () => {
  const f = brokerFixture(), abort = new AbortController();
  const request = fetch(f.url + '/files/list', { method: 'POST', headers: f.headers, body: JSON.stringify({ spec: f.spec() }), signal: abort.signal }).catch(() => null);
  await until(() => f.children.length === 1 && f.children[0].proc.stdout.locked);
  abort.abort(); await request;
  await until(async () => (await f.health()).activeHelpers === 0);
  expect(f.children[0].stdoutCancelled && f.children[0].stderrCancelled).toBe(true);
  expect((await f.health()).oneShotRequests).toBe(0);
});

test('停止Broker也回收不属于WebSocket的短任务，健康接口需要鉴权', async () => {
  const f = brokerFixture();
  expect((await fetch(f.url + '/health')).status).toBe(401);
  const pending = fetch(f.url + '/files/list', { method: 'POST', headers: f.headers, body: JSON.stringify({ spec: f.spec() }) }).catch(() => null);
  await until(() => f.children.length === 1 && f.children[0].proc.stdout.locked);
  f.broker.stop(); await pending;
  await until(() => f.children[0].stdoutCancelled && f.children[0].stderrCancelled);
});

test('短任务并发有界，过载不再启动子进程，正常结果仍完整返回', async () => {
  const f = brokerFixture();
  const requests = Array.from({ length: 16 }, () => fetch(f.url + '/files/list', {
    method: 'POST', headers: f.headers, body: JSON.stringify({ spec: f.spec() }),
  }));
  await until(() => f.children.length === 16);
  const extra = await fetch(f.url + '/files/list', { method: 'POST', headers: f.headers, body: JSON.stringify({ spec: f.spec() }) });
  expect(extra.status).toBe(503); await extra.text(); expect(f.children.length).toBe(16);
  for (const c of f.children) { c.out().enqueue(Buffer.from('[{"name":"中文😀"}]')); c.exit(); }
  for (const response of await Promise.all(requests)) { expect(response.status).toBe(200); expect(await response.json()).toEqual([{ name: '中文😀' }]); }
  await until(async () => (await f.health()).activeHelpers === 0);
  expect((await f.health()).oneShotRequests).toBe(0);
});

test('JSONL跨UTF8字节边界不损坏中文，结束后清理worker并发槽', async () => {
  const f = brokerFixture();
  const frames: any[] = [];
  const ws = new WebSocket(f.url.replace('http', 'ws') + '/process', { headers: f.headers }); cleanup.push(() => ws.close());
  ws.onmessage = (event) => frames.push(JSON.parse(String(event.data)));
  await until(() => ws.readyState === WebSocket.OPEN);
  ws.send(JSON.stringify({ type: 'start', spec: f.spec(), rules: 'test rules' }));
  await until(() => frames.some((frame) => frame.type === 'ready'));
  const wire = Buffer.from(JSON.stringify({ channel: 'audit', event: { text: '中文😀跨块内容' } }) + '\n');
  for (const byte of wire) f.children[0].out().enqueue(Uint8Array.of(byte));
  f.children[0].exit();
  await until(() => frames.some((frame) => frame.type === 'exit'));
  expect(frames.find((frame) => frame.type === 'audit').event.text).toBe('中文😀跨块内容');
  expect(await f.health()).toMatchObject({ activeHelpers: 0, liveWorkers: 0 });
});

test('损坏的输出帧立即取消stderr读取，错误不会伪装成成功退出', async () => {
  const f = brokerFixture(), frames: any[] = [];
  const ws = new WebSocket(f.url.replace('http', 'ws') + '/process', { headers: f.headers }); cleanup.push(() => ws.close());
  ws.onmessage = (event) => frames.push(JSON.parse(String(event.data)));
  await until(() => ws.readyState === WebSocket.OPEN);
  ws.send(JSON.stringify({ type: 'start', spec: f.spec(), rules: 'test rules' }));
  await until(() => frames.some((frame) => frame.type === 'ready'));
  f.children[0].out().enqueue(Buffer.from('broken json\n'));
  await until(() => frames.some((frame) => frame.type === 'error'));
  expect(frames.some((frame) => frame.type === 'exit' && frame.code === 0)).toBe(false);
  await until(() => f.children[0].stderrCancelled && !f.children[0].proc.stderr.locked);
  expect(await f.health()).toMatchObject({ activeHelpers: 0, liveWorkers: 0 });
});

test('连续100个真实helper结束后不积累Windows句柄或大块私有内存', async () => {
  if (process.platform !== 'win32') return;
  const snapshot = async (collectGarbage = true) => {
    if (collectGarbage) Bun.gc(true);
    await Bun.sleep(50);
    const sample = Bun.spawn([`${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`, '-NoProfile', '-Command',
      `Get-Process -Id ${process.pid} | Select-Object HandleCount,PrivateMemorySize64 | ConvertTo-Json`],
      { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    const [result, error] = await Promise.all([new Response(sample.stdout).json(), new Response(sample.stderr).text()]);
    if (await sample.exited !== 0) throw new Error(error);
    return result as { HandleCount: number; PrivateMemorySize64: number };
  };
  const before = await snapshot();
  for (let i = 0; i < 100; i++) {
    const proc = Bun.spawn([process.execPath, '--no-env-file', '-e', 'await Bun.stdin.text(); process.stdout.write("完整结果😀");'],
      { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
    const helper = new WorkerProcess(proc, 30_000);
    try {
      const collect = async (stream: ReadableStream<Uint8Array>) => { const chunks = []; for await (const chunk of helper.read(stream)) chunks.push(chunk); return Buffer.concat(chunks).toString('utf8'); };
      const output = collect(proc.stdout), error = collect(proc.stderr);
      await helper.write('request\n'); helper.endInput();
      expect(await output).toBe('完整结果😀'); expect(await error).toBe(''); expect(await helper.waitForExit()).toBe(0);
    } finally { helper.finish(); }
    expect(proc.stdout.locked || proc.stderr.locked).toBe(false);
  }
  const beforeGc = await snapshot(false), after = await snapshot();
  console.log('Worker lifecycle soak:', JSON.stringify({ before, beforeGc, after }));
  expect(beforeGc.HandleCount - before.HandleCount).toBeLessThan(50);
  expect(after.HandleCount - before.HandleCount).toBeLessThan(50);
  expect(after.PrivateMemorySize64 - before.PrivateMemorySize64).toBeLessThan(64 * 1024 ** 2);
}, 60_000);
