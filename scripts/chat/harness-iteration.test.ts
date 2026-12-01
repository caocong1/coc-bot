import { afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createHash, randomUUID } from 'crypto';
import { TaskStore } from '../../src/chat/harness/TaskStore';
import { ToolEffects, fingerprint } from '../../src/chat/harness/ToolEffects';
import { ApprovedMcp } from '../../src/chat/harness/ApprovedMcp';
import { parseCompletionVerdict, evidenceFingerprint } from '../../src/chat/harness/TaskCompletion';
import { harnessErrorResult, HarnessError } from '../../src/chat/harness/HarnessError';
import { taskControl } from '../../src/chat/harness/TaskControl';
import type { TaskSupervisor } from '../../src/chat/harness/TaskSupervisor';
import { taskEvidence } from '../../src/chat/harness/TaskEvidence';
import { IsolatedChatWorkers } from '../../src/chat/harness/IsolatedChatWorkers';
import type { AcpProcess } from '../../src/chat/acp/AcpClient';
import { LocalWorkerClient, type TaskWorkerProvider } from '../../src/chat/harness/LocalWorkerClient';
import { loadHarnessConfig } from '../../src/chat/harness/HarnessConfig';
import { TaskSupervisor as Supervisor } from '../../src/chat/harness/TaskSupervisor';
import { ChatStore } from '../../src/chat/ChatStore';
import { EgressGuard } from '../../src/chat/EgressGuard';
const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });
function fixture() {
  const db = new Database(':memory:'); cleanup.push(() => db.close()); const store = new TaskStore(db);
  const task = store.create({ groupId: 1, ownerId: 101, sourceMessageId: 'source', requestKey: randomUUID(), goal: 'synthetic', context: 'original constraint',
    effort: 'medium', budgetMs: 60000, expiresAt: Date.now() + 60000 }, 30);
  return { db, store, task, run: () => store.claim(2, () => true)! };
}
test('供应商同请求更新按最大值修正，恢复累加新运行，迟到回调不写账本', () => {
  const f = fixture(), a = f.run();
  expect(f.store.recordUsage(a, 'request-1', 'gpt', 'medium', 100, 20, 80)).toBe(120);
  expect(f.store.recordUsage(a, 'request-1', 'gpt', 'medium', 100, 20, 80)).toBe(120);
  expect(f.store.recordUsage(a, 'request-1', 'gpt', 'medium', 110, 25, 80)).toBe(135);
  expect(f.store.recordUsage(a, 'judge:1', 'gpt', 'medium', 15, 10, 0)).toBe(160);
  f.store.finish(a, 'waiting_input', { question: 'input?' });
  const waiting = f.store.get(1, a.id)!; f.store.resume(waiting, waiting.revision, 'old plus new', { kind: 'user', content: 'new' });
  const b = f.run(); expect(b.runId).not.toBe(a.runId);
  expect(f.store.recordUsage(b, 'request-1', 'gpt', 'medium', 50, 10, 0)).toBe(220);
  expect(f.store.recordUsage(a, 'stale', 'gpt', 'medium', 9999, 9999, 0)).toBe(220);
  expect(f.store.usageSummary(b).providerReports.reduce((n, r) => n + Number(r.inputTokens) + Number(r.outputTokens), 0)).toBe(220);
  expect(f.store.usageSummary(b).costStatus).toBe('unknown');
});
test('后端累计用量按运行分段，恢复后的较小计数也累加，并拒绝共享额度外继续', () => {
  const f = fixture(), a = f.run(); f.db.run('UPDATE chat_agent_tasks SET token_budget=200 WHERE id=?', [a.id]);
  expect(f.store.usage(a, 130)).toBe(130); expect(f.store.usage(a, 100)).toBe(130);
  f.store.finish(a, 'waiting_input', {}); const waiting = f.store.get(1, a.id)!;
  f.store.resume(waiting, waiting.revision, 'more'); const b = f.run();
  expect(f.store.usage(b, 80)).toBe(210); f.store.finish(b, 'failed', {});
  const exhausted = f.store.get(1, b.id)!; expect(() => f.store.resume(exhausted, exhausted.revision, 'retry')).toThrow('token');
});
test('旧版本恢复任务的tokens_used不足时，迁移以历史供应商账本补足且不降低原计量', () => {
  const f = fixture(), a = f.run(); f.store.recordUsage(a, 'old-request', 'codex', 'medium', 100, 20, 0);
  f.store.finish(a, 'interrupted', {}); f.db.run('UPDATE chat_agent_tasks SET tokens_used=50 WHERE id=?', [a.id]);
  expect(new TaskStore(f.db).get(1, a.id)?.tokensUsed).toBe(120);
  f.db.run('UPDATE chat_agent_tasks SET tokens_used=150 WHERE id=?', [a.id]); expect(new TaskStore(f.db).get(1, a.id)?.tokensUsed).toBe(150);
});
test('大记录以宿主ID恢复全文，跨群/跨任务/过期和路径猜测均拒绝', () => {
  const f = fixture(), a = f.run(), source = 'first\n' + '完整的证据'.repeat(5000) + '\nlast';
  f.store.event(a.id, a.runId, 'tool_call_update', source);
  const event = f.store.events(a).at(-1)!, handle = JSON.parse(event.payload);
  expect(handle.spilled).toBe(true); expect(handle.characters).toBe(source.length);
  let result = '', offset = 0;
  while (true) { const page = f.store.journal.read(1, a.id, handle.id, offset, 3000); result += page.text; if (page.next_offset === null) break; offset = page.next_offset; }
  expect(result).toBe(source); expect(handle.sha256).toBe(createHash('sha256').update(result).digest('hex'));
  for (const [group, task, id] of [[2, a.id, handle.id], [1, 'other', handle.id], [1, a.id, '../db']] as const) expect(() => f.store.journal.read(group, task, id)).toThrow();
  expect(() => f.store.journal.read(1, a.id, handle.id, -1)).toThrow();
  f.db.run('UPDATE chat_agent_tasks SET expires_at=0 WHERE id=?', [a.id]); expect(() => f.store.journal.read(1, a.id, handle.id)).toThrow();
  f.store.forgetArtifacts(a); expect(f.store.journal.content(a.id, handle.id)).toBeNull();
});
test('旧任务迁移保留可用原文，原话追加为独立记录而非改写初始要求', () => {
  const f = fixture(); f.db.run('DELETE FROM chat_agent_instructions');
  expect(f.store.journal.instructions(f.task)[0]).toMatchObject({ kind: 'legacy', content: 'original constraint' });
  const a = f.run(); f.store.finish(a, 'interrupted', {}); const old = f.store.get(1, a.id)!;
  f.store.resume(old, old.revision, 'material', { kind: 'user', sourceId: 'next', userId: 101, content: 'new constraint' });
  const rows = f.store.journal.instructions(old); expect(rows.map((r) => r.content)).toEqual(['original constraint', 'new constraint']);
  expect(rows[1].sourceId).toBe('next');
});
test('完成协议必须引用实际证据，工具ID和耗时改变不冒充新增进展', () => {
  const evidence = [{ id: 'artifact:result', kind: 'artifact' as const, data: { path: 'result', sha256: 'bytes' } }];
  expect(parseCompletionVerdict(JSON.stringify({ verdict: 'met', reason: 'matches', evidence_ids: ['artifact:result'] }), evidence).verdict).toBe('met');
  for (const r of [{ verdict: 'met', reason: 'done', evidence_ids: [] }, { verdict: 'met', reason: 'done', evidence_ids: ['fake'] },
    { verdict: 'maybe', reason: 'done', evidence_ids: [] }]) expect(() => parseCompletionVerdict(JSON.stringify(r), evidence)).toThrow();
  const a = [{ id: 'call-a', kind: 'tool' as const, data: { toolCallId: 'a', durationMs: 10, rawOutput: 'same result' } }];
  const b = [{ id: 'call-b', kind: 'tool' as const, data: { rawOutput: 'same result', durationMs: 99, toolCallId: 'b' } }];
  expect(evidenceFingerprint(a)).toBe(evidenceFingerprint(b));
  expect(evidenceFingerprint(evidence)).not.toBe(evidenceFingerprint([{ ...evidence[0], data: { path: 'result', sha256: 'different' } }]));
});
test('外部副作用并发/重复/恢复只执行一次，操作键绑定规范化参数', async () => {
  const f = fixture(), effects = new ToolEffects(f.db); let calls = 0;
  const operation = async () => { calls++; await Bun.sleep(15); return { id: 'actual-receipt' }; };
  const hash = fingerprint({ b: 2, a: 1 }); expect(hash).toBe(fingerprint({ a: 1, b: 2 }));
  const result = await Promise.all([effects.run(f.task, 'create', 'remote', hash, operation), effects.run(f.task, 'create', 'remote', hash, operation)]);
  expect(result).toEqual([{ id: 'actual-receipt' }, { id: 'actual-receipt' }]); expect(calls).toBe(1);
  expect(await new ToolEffects(f.db).run(f.task, 'create', 'remote', hash, operation)).toEqual({ id: 'actual-receipt' }); expect(calls).toBe(1);
  await expect(effects.run(f.task, 'create', 'remote', fingerprint({ a: 3 }), operation)).rejects.toThrow('不能替换');
});
test('提交后无回执或进程中断保持unknown，恢复不能自动重做修改', async () => {
  const f = fixture(), effects = new ToolEffects(f.db); let calls = 0;
  await expect(effects.run(f.task, 'write', 'remote', 'hash', async () => { calls++; throw new Error('network lost after write'); })).rejects.toThrow('没有确定回执');
  await expect(new ToolEffects(f.db).run(f.task, 'write', 'remote', 'hash', async () => { calls++; return {}; })).rejects.toThrow('结果不确定'); expect(calls).toBe(1);
  f.db.run("INSERT INTO chat_agent_effects VALUES (?,?,?,?,'intent',NULL,?,?)", [f.task.id, 'crashed', 'hash', 'remote', Date.now(), Date.now()]);
  await expect(new ToolEffects(f.db).run(f.task, 'crashed', 'remote', 'hash', async () => { calls++; return {}; })).rejects.toThrow('结果不确定');
  expect(calls).toBe(1); expect(effects.list(f.task).find((x) => x.key === 'write')?.state).toBe('unknown'); expect(effects.list(f.task).find((x) => x.key === 'crashed')?.state).toBe('intent');
});
test('跨轮投影保留检查点/退出码/等待状态，排除Worker进度和自报完成正文', () => {
  const f = fixture(), a = f.run();
  f.store.event(a.id, a.runId, 'tool_call', JSON.stringify({ toolCallId: 'check', rawInput: { command: 'cat checkpoint.txt' } }));
  f.store.event(a.id, a.runId, 'tool_call_update', JSON.stringify({ toolCallId: 'check', status: 'completed', content: 'actual checkpoint', _meta: { terminal_exit: { exit_code: 0 } } }));
  f.store.event(a.id, a.runId, 'tool_call_update', JSON.stringify({ toolCallId: 'check', status: 'completed', _meta: { provider: 'swe' } }));
  f.store.event(a.id, a.runId, 'worker_report', 'SELF_CLAIM_MUST_BE_ABSENT');
  f.store.finish(a, 'waiting_input', { result: 'SELF_CLAIM_MUST_BE_ABSENT', question: 'starting number?' });
  const waiting = f.store.get(1, a.id)!; f.store.resume(waiting, waiting.revision, 'start at 1'); const b = f.run();
  const evidence = taskEvidence(f.store, b), text = JSON.stringify(evidence);
  expect(text).toContain('actual checkpoint'); expect(text).toContain('exit_code'); expect(text).toContain('waiting_input'); expect(text).toContain('starting number?');
  expect(text).not.toContain('SELF_CLAIM_MUST_BE_ABSENT'); expect(evidence.filter((e) => e.kind === 'tool')).toHaveLength(1);
});
function mcpFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'coc-mcp-iteration-')); cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'catalog.json');
  const tools = [{ name: 'read', description: 'read', inputSchema: { type: 'object' }, replay: 'read_only' as const },
    { name: 'write', description: 'write', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }];
  const server = { id: 'remote', version: '1.0.0', groups: [1], url: 'https://example.com/mcp', tools, sha256: createHash('sha256').update(JSON.stringify(tools)).digest('hex') };
  const write = (value = server) => writeFileSync(path, JSON.stringify({ servers: [value] })); write();
  return { path, server, write };
}
test('MCP运行快照按名称稳定排序，当前权限/地址变化会阻止旧目录调用', () => {
  const f = mcpFixture(), registry = new ApprovedMcp(f.path), snapshot = registry.servers(1);
  expect(registry.definitions(1).map((t) => t.name)).toEqual(['ext_remote__read', 'ext_remote__write']);
  expect(() => registry.prepare(1, 'ext_remote__write', { text: 'a' }, snapshot)).toThrow('稳定');
  const args = { text: 'a', _harness_request_key: 'create:1' };
  expect(registry.prepare(1, 'ext_remote__write', args, snapshot).args).toEqual({ text: 'a' });
  expect(() => registry.prepare(1, 'ext_remote__write', { _harness_request_key: 'missing' }, snapshot)).toThrow('尚未提交');
  expect(() => registry.prepare(1, 'ext_remote__write', { text: 123, _harness_request_key: 'wrong-type' }, snapshot)).toThrow('schema');
  f.write({ ...f.server, url: 'https://example.org/mcp' });
  expect(() => registry.prepare(1, 'ext_remote__write', args, snapshot)).toThrow('目录已改变');
  f.write({ ...f.server, groups: [2] }); expect(() => registry.prepare(1, 'ext_remote__read', {}, snapshot)).toThrow('未获授权');
});
test('MCP流忽略心跳和无关事件，跨块UTF8及CRLF仍匹配本次JSON-RPC ID', async () => {
  const f = mcpFixture(); let calls = 0;
  const send = (async (_url: string | URL | Request, options?: RequestInit) => {
    calls++; const req = JSON.parse(String(options?.body));
    if (req.method.startsWith('notifications/')) return new Response(null, { status: 202 });
    const data = ': ping\r\n\r\ndata: ' + JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress' }) + '\r\n\r\ndata: ' +
      JSON.stringify({ jsonrpc: '2.0', id: req.id, result: req.method === 'initialize' ? { protocolVersion: '2025-06-18' } : { content: [{ type: 'text', text: '中文回执' }] } }) + '\r\n\r\n';
    const bytes = Buffer.from(data); return new Response(new ReadableStream({ start(c) { for (let i = 0; i < bytes.length; i += 7) c.enqueue(bytes.subarray(i, i + 7)); c.close(); } }), { headers: { 'content-type': 'text/event-stream' } });
  }) as typeof fetch;
  const registry = new ApprovedMcp(f.path, send, async (raw) => new URL(raw));
  expect(JSON.stringify(await registry.call(1, 'ext_remote__read', {}))).toContain('中文回执'); expect(calls).toBe(3);
  const mismatch = new ApprovedMcp(f.path, (async () => Response.json({ jsonrpc: '2.0', id: 999, result: {} })) as unknown as typeof fetch, async (raw) => new URL(raw));
  await expect(mismatch.call(1, 'ext_remote__read', {})).rejects.toThrow('未绑定');
});
test('未知异常和SQL/凭据不进入模型工具错误，策略错误提供封闭分类', async () => {
  const secret = 'synthetic-secret SELECT * FROM private';
  expect(JSON.stringify(harnessErrorResult(new Error(secret), 'incident'))).not.toContain(secret);
  expect(harnessErrorResult(new HarnessError('DENIED', 'policy', '权限已撤销'), 'incident')).toMatchObject({ code: 'DENIED', category: 'policy', retryable: false });
  const f = fixture(), parent = f.run();
  const service = { store: f.store, assertActive() {}, redact: (x: string) => x,
    externalTools: { definitions: () => [{ name: 'ext_test' }], prepare: () => { throw new Error(secret); } } } as unknown as TaskSupervisor;
  const result = await taskControl(service, parent, { groupId: 1, taskId: parent.id, runId: parent.runId!, timeoutMs: 1000 },
    { id: 1, method: 'tools/call', params: { name: 'ext_test', arguments: {} } }, new AbortController().signal);
  expect(JSON.stringify(result)).not.toContain(secret); expect(JSON.stringify(result)).toContain('INTERNAL_ERROR');
  expect(JSON.stringify(f.store.events(parent))).not.toContain(secret);
});
function handshakeProcess(gate = Promise.resolve()) {
  let out!: ReadableStreamDefaultController<Uint8Array>, close!: (code: number) => void;
  const proc = { stdout: new ReadableStream<Uint8Array>({ start(c) { out = c; } }), stderr: new ReadableStream<Uint8Array>({ start(c) { c.close(); } }),
    exited: new Promise<number>((resolve) => { close = resolve; }), killed: false as boolean, exitCode: null as number | null,
    stdin: { write(text: string) { const msg = JSON.parse(text); if (msg.method === 'initialize') void gate.then(() => {
      if (!proc.killed) out.enqueue(Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { agentCapabilities: {}, agentInfo: { name: 'fixture' } } }) + '\n'));
    }); }, flush() {} }, kill() { if (!proc.killed) { proc.killed = true; proc.exitCode = 0; out.close(); close(0); } } } satisfies AcpProcess;
  return proc;
}
test('群重置发生于ACP初始化期间也撤销旧启动，等待回收后不遗留live进程', async () => {
  const f = fixture(); let release!: () => void, cleaned = 0;
  const process = handshakeProcess(new Promise<void>((resolve) => { release = resolve; }));
  const provider = { spawn: async () => process, cleanup: async () => { cleaned++; } } as unknown as TaskWorkerProvider;
  const pool = new IsolatedChatWorkers(f.db, provider, 'swe-2', () => {});
  const pending = pool.ensure(1, 'rules', () => ({ allow: false, reason: 'fixture deny' }), { request: async () => ({}) });
  pool.stopGroup(1); release(); await expect(pending).rejects.toThrow('权限已撤销');
  expect(pool.peek(1)).toBeUndefined(); expect(process.killed).toBe(true); expect(cleaned).toBe(1); pool.stop();
});
test('相同规则复用隔离主聊天时不反复写规则文件，真正变更才更新', async () => {
  const f = fixture(), process = handshakeProcess(); let writes = 0;
  const provider = { spawn: async () => process, cleanup: async () => {}, updateRules: async () => { writes++; } } as unknown as TaskWorkerProvider;
  const pool = new IsolatedChatWorkers(f.db, provider, 'swe-2', () => {}), permission = () => ({ allow: false, reason: 'fixture deny' });
  const control = { request: async () => ({}) };
  const a = await pool.ensure(1, 'stable', permission, control);
  expect(await pool.ensure(1, 'stable', permission, control)).toBe(a); expect(writes).toBe(0);
  expect(await pool.ensure(1, 'updated', permission, control)).toBe(a); expect(writes).toBe(1);
  await pool.ensure(1, 'updated', permission, control); expect(writes).toBe(1); pool.stop(); expect(process.killed).toBe(true);
});
test('大于旧1MiB上限的ACP图文输入按小帧传输，Unicode和全部原字节不变', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'coc-worker-stream-')); cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const token = join(dir, 'token'); writeFileSync(token, 'a'.repeat(64)); let received = '', largest = 0, chunks = 0;
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(req, service) { if (service.upgrade(req)) return; return new Response('bad', { status: 400 }); },
    websocket: { message(ws, raw) { const msg = JSON.parse(String(raw));
      if (msg.type === 'start') ws.send(JSON.stringify({ type: 'ready' }));
      if (msg.type === 'stdin') { largest = Math.max(largest, msg.data.length); chunks++; received += msg.data;
        // Model the old broker's exact per-frame check and Python's UTF-8 conversion.
        expect(msg.data.length).toBeLessThanOrEqual(1024 ** 2);
        expect(Buffer.from(msg.data, 'utf8').toString('utf8')).toBe(msg.data);
      }
      if (msg.type === 'kill') { ws.send(JSON.stringify({ type: 'exit', code: 0 })); ws.close(); }
    } } }); cleanup.push(() => server.stop(true));
  const client = new LocalWorkerClient({ ...loadHarnessConfig(dir), tokenFile: token, brokerUrl: `http://127.0.0.1:${server.port}` });
  const process = await client.spawn({ groupId: 1, taskId: randomUUID(), runId: randomUUID(), timeoutMs: 1000 }, 'rules');
  const input = 'x'.repeat(65535) + '😀中文'.repeat(180000) + '\n';
  expect(Buffer.byteLength(input)).toBeGreaterThan(1024 ** 2); process.stdin.write(input);
  const deadline = Date.now() + 3000; while (received.length < input.length && Date.now() < deadline) await Bun.sleep(10);
  expect(received).toBe(input); expect(chunks).toBeGreaterThan(1); expect(largest).toBeLessThanOrEqual(65536);
  const before = chunks; expect(() => process.stdin.write('x'.repeat(48 * 1024 ** 2 + 1))).toThrow('48MiB');
  await Bun.sleep(20); expect(chunks).toBe(before); process.kill(); await process.exited;
});
test('Worker启动后的控制错误保留诊断，不能只剩泛化code1退出', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'coc-worker-error-')); cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const token = join(dir, 'token'); writeFileSync(token, 'b'.repeat(64));
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(req, service) { if (service.upgrade(req)) return; return new Response('bad', { status: 400 }); },
    websocket: { message(ws, raw) { const msg = JSON.parse(String(raw)); if (msg.type === 'start') ws.send(JSON.stringify({ type: 'ready' }));
      if (msg.type === 'stdin') ws.send(JSON.stringify({ type: 'error', message: 'Worker 尚未启动或输入超限' })); } } }); cleanup.push(() => server.stop(true));
  const client = new LocalWorkerClient({ ...loadHarnessConfig(dir), tokenFile: token, brokerUrl: `http://127.0.0.1:${server.port}` });
  const process = await client.spawn({ groupId: 1, taskId: randomUUID(), runId: randomUUID(), timeoutMs: 1000 }, 'rules');
  process.stdin.write('{}\n'); const bytes: Uint8Array[] = []; for await (const chunk of process.stderr as AsyncIterable<Uint8Array>) bytes.push(chunk);
  expect(Buffer.concat(bytes).toString()).toContain('输入超限'); expect(await process.exited).toBe(1);
});
test('空队列调度在另一个连接持有SQLite写锁时仍能只读返回', () => {
  const dir = mkdtempSync(join(tmpdir(), 'coc-idle-claim-')); cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'tasks.db'), db = new Database(path), store = new TaskStore(db), writer = new Database(path);
  cleanup.push(() => db.close()); cleanup.push(() => { if (writer.inTransaction) writer.exec('ROLLBACK'); writer.close(); });
  writer.exec('BEGIN IMMEDIATE'); expect(store.claim(2, () => true)).toBeNull();
});
test('真实SQLite锁冲突不使Supervisor启动或定时器崩溃，解锁后仅领取一次', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'coc-busy-claim-')); const path = join(dir, 'tasks.db');
  const db = new Database(path), chat = new ChatStore(db); let attempted = 0;
  const provider = { capabilities: { browser: false, publicPreview: false }, probe: async () => {},
    spawn: async () => { attempted++; throw new Error('synthetic worker unavailable'); }, cleanup: async () => {}, purge: async () => {},
    list: async () => [], read: async () => new Uint8Array() } satisfies TaskWorkerProvider;
  const service = new Supervisor({ config: { ...loadHarnessConfig(dir), enabled: true }, db, chat,
    guard: new EgressGuard(chat, { maxPerMinute: 30, maxPerTurn: 6 }), provider, isEnabled: () => true, isAdmin: () => false, notify: () => {},
    completionJudge: async () => ({ verdict: 'met', reason: 'unused', evidence_ids: [] }) });
  chat.insertMessage({ groupId: 1, messageId: '1', userId: 101, senderName: 'synthetic', content: 'authorized synthetic work', segments: [], isSelf: false });
  const task = service.store.create({ groupId: 1, ownerId: 101, sourceMessageId: '1', requestKey: 'busy', goal: 'synthetic', context: '{}', effort: 'medium', budgetMs: 30000, expiresAt: Date.now() + 60000 }, 30);
  const writer = new Database(path); writer.exec('BEGIN IMMEDIATE');
  try {
    await service.start(); expect(service.ready).toBe(true); expect(attempted).toBe(0); expect(service.store.get(1, task.id)?.state).toBe('queued');
    writer.exec('ROLLBACK');
    const deadline = Date.now() + 4000; while (service.store.get(1, task.id)?.state !== 'failed' && Date.now() < deadline) await Bun.sleep(20);
    expect(service.store.get(1, task.id)?.state).toBe('failed'); expect(attempted).toBe(1);
  } finally { if (writer.inTransaction) writer.exec('ROLLBACK'); await service.stop(); writer.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});
