import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { randomUUID, createHash } from 'crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ChatStore } from '../../src/chat/ChatStore';
import { EgressGuard } from '../../src/chat/EgressGuard';
import type { AcpProcess } from '../../src/chat/acp/AcpClient';
import { advertisedModel, advertisedThinking, thinkingSetting } from '../../src/chat/acp/ModelConfig';
import { loadHarnessConfig } from '../../src/chat/harness/HarnessConfig';
import { loadBrokerConfig, startLocalWorkerBroker, validateWorkerSpec } from '../../src/chat/harness/LocalWorkerBroker';
import type { TaskWorkerProvider } from '../../src/chat/harness/LocalWorkerClient';
import { TaskStore } from '../../src/chat/harness/TaskStore';
import { TaskSupervisor, parseTaskOutcome } from '../../src/chat/harness/TaskSupervisor';
import { buildHarnessTools } from '../../src/chat/harness/HarnessTools';
import type { ToolRuntime } from '../../src/chat/ChatTools';
import type { AgentTask, WorkerSpec } from '../../src/chat/harness/TaskTypes';

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const waitFor = async (check: () => boolean) => {
  const deadline = Date.now() + 4000;
  while (!check()) { if (Date.now() > deadline) throw new Error('state transition timeout'); await Bun.sleep(10); }
};
function storeFixture() {
  const db = new Database(':memory:'); const store = new TaskStore(db);
  cleanup.push(() => db.close());
  const create = (groupId = 1, key: string = randomUUID()) => store.create({ groupId, ownerId: 101, sourceMessageId: '1',
    requestKey: key, goal: '核对数据', context: '{}', effort: 'medium', budgetMs: 10_000, expiresAt: Date.now() + 60_000 }, 30);
  return { db, store, create };
}

class FakeProcess implements AcpProcess {
  private controller!: ReadableStreamDefaultController<Uint8Array>;
  stdout = new ReadableStream<Uint8Array>({ start: (c) => { this.controller = c; } });
  stderr = new ReadableStream<Uint8Array>({ start: (c) => c.close() });
  exitCode: number | null = null;
  killed = false;
  private onExit!: (code: number) => void;
  exited = new Promise<number>((resolve) => { this.onExit = resolve; });
  methods: string[] = [];
  settings: Array<{ configId: string; value: string }> = [];
  configOptions = [{ id: 'model', currentValue: 'swe-2-high', options: ['medium', 'high', 'max'].map((v) => ({ value: `swe-2-${v}` })) }];
  promptId: number | null = null;
  private emit(value: unknown) { if (!this.killed) this.controller.enqueue(Buffer.from(JSON.stringify(value) + '\n')); }
  constructor(readonly answer: string, readonly hold = false, readonly supportsLoad = true) {}
  stdin = { write: (data: string) => {
    for (const line of data.trim().split('\n')) {
      const message = JSON.parse(line); this.methods.push(message.method);
      if (message.id === undefined) continue;
      queueMicrotask(() => {
        const result = message.method === 'initialize' ? { agentInfo: { name: 'fixture' }, agentCapabilities: { loadSession: this.supportsLoad } }
          : message.method === 'session/new' || message.method === 'session/load' ? { sessionId: 'saved-session', configOptions: this.configOptions } : { configOptions: this.configOptions };
        if (message.method === 'session/set_config_option') {
          this.settings.push(message.params);
          const option = this.configOptions.find((o) => o.id === message.params.configId);
          if (option) option.currentValue = message.params.value;
        }
        if (message.method === 'session/prompt') {
          this.promptId = message.id;
          if (!this.hold) this.complete();
        } else this.emit({ jsonrpc: '2.0', id: message.id, result });
      });
    }
  }, flush() {} };
  complete() {
    this.emit({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'saved-session', update: {
      sessionUpdate: 'tool_call', toolCallId: 'check', title: '核对实际文件', kind: 'execute', status: 'completed' } } });
    this.emit({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'saved-session', update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: this.answer } } } });
    this.emit({ jsonrpc: '2.0', id: this.promptId, result: { stopReason: 'end_turn' } });
  }
  kill() { if (this.killed) return; this.killed = true; this.exitCode = 0; this.controller.close(); this.onExit(0); }
}
function supervisorFixture(options: { hold?: boolean; answer?: string; probeFails?: boolean; budgetMs?: number; supportsLoad?: boolean } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'coc-task-test-'));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const db = new Database(':memory:'); const chat = new ChatStore(db);
  cleanup.push(() => db.close());
  const processes: FakeProcess[] = []; const specs: WorkerSpec[] = []; const cleaned: string[] = []; const notifications: number[] = [];
  let answer = options.answer ?? JSON.stringify({ status: 'completed', summary: '已实际核对' }); let enabled = true;
  const bytes = Buffer.from('number,square\n10,100\n');
  const provider: TaskWorkerProvider = {
    probe: async () => { if (options.probeFails) throw new Error('boundary denied'); },
    spawn: async (spec) => { specs.push(spec); const p = new FakeProcess(answer, options.hold, options.supportsLoad); processes.push(p); return p; },
    cleanup: async (spec) => { cleaned.push(spec.runId); processes.find((_, i) => specs[i].runId === spec.runId)?.kill(); },
    purge: async () => {},
    list: async () => { expect(processes.every((p) => p.killed)).toBe(true); return [{ path: 'output/squares.csv', name: 'squares.csv', size: bytes.length }]; },
    read: async () => bytes,
  };
  const config = { ...loadHarnessConfig(directory), enabled: true, artifactDir: join(directory, 'artifacts'), runBudgetMs: options.budgetMs ?? 10_000 };
  const service = new TaskSupervisor({ config, db, chat, guard: new EgressGuard(chat, { maxPerMinute: 30, maxPerTurn: 6 }), provider,
    isEnabled: () => enabled, isAdmin: (_g, id) => id === 102, notify: (g) => { notifications.push(g); } });
  cleanup.push(() => service.stop());
  const message = (id: string, userId = 101, groupId = 1, isSelf = false) => chat.insertMessage({ groupId, messageId: id,
    userId, senderName: '合成用户', content: '请核对', segments: [], isSelf });
  message('1');
  const create = () => service.create(1, '1', randomUUID(), '处理并核对', '', 'medium');
  return { service, db, chat, create, message, processes, specs, cleaned, notifications, bytes, directory,
    setAnswer: (value: string) => { answer = value; }, setEnabled: (value: boolean) => { enabled = value; } };
}

describe('持久任务状态与隔离', () => {
  test('创建幂等且不能借同一 request_key 改目标，任务查询按群隔离', () => {
    const f = storeFixture(); const task = f.create(1, 'stable');
    expect(f.create(1, 'stable').id).toBe(task.id);
    expect(f.store.get(2, task.id)).toBeNull();
    expect(f.create(2, 'stable').id).not.toBe(task.id);
    expect(() => f.store.create({ ...task, goal: '替换目标' }, 30)).toThrow('另一份委托');
    expect(f.store.events(task).filter((e) => e.kind === 'created')).toHaveLength(1);
  });
  test('全局并发及每群一个运行任务，关闭的群不领取', () => {
    const f = storeFixture(); f.create(); f.create(); f.create(2); f.create(3);
    const first = f.store.claim(2, () => true)!;
    const second = f.store.claim(2, (id) => id !== 3)!;
    expect(new Set([first.groupId, second.groupId]).size).toBe(2);
    expect(f.store.claim(2, () => true)).toBeNull();
    f.store.finish(first, 'succeeded', {});
    expect(f.store.claim(2, (id) => id !== 3)?.groupId).toBe(first.groupId);
  });
  test('取消后旧运行回调不能提交成功或覆盖新状态', () => {
    const f = storeFixture(); f.create(); const run = f.store.claim(1, () => true)!;
    expect(f.store.cancel(run, run.revision)).toBe(true);
    expect(f.store.finish(run, 'succeeded', { result: '迟到回调' })).toBe(false);
    expect(f.store.setSession(run, 'late-session')).toBe(false);
    expect(f.store.get(1, run.id)!.state).toBe('cancelled');
  });
  test('等待输入只接受当前修订，新 run 沿用会话且拒绝旧 run 写入', () => {
    const f = storeFixture(); f.create(); const run = f.store.claim(1, () => true)!;
    f.store.setSession(run, 'checkpoint'); f.store.finish(run, 'waiting_input', { question: '哪份数据？' });
    const waiting = f.store.get(1, run.id)!;
    expect(() => f.store.resume(waiting, run.revision, '补充')).toThrow('修订');
    f.store.resume(waiting, waiting.revision, '补充');
    const next = f.store.claim(1, () => true)!;
    expect(next.runId).not.toBe(run.runId); expect(next.sessionId).toBe('checkpoint');
    expect(f.store.finish(run, 'succeeded', {})).toBe(false);
  });
  test('重启只对账中断并累计预算，不能自动重跑', () => {
    const f = storeFixture(); f.create(); const run = f.store.claim(1, () => true)!;
    f.db.run('UPDATE chat_agent_tasks SET started_at=? WHERE id=?', [Date.now() - 500, run.id]);
    expect(new TaskStore(f.db).recover()).toHaveLength(1);
    const row = f.store.get(1, run.id)!;
    expect(row.state).toBe('interrupted'); expect(row.spentMs).toBeGreaterThanOrEqual(500);
    expect(f.store.claim(1, () => true)).toBeNull();
  });
  test('观察旧通知不会吞掉更新通知，跨群回执无效', () => {
    const f = storeFixture(); f.create(); const run = f.store.claim(1, () => true)!;
    f.store.finish(run, 'waiting_input', { question: '补充' }); const row = f.store.get(1, run.id)!;
    f.store.cancel(row, row.revision);
    f.store.acknowledge(2, [{ id: row.id, version: 99 }]); expect(f.store.pending(1)).toHaveLength(1);
    f.store.acknowledge(1, [{ id: row.id, version: 1 }]); expect(f.store.pending(1)).toHaveLength(1);
    f.store.acknowledge(1, [{ id: row.id, version: 2 }]); expect(f.store.pending(1)).toHaveLength(0);
  });
  test('到期产物不可读取，回收记录保留审计', () => {
    const f = storeFixture(); const task = f.create();
    const a = { id: randomUUID(), taskId: task.id, name: 'data.csv', size: 1, sha256: 'hash', filePath: 'unused' };
    f.store.saveArtifact(a); expect(f.store.artifact(2, a.id)).toBeNull(); expect(f.store.artifact(1, a.id)).not.toBeNull();
    f.db.run('UPDATE chat_agent_tasks SET expires_at=? WHERE id=?', [Date.now() - 1, task.id]);
    expect(f.store.artifact(1, a.id)).toBeNull(); expect(f.store.expiredWorkspaces()).toHaveLength(1);
    f.store.forgetArtifacts(task); expect(f.store.expiredWorkspaces()).toHaveLength(0);
    expect(f.store.events(task).at(-1)?.kind).toBe('workspace_purged');
  });
});

describe('Supervisor 经 ACP 的完整生命周期', () => {
  test('工具证据与真实文件入库，结束整个 Worker 后才导入产物', async () => {
    const f = supervisorFixture(); await f.service.start(); const task = f.create();
    await waitFor(() => f.service.store.get(1, task.id)?.state === 'succeeded');
    const row = f.service.store.get(1, task.id)!; const artifacts = f.service.store.artifacts(row);
    expect(artifacts).toHaveLength(1); expect(readFileSync(artifacts[0].filePath)).toEqual(f.bytes);
    expect(artifacts[0].sha256).toBe(createHash('sha256').update(f.bytes).digest('hex'));
    expect(f.service.store.events(row).some((e) => e.kind === 'tool_call')).toBe(true);
    expect(f.cleaned.length).toBeGreaterThan(0); expect(f.notifications).toEqual([1]);
    expect(f.processes[0].settings).toContainEqual(expect.objectContaining({ configId: 'model', value: 'swe-2-medium' }));
    expect(f.service.context(2).text).toBe(''); expect(f.service.context(1).receipts).toHaveLength(1);
  });
  test('探测失败拒绝执行，不降级到宿主 shell', async () => {
    const f = supervisorFixture({ probeFails: true }); await f.service.start();
    expect(f.service.ready).toBe(false); expect(() => f.create()).toThrow('boundary denied');
    expect(f.processes).toHaveLength(0);
  });
  test('状态来自结果协议，普通进度文字不算完成', async () => {
    const f = supervisorFixture({ answer: '正在处理，请稍等' }); await f.service.start(); const task = f.create();
    await waitFor(() => f.service.store.get(1, task.id)?.state === 'failed');
    expect(f.service.store.artifacts(task)).toHaveLength(0);
    expect(f.service.store.get(1, task.id)?.error).toContain('不能将普通进度');
  });
  test('等待后由原发起人继续，实际使用 session/load 与同一工作区', async () => {
    const f = supervisorFixture({ answer: JSON.stringify({ status: 'waiting_input', summary: '需要参数', question: '选择哪份？' }) });
    await f.service.start(); const task = f.create();
    await waitFor(() => f.service.store.get(1, task.id)?.state === 'waiting_input');
    const row = f.service.store.get(1, task.id)!; f.message('2', 103);
    expect(() => f.service.continue(1, task.id, '2', row.revision, '第一份')).toThrow('发起人');
    f.message('3'); f.setAnswer(JSON.stringify({ status: 'completed', summary: '已核对第一份' }));
    f.service.continue(1, task.id, '3', row.revision, '第一份');
    await waitFor(() => f.service.store.get(1, task.id)?.state === 'succeeded');
    expect(f.processes[1].methods).toContain('session/load');
    expect(f.specs[0].taskId).toBe(f.specs[1].taskId); expect(f.specs[0].runId).not.toBe(f.specs[1].runId);
  });
  test('拒绝伪造/跨群来源，关闭的群也不能创建', async () => {
    const f = supervisorFixture(); await f.service.start(); f.message('self', 999, 1, true); f.message('foreign', 101, 2);
    for (const id of ['missing', 'self', 'foreign']) expect(() => f.service.create(1, id, id, '目标', '', 'medium')).toThrow('真实');
    f.setEnabled(false); expect(() => f.create()).toThrow('未启用');
  });
  test('已有检查点但引擎不能恢复时失败，不能新建会话重放任务', async () => {
    const f = supervisorFixture({ supportsLoad: false, answer: JSON.stringify({ status: 'waiting_input', summary: '已有进度', question: '补充？' }) });
    await f.service.start(); const task = f.create(); await waitFor(() => f.service.store.get(1, task.id)?.state === 'waiting_input');
    const row = f.service.store.get(1, task.id)!; f.message('2'); f.service.continue(1, task.id, '2', row.revision, '继续');
    await waitFor(() => f.service.store.get(1, task.id)?.state === 'failed');
    expect(f.service.store.get(1, task.id)?.error).toContain('禁止静默新建');
    expect(f.processes[1].methods).not.toContain('session/new'); expect(f.processes[1].methods).not.toContain('session/prompt');
  });
  test('只有发起人或本群管理员可取消，取消杀进程且不交付', async () => {
    const f = supervisorFixture({ hold: true }); await f.service.start(); const task = f.create();
    await waitFor(() => f.processes[0]?.promptId !== null && f.processes.length === 1);
    const row = f.service.store.get(1, task.id)!; f.message('2', 103);
    expect(() => f.service.cancel(1, task.id, '2', row.revision)).toThrow('发起人');
    expect(() => f.service.cancel(1, task.id, '1', row.revision)).toThrow('新消息');
    f.message('3', 102); f.service.cancel(1, task.id, '3', row.revision);
    await waitFor(() => f.processes[0].killed);
    expect(f.service.store.get(1, task.id)?.state).toBe('cancelled'); expect(f.service.store.artifacts(task)).toHaveLength(0);
  });
  test('总时间预算到期终止 Worker，记录失败而不标成功', async () => {
    const f = supervisorFixture({ hold: true, budgetMs: 1000 }); await f.service.start(); const task = f.create();
    await waitFor(() => f.service.store.get(1, task.id)?.state === 'failed');
    expect(f.processes[0].killed).toBe(true); expect(f.service.store.get(1, task.id)?.error).toContain('预算耗尽');
  });
  test('服务停止记录 interrupted，未来启动不自动重放', async () => {
    const f = supervisorFixture({ hold: true }); await f.service.start(); const task = f.create();
    await waitFor(() => f.processes.length === 1); await f.service.stop();
    expect(f.service.store.get(1, task.id)?.state).toBe('interrupted'); expect(f.processes[0].killed).toBe(true);
    await f.service.start(); await Bun.sleep(20); expect(f.processes).toHaveLength(1);
  });
  test('产物文本预览拒绝内容篡改和跨群读取', async () => {
    const f = supervisorFixture(); await f.service.start(); const task = f.create();
    await waitFor(() => f.service.store.get(1, task.id)?.state === 'succeeded'); const a = f.service.store.artifacts(task)[0];
    const tools = (groupId: number) => buildHarnessTools({ tasks: f.service, groupId } as ToolRuntime);
    const call = (groupId: number) => tools(groupId).find((t) => t.name === 'read_task_file')!.handler({ artifact_id: a.id }, {} as never);
    await expect(call(2)).rejects.toThrow('本群'); writeFileSync(a.filePath, 'tampered');
    await expect(call(1)).rejects.toThrow('已改变');
  });
  test('到期后回收宿主文件和工作区引用，保留任务审计', async () => {
    const f = supervisorFixture(); await f.service.start(); const task = f.create();
    await waitFor(() => f.service.store.get(1, task.id)?.state === 'succeeded'); await f.service.stop();
    const a = f.service.store.artifacts(task)[0]; expect(existsSync(a.filePath)).toBe(true);
    f.db.run('UPDATE chat_agent_tasks SET expires_at=? WHERE id=?', [Date.now() - 1, task.id]);
    await f.service.start(); await waitFor(() => !existsSync(a.filePath));
    expect(f.service.store.artifacts(task)).toHaveLength(0);
    expect(f.service.store.events(task).some((e) => e.kind === 'workspace_purged')).toBe(true);
    expect(f.service.store.get(1, task.id)?.state).toBe('succeeded');
  });
});

describe('本机 Broker 控制面', () => {
  test('只接受受限 Worker 标识和计算期限', () => {
    const valid = { groupId: 1, taskId: randomUUID(), runId: randomUUID(), timeoutMs: 1000 };
    expect(validateWorkerSpec(valid)).toEqual(valid);
    for (const invalid of [{ ...valid, taskId: '../etc' }, { ...valid, groupId: -1 }, { ...valid, timeoutMs: 999 }, { ...valid, timeoutMs: 7_200_001 }]) {
      expect(() => validateWorkerSpec(invalid)).toThrow();
    }
  });
  test('未鉴权及浏览器 Origin 请求被拒绝，错误输入不启动 WSL', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'coc-broker-test-')); cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const config = { ...loadBrokerConfig(directory), port: 0 }; const broker = startLocalWorkerBroker(config); cleanup.push(() => broker.stop());
    const url = `http://127.0.0.1:${broker.server.port}/probe`; const token = readFileSync(config.tokenFile, 'utf8');
    expect((await fetch(url, { method: 'POST', body: '{}' })).status).toBe(401);
    expect((await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, origin: 'http://evil.example' }, body: '{}' })).status).toBe(401);
    expect((await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: '{}' })).status).toBe(400);
    expect((await fetch(url.replace('/probe', '/codex/status'))).status).toBe(401);
    expect((await fetch(url.replace('/probe', '/codex/run'), { method: 'POST', headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ kind: 'shell', command: 'whoami' }) })).status).toBe(400);
  });
  test('最终结果必须是结构化协议，等待状态必须提出问题', () => {
    expect(parseTaskOutcome('{"status":"completed","summary":"已验证"}').status).toBe('completed');
    expect(parseTaskOutcome('开始处理。文件已验证。{"status":"completed","summary":"已验证 {数据}"}').status).toBe('completed');
    for (const text of ['已完成', '```json\n{}\n```', '{"status":"waiting_input","summary":"缺参数"}', '{"status":"completed","summary":""}']) expect(() => parseTaskOutcome(text)).toThrow();
  });
});

describe('实际 ACP 思考档位兼容', () => {
  test('旧 CLI 的具体模型行显式选择 medium，不能继承默认 high 或 Lightning', () => {
    const options = [{ id: 'model', currentValue: 'swe-2-high', options: ['swe-2-high', 'swe-2-medium', 'swe-2-max', 'swe-2-medium-lightning'].map((value) => ({ value })) }];
    expect(advertisedThinking(options, 'swe-2')).toEqual(['medium', 'high', 'max']);
    expect(advertisedModel(options, 'swe-2', 'low')).toBe('swe-2-medium');
    expect(thinkingSetting(options, 'swe-2', 'high')?.value).toBe('swe-2-high');
    expect(thinkingSetting(options, 'swe-2', 'max')?.value).toBe('swe-2-max');
    expect(() => advertisedModel(options, 'unavailable', 'medium')).toThrow('禁止静默回退');
  });
  test('新 CLI 的 model family 与 thought_level 分开配置', () => {
    const options = [{ id: 'model', options: [{ value: 'swe-2' }] }, { id: 'thought_level', currentValue: 'high', options: ['medium', 'high', 'max'].map((value) => ({ value })) }];
    expect(advertisedModel(options, 'swe-2', 'medium')).toBe('swe-2');
    expect(thinkingSetting(options, 'swe-2', 'low')).toEqual({ id: 'thought_level', value: 'medium', level: 'medium', current: 'high' });
  });
});
