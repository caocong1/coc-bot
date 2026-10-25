import { createHash, randomUUID } from 'crypto';
import { mkdirSync, writeFileSync, unlinkSync } from 'fs';
import { join, dirname, resolve } from 'path';
import type { Database } from 'bun:sqlite';
import { AcpClient, type AcpProcess } from '../acp/AcpClient';
import { decidePermission } from '../acp/PermissionPolicy';
import { advertisedModel, thinkingSetting } from '../acp/ModelConfig';
import type { ChatStore } from '../ChatStore';
import { readChatPrompt } from '../ChatPrompts';
import type { EgressGuard } from '../EgressGuard';
import type { HarnessConfig } from './HarnessConfig';
import type { TaskWorkerProvider } from './LocalWorkerClient';
import { TaskStore } from './TaskStore';
import { TaskPublications } from './TaskPublications';
import type { AgentTask, TaskOutcome, TaskReceipt, WorkerSpec } from './TaskTypes';

export interface SupervisorDeps {
  config: HarnessConfig; db: Database; chat: ChatStore; guard: EgressGuard; provider: TaskWorkerProvider;
  isEnabled(groupId: number): boolean; isAdmin(groupId: number, userId: number): boolean; notify(groupId: number): void;
}
export class TaskSupervisor {
  readonly store: TaskStore;
  readonly publications: TaskPublications;
  ready = false;
  unavailable = '后台任务尚未启动';
  private stopped = true;
  private timer: ReturnType<typeof setInterval> | null = null;
  private probing: Promise<void> | null = null;
  private nextProbe = 0;
  private nextPurge = 0;
  private purging = false;
  private active = new Map<string, { abort: AbortController; done: Promise<void> }>();
  private readonly secrets = Object.entries(process.env).filter(([k, v]) => /KEY|TOKEN|SECRET|PASSWORD|COOKIE/i.test(k) && v && v.length >= 8).map(([, v]) => v!);
  constructor(readonly deps: SupervisorDeps) {
    this.store = new TaskStore(deps.db);
    this.publications = new TaskPublications({ ...deps, store: this.store, artifactDir: deps.config.artifactDir,
      authorize: (g, id, source, requireNew) => this.authorized(g, id, source, requireNew) });
  }
  redact(value: string): string {
    for (const secret of this.secrets) value = value.replaceAll(secret, '[已隐藏凭据]').replaceAll(Buffer.from(secret).toString('base64'), '[已隐藏凭据]');
    return value;
  }
  async start(): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;
    this.nextPurge = 0;
    const old = this.store.recover();
    for (const t of old) if (t.runId) await this.deps.provider.cleanup(this.spec(t)).catch(() => undefined);
    await this.probe();
    if (this.stopped) return;
    this.timer = setInterval(() => this.tick(), 1000);
    this.tick();
  }
  private probe(): Promise<void> {
    if (this.probing) return this.probing;
    this.probing = (async () => {
      if (!this.deps.config.enabled) { this.unavailable = '后台任务未启用（CHAT_TASKS_ENABLED）'; return; }
      try {
        await this.deps.provider.probe(); this.ready = !this.stopped; this.unavailable = '';
        if (this.ready) console.log('[Tasks] 本地 Worker 已就绪，隔离边界与资源限制探测通过');
      }
      catch (error) { this.ready = false; this.unavailable = this.redact(error instanceof Error ? error.message : '本地沙盒不可用'); }
      this.nextProbe = Date.now() + 30_000;
    })().finally(() => { this.probing = null; });
    return this.probing;
  }
  private source(groupId: number, sourceId: string) {
    const source = this.deps.chat.findMessage(groupId, sourceId);
    if (!source || source.isSelf || source.recalled || this.deps.chat.getMember(groupId, source.userId)?.isBot) throw new Error('需要本群真实、未撤回的用户来源消息');
    return source;
  }
  private controlled(groupId: number, id: string, sourceId: string): AgentTask {
    return this.authorized(groupId, id, sourceId, true);
  }
  private authorized(groupId: number, id: string, sourceId: string, requireNew: boolean): AgentTask {
    const t = this.store.get(groupId, id);
    if (!t) throw new Error('本群没有这个任务');
    const source = this.source(groupId, sourceId);
    if (source.userId !== t.ownerId && !this.deps.isAdmin(groupId, source.userId)) throw new Error('只有发起人或本群管理员的消息可以控制此任务');
    const original = this.deps.chat.findMessage(groupId, t.sourceMessageId);
    if (requireNew && (sourceId === t.sourceMessageId || (original && source.id <= original.id))) throw new Error('控制任务需要委托之后的新消息，不能复用旧委托');
    if (original && source.id < original.id) throw new Error('授权消息早于此任务');
    return t;
  }
  create(groupId: number, sourceId: string, requestKey: string, goal: string, context: string, effort: AgentTask['effort']): AgentTask {
    if (!this.ready || this.stopped) throw new Error(this.unavailable || '后台任务正在停止');
    if (!this.deps.isEnabled(groupId)) throw new Error('本群未启用聊天任务');
    const source = this.source(groupId, sourceId);
    const blocked = this.deps.guard.checkContent(source.content + '\n' + goal + '\n' + context);
    if (blocked) throw new Error(blocked);
    const task = this.store.create({ groupId, ownerId: source.userId, sourceMessageId: sourceId,
      requestKey, goal, context: JSON.stringify({ source: source.content, context }), effort,
      budgetMs: this.deps.config.runBudgetMs, expiresAt: Date.now() + this.deps.config.retentionMs }, this.deps.config.maxPending);
    this.tick();
    return task;
  }
  continue(groupId: number, id: string, sourceId: string, revision: number, input: string): AgentTask {
    const t = this.controlled(groupId, id, sourceId);
    if (!this.ready || this.stopped) throw new Error(this.unavailable || '后台任务正在停止');
    if (!this.deps.isEnabled(groupId)) throw new Error('本群未启用聊天任务');
    const source = this.source(groupId, sourceId);
    const blocked = this.deps.guard.checkContent(source.content + '\n' + input);
    if (blocked) throw new Error(blocked);
    const context = `${t.context}\n${JSON.stringify({ sourceMessageId: sourceId, userId: source.userId, original: source.content, input })}`;
    const updated = this.store.resume(t, revision, context.length <= 24000 ? context : '[早期补充已截断，原目标仍在独立字段中]\n' + context.slice(-24000));
    this.store.event(t.id, null, 'control_message', JSON.stringify({ action: 'continue', sourceId, userId: source.userId }));
    this.tick();
    return updated;
  }
  cancel(groupId: number, id: string, sourceId: string, revision: number): void {
    const t = this.controlled(groupId, id, sourceId);
    if (!this.store.cancel(t, revision)) throw new Error('任务状态或修订已改变，请重新查询');
    this.store.event(t.id, t.runId, 'control_message', JSON.stringify({ action: 'cancel', sourceId }));
    this.active.get(t.id)?.abort.abort(new Error('用户取消任务'));
    this.deps.notify(groupId);
  }
  cancelGroup(groupId: number): void {
    void this.publications.revokeGroup(groupId).catch((error) => console.warn('[Tasks] 网页撤销稍后对账:', this.redact(String(error))));
    for (const t of this.store.controllable(groupId)) {
      if (this.store.cancel(t, t.revision)) this.active.get(t.id)?.abort.abort(new Error('群聊已关闭，任务权限撤销'));
    }
  }
  context(groupId: number): { text: string; receipts: TaskReceipt[] } {
    const pending = this.store.pending(groupId);
    const tasks = [...pending, ...this.store.list(groupId).filter((t) => ['queued', 'running', 'waiting_input'].includes(t.state) && !pending.some((p) => p.id === t.id))].slice(0, 8);
    return { text: tasks.length ? JSON.stringify(tasks.map((t) => ({ ...this.summary(t), goal: t.goal.slice(0, 600),
      result: t.result?.slice(0, 2000), error: t.error?.slice(0, 1000),
      artifacts: this.store.artifacts(t).map(({ id, name, relativePath, size }) => ({ id, name, path: relativePath, size })),
      previews: this.publications.list(groupId, t.id) }))) : '',
      receipts: tasks.filter((t) => t.notificationVersion > t.observedVersion).map((t) => ({ id: t.id, version: t.notificationVersion })) };
  }
  summary(t: AgentTask) {
    return { id: t.id, ownerId: t.ownerId, sourceMessageId: t.sourceMessageId, goal: t.goal, state: t.state,
      revision: t.revision, effort: t.effort, result: t.result, question: t.question, error: t.error,
      spentMs: t.spentMs, expiresAt: t.expiresAt };
  }
  private tick(): void {
    if (this.stopped || !this.deps.config.enabled) return;
    for (const t of this.store.expired()) {
      if (this.store.cancel(t, t.revision, 'expired')) { this.active.get(t.id)?.abort.abort(new Error('任务到期')); this.deps.notify(t.groupId); }
    }
    if (!this.ready) { if (Date.now() >= this.nextProbe) void this.probe(); return; }
    if (!this.purging && Date.now() >= this.nextPurge) void this.purgeExpired();
    while (this.active.size < this.deps.config.concurrency) {
      const t = this.store.claim(this.deps.config.concurrency, (id) => this.deps.isEnabled(id));
      if (!t) break;
      const abort = new AbortController();
      const done = this.execute(t, abort.signal).finally(() => { this.active.delete(t.id); if (!this.stopped) this.tick(); });
      this.active.set(t.id, { abort, done });
    }
  }
  private spec(t: AgentTask): WorkerSpec {
    return { groupId: t.groupId, taskId: t.id, runId: t.runId || randomUUID(), timeoutMs: Math.max(1000, Math.min(t.budgetMs - t.spentMs, t.expiresAt - Date.now(), 7_200_000)) };
  }
  private async purgeExpired(): Promise<void> {
    this.purging = true; this.nextPurge = Date.now() + 60_000;
    try {
      await this.publications.reconcile();
      for (const t of this.store.expiredWorkspaces()) {
        if (this.stopped || this.active.has(t.id)) continue;
        await this.deps.provider.purge(this.spec(t));
        if (this.stopped) return;
        for (const a of this.store.artifacts(t)) {
          if (dirname(resolve(a.filePath)) !== resolve(this.deps.config.artifactDir)) throw new Error('产物清理路径越界');
          try { unlinkSync(a.filePath); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        }
        this.store.forgetArtifacts(t);
      }
    } catch (error) { console.warn('[Tasks] 到期回收稍后重试:', this.redact(String(error))); }
    finally { this.purging = false; }
  }
  private current(t: AgentTask): boolean {
    if (this.stopped) return false;
    const current = this.store.get(t.groupId, t.id);
    return !this.stopped && current?.state === 'running' && current.runId === t.runId;
  }
  private async execute(t: AgentTask, signal: AbortSignal): Promise<void> {
    const spec = this.spec(t);
    let process: AcpProcess | null = null;
    const client = new AcpClient({ command: ['isolated-local-worker'],
      spawn: async () => {
        signal.throwIfAborted();
        try { process = await this.deps.provider.spawn(spec, readChatPrompt('taskWorker')); }
        catch (error) { this.ready = false; this.unavailable = this.redact(String(error)); this.nextProbe = Date.now() + 30_000; throw error; }
        if (signal.aborted) { process.kill(); signal.throwIfAborted(); }
        return process;
      },
      onPermission: (request) => this.current(t) && !signal.aborted
        ? decidePermission(request, { workspaceRoot: '/workspace', execPolicy: 'allow', readOnlyPaths: ['/workspace/AGENTS.md'] })
        : { allow: false, reason: 'task run is no longer active' },
      redactLog: (line) => this.redact(line), requestTimeoutMs: 30_000 });
    let sessionId = ''; let answer = ''; let timeout = false; let eventCount = 0;
    const cancel = () => { if (sessionId) client.cancel(sessionId); client.stop(); };
    signal.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(() => { timeout = true; cancel(); }, spec.timeoutMs);
    const cleanup = async () => {
      client.stop();
      const proc = process as AcpProcess | null;
      if (proc) await Promise.race([proc.exited, Bun.sleep(4000)]);
      await this.deps.provider.cleanup(spec);
    };
    try {
      await client.start(); signal.throwIfAborted();
      let info;
      if (t.sessionId) {
        if (!client.agentCapabilities.loadSession) throw new Error('引擎不支持恢复原会话，禁止静默新建并从头重跑');
        info = await client.loadSession(t.sessionId, '/workspace', []);
      } else info = await client.newSession('/workspace', []);
      sessionId = info.sessionId;
      if (!this.store.setSession(t, sessionId)) throw new Error('任务已撤销');
      const applied: Record<string, string> = {};
      this.store.event(t.id, t.runId, 'extension_catalog', JSON.stringify((process as AcpProcess | null)?.metadata?.extensions || []));
      const model = advertisedModel(info.configOptions, this.deps.config.model, t.effort);
      if (model) { await client.setConfigOption(sessionId, 'model', model); applied.model = model; }
      const setting = thinkingSetting(client.getConfigOptions(sessionId), this.deps.config.model, t.effort);
      if (setting) {
        if (setting.current !== setting.value) await client.setConfigOption(sessionId, setting.id, setting.value);
        applied[setting.id] = setting.value;
      }
      for (const [id, wanted] of [['speed', 'standard'], ['mode', 'accept-edits']]) {
        if (client.getConfigOptions(sessionId).find((o) => o.id === id)?.options?.some((v) => v.value === wanted)) {
          await client.setConfigOption(sessionId, id, wanted); applied[id] = wanted;
        }
      }
      this.store.event(t.id, t.runId, 'configuration', JSON.stringify({ agent: client.agentInfo, requestedModel: this.deps.config.model,
        requestedEffort: t.effort, applied, current: client.getConfigOptions(sessionId).map(({ id, currentValue }) => ({ id, currentValue })) }));
      const prompt = JSON.stringify({ goal: t.goal, material: t.context, capabilities: this.deps.provider.capabilities || {}, resuming: t.spentMs > 0,
        previousResult: t.result, instruction: t.spentMs > 0 ? '先核对工作区和已有进度，不重放已经发生的外部副作用。' : '执行目标并验证，交付产物写入 output/。' });
      const reason = await client.prompt(sessionId, [{ type: 'text', text: prompt }], (update) => {
        if (!this.current(t) || signal.aborted) return;
        if (update.sessionUpdate === 'agent_message_chunk') {
          const block = update.content as { type?: string; text?: string } | undefined;
          if (block?.type === 'text') answer += block.text || '';
        }
        if (['tool_call', 'tool_call_update', 'usage_update'].includes(update.sessionUpdate) && eventCount++ < 1200) {
          this.store.event(t.id, t.runId, update.sessionUpdate, this.redact(JSON.stringify(update)));
        }
      }, spec.timeoutMs + 1000);
      signal.throwIfAborted();
      if (timeout || reason !== 'end_turn') throw new Error(`任务轮次未正常结束：${reason}${timeout ? '（计算时间预算耗尽）' : ''}`);
      this.store.event(t.id, t.runId, 'worker_report', this.redact(answer));
      const outcome = parseTaskOutcome(answer);
      await cleanup(); signal.throwIfAborted();
      if (!this.current(t)) return;
      const files = await this.deps.provider.list(spec);
      if (files.length > this.deps.config.maxArtifacts) throw new Error(`产物超过 ${this.deps.config.maxArtifacts} 个，请打包或减少文件后继续`);
      const old = new Map(this.store.artifacts(t).map((a) => [a.relativePath || a.name, a]));
      mkdirSync(this.deps.config.artifactDir, { recursive: true });
      for (const file of files) {
        if (file.size > this.deps.config.maxArtifactBytes) continue;
        const bytes = await this.deps.provider.read(spec, file.path);
        signal.throwIfAborted(); if (!this.current(t)) return;
        if (bytes.byteLength > this.deps.config.maxArtifactBytes || this.deps.guard.checkContent(Buffer.from(bytes).toString('utf8'))) continue;
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        const relativePath = file.path.replace(/^output\//, '');
        if (old.get(relativePath)?.sha256 === sha256) continue;
        const id = randomUUID(); const filePath = join(this.deps.config.artifactDir, id);
        writeFileSync(filePath, bytes, { flag: 'wx' });
        this.store.saveArtifact({ id, taskId: t.id, name: file.name, relativePath, size: bytes.byteLength, sha256, filePath });
      }
      const data = { result: this.redact(outcome.summary), question: outcome.question ? this.redact(outcome.question) : undefined };
      if (this.store.finish(t, outcome.status === 'waiting_input' ? 'waiting_input' : 'succeeded', data)) this.deps.notify(t.groupId);
    } catch (error) {
      if (!this.stopped) {
        const message = this.redact(timeout ? '计算时间预算耗尽；检查现有文件后再决定后续' : error instanceof Error ? error.message : String(error)).slice(0, 2000);
        if (this.store.finish(t, 'failed', { error: message })) this.deps.notify(t.groupId);
      }
    } finally {
      clearTimeout(timer); signal.removeEventListener('abort', cancel);
      await cleanup().catch(() => undefined);
    }
  }
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true; this.ready = false;
    if (this.timer) clearInterval(this.timer); this.timer = null;
    for (const [id, run] of this.active) {
      const row = this.deps.db.query<{ group_id: number }, [string]>('SELECT group_id FROM chat_agent_tasks WHERE id=?').get(id);
      const t = row && this.store.get(row.group_id, id);
      if (t) this.store.finish(t, 'interrupted', { error: '服务停止；保留任务和工作区，核对后显式继续' });
      run.abort.abort(new Error('服务停止'));
    }
    await Promise.allSettled([...this.active.values()].map((r) => r.done));
  }
}

export function parseTaskOutcome(answer: string): TaskOutcome {
  let value: unknown;
  const text = answer.trim();
  try { value = JSON.parse(text); } catch { /* ACP may include progress chunks before the terminal object. */ }
  // ACP concatenates progress and final message chunks without a message boundary.
  // Read only an actual terminal JSON object; never infer completion from prose.
  if (value === undefined && text.endsWith('}')) {
    let start = text.lastIndexOf('{'); let attempts = 0;
    while (start >= Math.max(0, text.length - 96_000) && attempts++ < 128) {
      try { value = JSON.parse(text.slice(start)); break; } catch { start = text.lastIndexOf('{', start - 1); }
    }
  }
  if (value === undefined) throw new Error('任务未提供有效结果协议，不能将普通进度文字标为完成');
  const result = value as TaskOutcome | null;
  if (!result || !['completed', 'waiting_input'].includes(result.status) || typeof result.summary !== 'string'
    || !result.summary.trim() || result.summary.length > 12000 || (result.status === 'waiting_input' && (typeof result.question !== 'string' || !result.question.trim() || result.question.length > 2000))) {
    throw new Error('任务结果协议字段无效');
  }
  return { status: result.status, summary: result.summary, ...(result.status === 'waiting_input' ? { question: result.question } : {}) };
}
