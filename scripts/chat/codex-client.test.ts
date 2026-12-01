import { afterEach, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync } from 'fs';
import { randomUUID } from 'crypto';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { CODEX_BROKER_PROTOCOL_VERSION, CodexBrokerRejectedError, CodexClient, loadCodexConfig, validateCodexBridgeJob, type CodexConfig, type CodexBridge, type CodexBridgeJob } from '../../src/chat/CodexClient';
import { validateCodexVisualInput, MAX_CODEX_VISUAL_BYTES } from '../../src/chat/CodexVisualInput';
import { ChatStore } from '../../src/chat/ChatStore';
import { buildChatTools, type ToolRuntime } from '../../src/chat/ChatTools';
import { prepareImageForModel } from '../../src/chat/ChatImage';
import type { AcpContentBlock, AcpProcess } from '../../src/chat/acp/AcpClient';
import { LocalCodexBridge } from '../../src/chat/harness/LocalCodexBridge';
import { LocalWorkerClient } from '../../src/chat/harness/LocalWorkerClient';
import { loadHarnessConfig } from '../../src/chat/harness/HarnessConfig';
import { loadBrokerConfig, startLocalWorkerBroker, readBrokerToken } from '../../src/chat/harness/LocalWorkerBroker';
import { readCodexJsonLines, codexToolMetadata, CODEX_OUTPUT_FRAME_CHARS, CODEX_INPUT_FRAME_CHARS } from './sandbox/codex-protocol';
import { transportImage } from './fixtures/transport-image';

const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });

function fixture(legacy = false, bridge?: CodexBridge) {
  const directory = mkdtempSync(join(tmpdir(), 'coc-bot-codex-'));
  const db = new Database(':memory:');
  cleanup.push(() => {
    db.close();
    if (!resolve(directory).startsWith(resolve(tmpdir(), 'coc-bot-codex-'))) throw new Error('unexpected test directory');
    rmSync(directory, { recursive: true, force: true });
  });
  if (legacy) {
    db.exec('CREATE TABLE chat_codex_calls (id INTEGER PRIMARY KEY, group_id INTEGER NOT NULL, kind TEXT NOT NULL, ok INTEGER NOT NULL, ms INTEGER NOT NULL, created_at TEXT NOT NULL)');
    db.run('INSERT INTO chat_codex_calls VALUES (1, 1, ?, 1, 10, ?)', ['think', new Date().toISOString()]);
  }
  const config: CodexConfig = { bin: 'codex-stub', model: 'gpt-test', proxy: null,
    workDir: join(directory, 'work'), outputDir: join(directory, 'output') };
  return { db, config, client: new CodexClient(db, config, bridge) };
}

function stubCli(failure = false, onCommand?: (command: string[]) => void) {
  const commands: string[][] = [];
  const stub = spyOn(Bun, 'spawn').mockImplementation(((command: string[]) => {
    commands.push(command);
    onCommand?.(command);
    const events = [
      { type: 'thread.started', thread_id: 'synthetic-thread' },
      ...(failure ? [{ type: 'turn.failed', error: { message: 'synthetic failure' } }]
        : [{ type: 'item.completed', item: { type: 'agent_message', text: '分析结果' } }]),
    ];
    return { stdout: new Blob([events.map((e) => JSON.stringify(e)).join('\n')]).stream(),
      stderr: new Blob(['']).stream(), exited: Promise.resolve(0), signalCode: null, kill: () => {} };
  }) as typeof Bun.spawn);
  cleanup.push(() => stub.mockRestore());
  return commands;
}

test('旧 Codex 调用记录迁移保留，重复初始化不重置计数或猜测历史模型', () => {
  const { db, config, client } = fixture(true);
  expect(client.usedToday()).toBe(1);
  new CodexClient(db, config);
  expect(client.usedToday()).toBe(1);
  expect(db.query('SELECT model, effort FROM chat_codex_calls').get()).toEqual({ model: null, effort: null });
});

test('真实调用路径记录配置模型与 effort，超过旧30次上限仍可调用', async () => {
  const { db, client } = fixture();
  const commands = stubCli();
  expect(await client.think(1, '局部算法', 'medium')).toBe('分析结果');
  await client.think(2, '复杂设计', 'high');
  expect(await client.think(1, '第三次', 'medium')).toBe('分析结果');
  expect(commands).toHaveLength(3);
  expect(db.query('SELECT group_id, model, effort, ok FROM chat_codex_calls ORDER BY id').all()).toEqual([
    { group_id: 1, model: 'gpt-test', effort: 'medium', ok: 1 },
    { group_id: 2, model: 'gpt-test', effort: 'high', ok: 1 },
    { group_id: 1, model: 'gpt-test', effort: 'medium', ok: 1 },
  ]);
  expect(commands[0]).toContain('shell_tool');
  expect(commands[0]).toContain('unified_exec');
  expect(JSON.parse(commands[0].at(-1)!.split('\n').at(-1)!)).toEqual({ question: '局部算法' });
  for (let i = 3; i < 31; i++) await client.think(1, `后续调用${i}`, 'medium');
  expect(commands).toHaveLength(31);
  expect(client.usedToday()).toBe(31);
});

test('失败外援仍记录调用与档位；非法档位不启动 CLI', async () => {
  const { db, client } = fixture();
  const commands = stubCli(true);
  await expect(client.think(1, '问题', 'xhigh')).rejects.toThrow('synthetic failure');
  await expect(client.think(1, '问题', 'max' as 'high')).rejects.toThrow('不支持');
  expect(client.usedToday()).toBe(1);
  expect(commands).toHaveLength(1);
  expect(db.query('SELECT effort, ok FROM chat_codex_calls').get()).toEqual({ effort: 'xhigh', ok: 0 });
});

test('用户 Broker 外援超过旧30次上限，保留实际模型档位且不启动本机 CLI', async () => {
  const jobs: CodexBridgeJob[] = [];
  const f = fixture(false, { available: async () => true, run: async (job) => { jobs.push(job); return { threadId: randomUUID(), messages: ['独立分析'] }; } });
  const commands = stubCli();
  expect(await f.client.think(1, '第一题', 'medium')).toBe('独立分析');
  await f.client.think(2, '第二题', 'high');
  expect(await f.client.think(3, '第三题', 'high')).toBe('独立分析');
  expect(commands).toHaveLength(0); expect(jobs.map(({ model, effort }) => ({ model, effort }))).toEqual([
    { model: 'gpt-test', effort: 'medium' }, { model: 'gpt-test', effort: 'high' }, { model: 'gpt-test', effort: 'high' }]);
  for (let i = 3; i < 31; i++) await f.client.think(3, `后续调用${i}`, 'medium');
  expect(jobs).toHaveLength(31);
  expect(f.client.usedToday()).toBe(31); expect(jobs[0]).not.toHaveProperty('command');
});

test('Broker 故障/空回答仍记失败，不能自动回退宿主身份', async () => {
  let empty = false;
  const f = fixture(false, { available: async () => true, run: async () => {
    if (!empty) throw new Error('broker disconnected'); return { threadId: randomUUID(), messages: [] };
  } }); const commands = stubCli();
  await expect(f.client.think(1, '问题', 'xhigh')).rejects.toThrow('broker disconnected'); empty = true;
  await expect(f.client.think(1, '问题', 'medium')).rejects.toThrow('没有给出回答');
  expect(commands).toHaveLength(0); expect(f.db.query('SELECT ok FROM chat_codex_calls').all()).toEqual([{ ok: 0 }, { ok: 0 }]);
});

test('只有明确的启动前拒绝免计额度，保留失败审计；已经启动或不明故障仍计费', async () => {
  let rejected = true;
  const f = fixture(false, { available: async () => true, run: async () => {
    if (rejected) throw new CodexBrokerRejectedError('协议过旧');
    throw new Error('transport failed after dispatch');
  } });
  await expect(f.client.think(1, '请求', 'medium')).rejects.toThrow('协议过旧');
  expect(f.client.usedToday()).toBe(0);
  rejected = false;
  await expect(f.client.think(1, '重试', 'medium')).rejects.toThrow('after dispatch');
  expect(f.client.usedToday()).toBe(1);
  expect(f.db.query('SELECT ok,quota_charged FROM chat_codex_calls ORDER BY id').all()).toEqual([
    { ok: 0, quota_charged: 0 }, { ok: 0, quota_charged: 1 },
  ]);
});

function mockBroker() {
  const directory = mkdtempSync(join(tmpdir(), 'coc-bot-codex-bridge-'));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const tokenFile = join(directory, 'token'); writeFileSync(tokenFile, 'a'.repeat(64));
  const state = { protocol: CODEX_BROKER_PROTOCOL_VERSION as number | undefined, posts: 0,
    response: () => Response.json({ threadId: randomUUID(), messages: ['PASS'] }) };
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(req) {
    if (new URL(req.url).pathname === '/codex/status') return Response.json({ available: true, model: 'gpt-test',
      protocolVersion: state.protocol, maxPromptChars: 250000 });
    state.posts++; return state.response();
  } });
  cleanup.push(() => { server.stop(true); });
  const bridge = new LocalCodexBridge({ ...loadHarnessConfig(directory), tokenFile, brokerUrl: `http://127.0.0.1:${server.port}` }, 'gpt-test');
  const job: CodexBridgeJob = { groupId: 1, kind: 'think', prompt: '只读复核', effort: 'medium', model: 'gpt-test', timeoutMs: 10000 };
  return { state, bridge, job };
}

test('旧Broker在发送正文前给出重启提示，新协议后可恢复', async () => {
  const { state, bridge, job } = mockBroker();
  state.protocol = undefined;
  await expect(bridge.run(job)).rejects.toBeInstanceOf(CodexBrokerRejectedError);
  expect(state.posts).toBe(0);
  state.protocol = CODEX_BROKER_PROTOCOL_VERSION;
  expect((await bridge.run(job)).messages).toEqual(['PASS']);
  expect(state.posts).toBe(1);
});

test('Broker的null/非JSON错误保留HTTP诊断，不出现body.error二次异常，也不误免额度', async () => {
  const { state, bridge, job } = mockBroker();
  for (const [body, message] of [['null', '响应无效（HTTP 502）'], ['upstream failed', '非 JSON 响应（HTTP 502）']]) {
    state.response = () => new Response(body, { status: 502 });
    try { await bridge.run(job); throw new Error('expected failure'); }
    catch (error) { expect(error).not.toBeInstanceOf(CodexBrokerRejectedError); expect(String(error)).toContain(message); }
  }
  state.response = () => Response.json({ error: '模型尚未启动', code: 'CODEX_BROKER_REJECTED', started: false }, { status: 400 });
  await expect(bridge.run(job)).rejects.toBeInstanceOf(CodexBrokerRejectedError);
  state.response = () => Response.json({ error: '模型调用失败', code: 'CODEX_BROKER_REJECTED', started: true }, { status: 400 });
  try { await bridge.run(job); throw new Error('expected failure'); }
  catch (error) { expect(error).not.toBeInstanceOf(CodexBrokerRejectedError); expect(String(error)).toContain('模型调用失败'); }
});

test('Broker 图片交付真实字节到自有目录，拒绝结果路径穿越', async () => {
  const bytes = Buffer.from('synthetic-image'); let traversal = false;
  const f = fixture(false, { available: async () => true, run: async () => ({ threadId: traversal ? '../../outside' : randomUUID(), messages: [], image: bytes }) });
  const path = await f.client.image(1, '合成图片'); expect(path.startsWith(f.config.outputDir)).toBe(true); expect(readFileSync(path)).toEqual(bytes);
  traversal = true; await expect(f.client.image(1, '第二张')).rejects.toThrow('标识无效');
});

test('原生只读咨询不继承 bot 环境凭据', async () => {
  const f = fixture(); const original = process.env.ADMIN_SECRET; process.env.ADMIN_SECRET = 'synthetic-private-secret';
  let inherited: Record<string, unknown> | undefined;
  const stub = spyOn(Bun, 'spawn').mockImplementation(((command: string[], options: { env: Record<string, unknown> }) => {
    inherited = options.env;
    return { stdout: new Blob([JSON.stringify({ type: 'thread.started', thread_id: 'test' }) + '\n' + JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '分析' } })]).stream(), stderr: new Blob(['']).stream(), exited: Promise.resolve(0), kill() {} };
  }) as typeof Bun.spawn);
  cleanup.push(() => { stub.mockRestore(); if (original === undefined) delete process.env.ADMIN_SECRET; else process.env.ADMIN_SECRET = original; });
  await f.client.think(1, '问题', 'medium'); expect(inherited).not.toHaveProperty('ADMIN_SECRET'); expect(inherited).not.toHaveProperty('WINDSURF_API_KEY');
});

const consultationPng = transportImage(16);
const consultationImages = (): AcpContentBlock[] => [
  { type: 'text', text: '原图 img-12345678；整图预览，未附局部未知。' },
  { type: 'image', data: consultationPng.toString('base64'), mimeType: 'image/png' },
];

test('宿主最终复核原样传合同和实际图片，不套咨询question包装，30次后仍执行复核', async () => {
  const jobs: CodexBridgeJob[] = [];
  const f = fixture(false, { available: async () => true, run: async (job) => {
    jobs.push(job); return { threadId: randomUUID(), messages: ['PASS'] };
  } });
  const contract = 'HOST_REVIEW_CONTRACT\n' + JSON.stringify({ original: '原话', draft: '候选消息' });
  expect(await f.client.reviewDecision(1, contract, consultationImages())).toBe('PASS');
  expect(jobs[0].prompt).toBe(contract);
  expect(jobs[0].visualInput).toEqual(consultationImages());
  expect(jobs[0].effort).toBe('medium');
  for (let i = 1; i < 30; i++) await f.client.think(1, '普通咨询', 'medium');
  expect(await f.client.reviewDecision(1, contract, consultationImages())).toBe('PASS');
  expect(jobs).toHaveLength(31);
  expect(jobs[30].prompt).toBe(contract);
  expect(jobs[30].visualInput).toEqual(consultationImages());
  expect(f.client.usedToday()).toBe(31);
  expect(f.db.query('SELECT DISTINCT kind, model, effort, ok FROM chat_codex_calls').all()).toEqual([
    { kind: 'think', model: 'gpt-test', effort: 'medium', ok: 1 },
  ]);
});

test('CLI咨询把真实视图写为实际--image附件，成功与失败后清理，标签保留且不把base64塞入问题', async () => {
  const f = fixture();
  const paths: string[] = [];
  let commands = stubCli(false, (command) => {
    const path = command[command.indexOf('--image') + 1]; paths.push(path);
    expect(readFileSync(path).equals(consultationPng)).toBe(true);
    expect(command.at(-1)).toContain('原图 img-12345678');
    expect(command.at(-1)).not.toContain(consultationPng.toString('base64'));
  });
  expect(await f.client.think(1, '请独立看图，不要照搬我的解释。', 'medium', consultationImages())).toBe('分析结果');
  expect(commands[0]).toContain('image_generation');
  expect(paths.every((path) => !existsSync(path))).toBe(true);
  cleanup.pop()!();
  commands = stubCli(true, (command) => {
    const path = command[command.indexOf('--image') + 1]; paths.push(path);
    expect(readFileSync(path).equals(consultationPng)).toBe(true);
  });
  await expect(f.client.think(1, '第二次', 'high', consultationImages())).rejects.toThrow('synthetic failure');
  expect(commands).toHaveLength(1);
  expect(paths.every((path) => !existsSync(path))).toBe(true);
});

test('咨询bridge传实际图片与独立标签并快照输入，不把调用者后来改写的描述当成原图', async () => {
  const jobs: CodexBridgeJob[] = [];
  const f = fixture(false, { available: async () => true, run: async (job) => {
    jobs.push(job); return { threadId: randomUUID(), messages: ['蓝色圆形；出处未知，不建议硬接梗。'] };
  } });
  const images = consultationImages();
  const answer = f.client.think(1, '这张图在当前语境表达什么？', 'medium', images);
  (images[1] as { data: string }).data = 'later-mutated-data';
  expect(await answer).toContain('出处未知');
  expect(jobs[0].visualInput).toEqual(consultationImages());
  expect(jobs[0].prompt).not.toContain(consultationPng.toString('base64'));
});

test('咨询图片边界拒绝URL/路径伪附件、坏编码、MIME错配及累计超限，失败不消耗外援额度', async () => {
  const f = fixture(); const commands = stubCli();
  const valid = consultationImages()[1];
  for (const value of [null, 'file:///secret.png', [{ type: 'resource', uri: 'file:///secret.png' }],
    [{ type: 'image', data: consultationPng.toString('base64'), mimeType: 'image/jpeg' }],
    [{ ...valid, data: consultationPng.toString('base64') + '?' }],
    [{ ...valid, path: 'C:/private.png' }], Array.from({ length: 21 }, () => valid)]) {
    expect(() => validateCodexVisualInput(value)).toThrow();
  }
  const large = { type: 'image' as const, data: transportImage(16, 768 * 1024).toString('base64'), mimeType: 'image/png' };
  const tooManyBytes = Array.from({ length: Math.ceil(MAX_CODEX_VISUAL_BYTES / (768 * 1024)) + 1 }, () => large);
  await expect(f.client.think(1, '不应启动', 'medium', tooManyBytes)).rejects.toThrow('累计超过');
  expect(commands).toHaveLength(0); expect(f.client.usedToday()).toBe(0);
  const job = { groupId: 1, kind: 'think', prompt: '问题', model: 'gpt-test', effort: 'medium', timeoutMs: 1000 };
  expect(() => validateCodexBridgeJob({ ...job, visualInput: [{ type: 'text', text: '只有描述' }] })).toThrow('没有实际图片');
  expect(() => validateCodexBridgeJob({ ...job, command: 'whoami' })).toThrow('请求无效');
  expect(() => validateCodexBridgeJob({ ...job, kind: 'image', visualInput: consultationImages() })).toThrow('理解咨询');
});

test('ask_codex先校验所有图片群归属，再提供真实预览/坐标而非仅主模型描述', async () => {
  const jobs: CodexBridgeJob[] = [];
  const f = fixture(false, { available: async () => true, run: async (job) => {
    jobs.push(job); return { threadId: randomUUID(), messages: ['已看图，未识别出处。'] };
  } });
  const store = new ChatStore(f.db);
  for (const [ref, groupId] of [['img-12345678', 1], ['gen-87654321', 1], ['img-abcdef12', 2]] as const) {
    store.addMedia({ ref, groupId, messageId: null, url: '', file: '', isSticker: false, summary: '' });
  }
  store.addSticker({ id: 'stk-abcdef12', filePath: 'unused', description: '', tags: '', sourceGroupId: 2, sourceUserId: null });
  store.addSticker({ id: 'stk-12345678', filePath: 'unused', description: '', tags: '', sourceGroupId: 1, sourceUserId: null });
  const loaded: string[] = [];
  const runtime = { groupId: 1, store, codex: f.client, config: { timezone: 'Asia/Shanghai' }, media: {
    loadForModel: async (ref: string, options: Parameters<typeof prepareImageForModel>[1], signal?: AbortSignal) => {
      loaded.push(ref); return prepareImageForModel({ data: consultationPng, mimeType: 'image/png', ext: 'png' }, options, signal);
    },
  } } as unknown as ToolRuntime;
  const tool = buildChatTools(runtime).find((item) => item.name === 'ask_codex')!;
  for (const image_refs of [['img-12345678', 'img-abcdef12'], ['stk-abcdef12'], ['img-00000000'], ['https://example.com/a.png'],
    ['img-12345678', 'img-12345678']]) await expect(tool.handler({ question: '问题', image_refs }, { runtime })).rejects.toThrow();
  expect(loaded).toHaveLength(0); expect(jobs).toHaveLength(0);
  const result = await tool.handler({ question: '独立理解这次图意，不清楚就保留未知。', image_refs: ['img-12345678', 'gen-87654321', 'stk-12345678'] }, { runtime });
  expect(loaded).toEqual(['img-12345678', 'gen-87654321', 'stk-12345678']);
  expect(jobs[0].visualInput?.filter((block) => block.type === 'image')).toHaveLength(3);
  const labels = jobs[0].visualInput?.filter((block) => block.type === 'text').map((block) => block.text).join('\n');
  expect(labels).toContain('sourceSha256'); expect(labels).toContain('region');
  expect(JSON.stringify(result)).not.toContain(consultationPng.toString('base64'));
});

test('外援排队时取消不等待前一任务，也不在稍后偷偷启动失效咨询', async () => {
  const jobs: CodexBridgeJob[] = [];
  let resolveFirst!: (result: { threadId: string; messages: string[] }) => void;
  let firstStarted!: () => void;
  const started = new Promise<void>((resolve) => { firstStarted = resolve; });
  const f = fixture(false, { available: async () => true, run: async (job) => {
    jobs.push(job); firstStarted(); return new Promise((resolve) => { resolveFirst = resolve; });
  } });
  const first = f.client.think(1, '第一项', 'medium'); await started;
  const cancellation = new AbortController();
  const queued = f.client.think(1, '失效的后续', 'medium', consultationImages(), cancellation.signal);
  cancellation.abort(new Error('轮次已经取消'));
  await expect(queued).rejects.toThrow('轮次已经取消');
  resolveFirst({ threadId: randomUUID(), messages: ['完成第一项'] }); await first; await Bun.sleep(0);
  expect(jobs).toHaveLength(1); expect(f.client.usedToday()).toBe(1);
});

/** A wire-level ACP peer; inspects what the worker receives without running a model or QQ. */
function consultationPeer(receive: (blocks: AcpContentBlock[]) => void): AcpProcess {
  let output!: ReadableStreamDefaultController<Uint8Array>;
  const stdout = new ReadableStream<Uint8Array>({ start(controller) { output = controller; } });
  let killed = false;
  let finish!: (value: number) => void;
  const exited = new Promise<number>((resolve) => { finish = resolve; });
  const emit = (value: unknown) => output.enqueue(Buffer.from(JSON.stringify(value) + '\n'));
  return {
    stdout, stderr: new ReadableStream<Uint8Array>({ start(controller) { controller.close(); } }), exited,
    get exitCode() { return killed ? 0 : null; }, get killed() { return killed; },
    stdin: { write(data: string) {
      for (const line of data.trim().split('\n')) {
        const request = JSON.parse(line);
        if (request.id === undefined) continue;
        queueMicrotask(() => {
          if (killed) return;
          if (request.method === 'session/prompt') {
            receive(request.params.prompt);
            emit({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'expert-test', update: {
              sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '实际图为蓝色圆形，出处未知。' },
            } } });
            emit({ jsonrpc: '2.0', id: request.id, result: { stopReason: 'end_turn' } });
          } else emit({ jsonrpc: '2.0', id: request.id, result: request.method === 'session/new'
            ? { sessionId: 'expert-test', configOptions: [] } : {} });
        });
      }
    }, flush() {} },
    kill() { if (!killed) { killed = true; output.close(); finish(0); } },
  };
}

test('真实loopback Bridge/Broker传大图且超过30次仍可调用，坏图片与控制面超限仍拒绝', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'coc-bot-codex-broker-'));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const received: AcpContentBlock[][] = [];
  const peers: AcpProcess[] = [];
  const spawn = spyOn(LocalWorkerClient.prototype, 'spawn').mockImplementation(async () => {
    const peer = consultationPeer((blocks) => received.push(blocks)); peers.push(peer); return peer;
  });
  const dispose = spyOn(LocalWorkerClient.prototype, 'cleanup').mockImplementation(async () => {});
  const purge = spyOn(LocalWorkerClient.prototype, 'purge').mockImplementation(async () => {});
  cleanup.push(() => { spawn.mockRestore(); dispose.mockRestore(); purge.mockRestore(); for (const peer of peers) peer.kill(); });
  const config = { ...loadBrokerConfig(directory), dataDir: directory, port: 0 };
  const broker = startLocalWorkerBroker(config); cleanup.push(() => broker.stop());
  const url = `http://127.0.0.1:${broker.server.port}`;
  const bridge = new LocalCodexBridge({ ...loadHarnessConfig(directory), tokenFile: config.tokenFile, brokerUrl: url }, loadCodexConfig(directory).model);
  const visualInput: AcpContentBlock[] = [{ type: 'text', text: '受控原图附件' },
    { type: 'image', data: transportImage(256).toString('base64'), mimeType: 'image/png' }];
  const job: CodexBridgeJob = { groupId: 1, kind: 'think', prompt: '独立复核原始对话。'.repeat(9000), effort: 'medium',
    model: loadCodexConfig(directory).model, timeoutMs: 10000, visualInput };
  expect(JSON.stringify(job).length).toBeGreaterThan(256 * 1024);
  expect(job.prompt.length).toBeGreaterThan(70000);
  expect((await bridge.run(job)).messages.join('')).toContain('蓝色圆形');
  expect(received[0]).toEqual([{ type: 'text', text: job.prompt }, ...visualInput]);
  expect(spawn).toHaveBeenCalledTimes(1);
  const headers = { authorization: `Bearer ${readBrokerToken(config.tokenFile)}`, 'content-type': 'application/json' };
  const invalid = await fetch(url + '/codex/run', { method: 'POST', headers,
    body: JSON.stringify({ ...job, visualInput: [{ type: 'image', mimeType: 'image/png', data: 'invalid' }] }) });
  expect(invalid.status).toBe(400); expect(spawn).toHaveBeenCalledTimes(1);
  expect(await invalid.json()).toMatchObject({ code: 'CODEX_BROKER_REJECTED', started: false });
  const control = await fetch(url + '/files/rules', { method: 'POST', headers, body: JSON.stringify({ rules: 'x'.repeat(270 * 1024) }) });
  expect(control.status).toBe(400); expect(await control.text()).toContain('请求体超限');
  for (let i = 1; i < 31; i++) {
    expect((await bridge.run({ ...job, prompt: '后续独立复核', visualInput: [] })).messages.join('')).toContain('蓝色圆形');
  }
  expect(spawn).toHaveBeenCalledTimes(31);
  expect(received).toHaveLength(31);
});

test('超过旧2MiB限制的Codex图片事件完整解析，进度不携带base64且保留文件和失败资料', async () => {
  const result = Buffer.alloc(2 * 1024 ** 2, 0x7f).toString('base64');
  const item = { type: 'imageGeneration', id: 'image-1', status: 'completed', revisedPrompt: '柴犬',
    result, savedPath: '/home/agent/.codex/generated_images/thread/image.png' };
  const wire = Buffer.from(JSON.stringify({ method: 'item/completed', params: { threadId: 'thread', item } }) + '\n');
  async function* chunks() { for (let i = 0; i < wire.length; i += 65536) yield wire.subarray(i, i + 65536); }
  const events: Record<string, any>[] = [];
  await readCodexJsonLines(chunks(), (message) => events.push(message));
  expect(events).toHaveLength(1); expect(events[0].params.item.result).toBe(result);
  const metadata = codexToolMetadata(events[0].params.item);
  expect(metadata).toMatchObject({ type: 'imageGeneration', status: 'completed', savedPath: item.savedPath, resultChars: result.length });
  expect(metadata).not.toHaveProperty('result'); expect(JSON.stringify(metadata).length).toBeLessThan(1024);
  const failure = { message: 'generation unavailable' };
  expect(codexToolMetadata({ ...item, status: 'failed', result: '', failure }).failure).toEqual(failure);
});

test('Codex输入解析接受10MiB图片的base64，不再卡在旧8Mi字符限制', async () => {
  const data = transportImage(16, 10 * 1024 ** 2).toString('base64');
  const wire = Buffer.from(JSON.stringify({ method: 'session/prompt', params: { prompt: [{ type: 'image', data, mimeType: 'image/png' }] } }) + '\n');
  expect(wire.byteLength).toBeGreaterThan(8 * 1024 ** 2);
  async function* chunks() { for (let i = 0; i < wire.length; i += 65536) yield wire.subarray(i, i + 65536); }
  const events: Record<string, any>[] = [];
  await readCodexJsonLines(chunks(), (message) => events.push(message), CODEX_INPUT_FRAME_CHARS);
  expect(events).toHaveLength(1);
  expect(events[0].params.prompt[0].data).toBe(data);
});

test('Codex按单条消息限制大小，合并短消息和跨块UTF8不误报超限', async () => {
  const command = { type: 'commandExecution', id: 'command-1', command: 'verify' };
  expect(codexToolMetadata(command)).toBe(command);
  const text = JSON.stringify({ text: '柴犬🐕' });
  const wire = Buffer.from(text + '\n' + text + '\n' + text);
  async function* chunks() {
    yield wire.subarray(0, 11); yield wire.subarray(11, 13); yield wire.subarray(13);
  }
  const events: unknown[] = [];
  await readCodexJsonLines(chunks(), (message) => events.push(message), text.length);
  expect(events).toEqual([{ text: '柴犬🐕' }, { text: '柴犬🐕' }, { text: '柴犬🐕' }]);
});

test('Codex超大未结束帧仍被拒绝，带换行的超限帧不绕过限制', async () => {
  async function* oversized() { yield Buffer.alloc(CODEX_OUTPUT_FRAME_CHARS + 1, 0x20); }
  await expect(readCodexJsonLines(oversized(), () => { throw new Error('must not parse'); })).rejects.toThrow('Codex frame exceeded');
  async function* terminated() { yield Buffer.from(JSON.stringify({ text: 'too large' }) + '\n'); }
  await expect(readCodexJsonLines(terminated(), () => { throw new Error('must not parse'); }, 8)).rejects.toThrow('Codex frame exceeded');
});
