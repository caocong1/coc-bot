import { createHash, randomUUID } from 'crypto';
import { mkdirSync, writeFileSync, unlinkSync } from 'fs';
import { join, dirname, resolve } from 'path';
import type { Database } from 'bun:sqlite';
import { AcpClient, type AcpProcess } from '../acp/AcpClient';
import { decidePermission } from '../acp/PermissionPolicy';
import { advertisedModel, thinkingSetting } from '../acp/ModelConfig';
import type { ChatStore } from '../ChatStore';
import { readChatPrompt } from '../ChatPrompts';
import { loadCodexModel } from '../CodexClient';
import type { EgressGuard } from '../EgressGuard';
import type { HarnessConfig } from './HarnessConfig';
import { harnessMcp, type TaskWorkerProvider } from './LocalWorkerClient';
import { TaskInputs } from './TaskInputs';
import { taskControl, taskToolDefinitions } from './TaskControl';
import { ApprovedMcp, type ApprovedServer } from './ApprovedMcp';
import { TaskStore } from './TaskStore';
import { TaskPublications } from './TaskPublications';
import type { AgentTask, TaskOutcome, TaskReceipt, WorkerSpec } from './TaskTypes';
import { COMPLETION_ROUNDS, createCompletionJudge, evidenceFingerprint, type CompletionEvidence, type CompletionJudge } from './TaskCompletion';
import { HarnessError } from './HarnessError';
import { ToolEffects } from './ToolEffects';
import { taskEvidence } from './TaskEvidence';

export interface SupervisorDeps {
  config: HarnessConfig; db: Database; chat: ChatStore; guard: EgressGuard; provider: TaskWorkerProvider;
  isEnabled(groupId: number): boolean; isAdmin(groupId: number, userId: number): boolean; notify(groupId: number): void;
  inputs?: TaskInputs;
  completionJudge?: CompletionJudge;
}
export class TaskSupervisor {
  readonly store: TaskStore;
  readonly publications: TaskPublications;
  readonly inputs: TaskInputs;
  readonly effects: ToolEffects;
  readonly externalTools = new ApprovedMcp();
  ready = false;
  unavailable = '后台任务尚未启动';
  private stopped = true;
  private timer: ReturnType<typeof setInterval> | null = null;
  private probing: Promise<void> | null = null;
  private nextProbe = 0;
  private nextPurge = 0;
  private purging = false;
  private active = new Map<string, { abort: AbortController; done: Promise<void> }>();
  private configurations = new Map<string, { client: AcpClient; sessionId: string; model: string; effort: string }>();
  private catalogs = new Map<string, ApprovedServer[]>();
  private retryTickAt = 0;
  private nextSchedulerLog = 0;
  private settlements = new Map<string, AgentTask>();
  private readonly secrets = Object.entries(process.env).filter(([k, v]) => /KEY|TOKEN|SECRET|PASSWORD|COOKIE/i.test(k) && v && v.length >= 8).map(([, v]) => v!);
  constructor(readonly deps: SupervisorDeps) {
    this.store = new TaskStore(deps.db);
    this.effects = new ToolEffects(deps.db);
    this.inputs = deps.inputs || new TaskInputs(deps.db);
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
        await this.deps.provider.probe();
        if (!this.deps.completionJudge && (!this.deps.provider.capabilities?.codex || !this.deps.provider.capabilities.completionJudge)) throw new Error('独立完成验证未就绪：需要新版 Worker 和已配置的 GPT 通道');
        this.ready = !this.stopped; this.unavailable = '';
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
    if (!original || original.recalled || original.isSelf || original.userId !== t.ownerId) throw new Error('原委托来源已撤销，不能恢复其权限');
    if (requireNew && (sourceId === t.sourceMessageId || (original && source.id <= original.id))) throw new Error('控制任务需要委托之后的新消息，不能复用旧委托');
    if (original && source.id < original.id) throw new Error('授权消息早于此任务');
    if (requireNew) {
      const latest = this.store.journal.instructions(t).filter((entry) => entry.kind === 'user' && entry.sourceId)
        .map((entry) => this.deps.chat.findMessage(groupId, entry.sourceId!)).filter((entry) => entry !== null).reduce((n, entry) => Math.max(n, entry!.id), original.id);
      if (source.id <= latest) throw new Error('控制任务需要上次补充之后的新原话，不能重用已经消费的授权消息');
    }
    return t;
  }
  create(groupId: number, sourceId: string, requestKey: string, goal: string, context: string, effort: AgentTask['effort'], options: { engine?: 'swe' | 'codex'; inputIds?: string[] } = {}): AgentTask {
    if (!this.ready || this.stopped) throw new Error(this.unavailable || '后台任务正在停止');
    if (!this.deps.isEnabled(groupId)) throw new Error('本群未启用聊天任务');
    const source = this.source(groupId, sourceId);
    if (options.engine === 'codex' && !this.deps.provider.capabilities?.codex) throw new Error('Codex 隔离引擎尚未就绪');
    const selected = this.inputs.select(groupId, options.inputIds || []);
    const blocked = this.deps.guard.checkContent(source.content + '\n' + goal + '\n' + context);
    if (blocked) throw new Error(blocked);
    const task = this.store.create({ groupId, ownerId: source.userId, sourceMessageId: sourceId,
      requestKey, goal, context: JSON.stringify({ source: source.content, context, ...(selected.length ? { inputIds: selected.map((i) => i.id) } : {}) }), effort, engine: options.engine || 'swe',
      budgetMs: this.deps.config.runBudgetMs, expiresAt: Date.now() + this.deps.config.retentionMs, tokenBudget: this.deps.config.tokenBudget || 1000000 }, this.deps.config.maxPending);
    this.tick();
    return task;
  }
  continue(groupId: number, id: string, sourceId: string, revision: number, input: string, inputIds: string[] = []): AgentTask {
    const t = this.controlled(groupId, id, sourceId);
    if (!this.ready || this.stopped) throw new Error(this.unavailable || '后台任务正在停止');
    if (!this.deps.isEnabled(groupId)) throw new Error('本群未启用聊天任务');
    if (this.active.has(t.id)) throw new Error('旧运行进程仍在回收，结束后才能继续原会话');
    const source = this.source(groupId, sourceId);
    const blocked = this.deps.guard.checkContent(source.content + '\n' + input);
    if (blocked) throw new Error(blocked);
    const selected = this.inputs.select(groupId, inputIds);
    const context = `${t.context}\n${JSON.stringify({ sourceMessageId: sourceId, userId: source.userId, original: source.content, input, ...(selected.length ? { inputIds: selected.map((i) => i.id) } : {}) })}`;
    const updated = this.store.resume(t, revision, context, { kind: 'user', sourceId, userId: source.userId,
      content: JSON.stringify({ original: source.content, input, ...(selected.length ? { inputIds: selected.map((i) => i.id) } : {}) }) });
    this.store.event(t.id, null, 'control_message', JSON.stringify({ action: 'continue', sourceId, userId: source.userId }));
    this.tick();
    return updated;
  }
  async steer(groupId: number, id: string, sourceId: string, revision: number, input: string): Promise<AgentTask> {
    const t = this.controlled(groupId, id, sourceId);
    if (t.state !== 'running' || t.revision !== revision || !this.ready || this.stopped || !this.deps.isEnabled(groupId)) throw new Error('任务状态已改变，请重新查询');
    const source = this.source(groupId, sourceId);
    const blocked = this.deps.guard.checkContent(source.content + '\n' + input); if (blocked) throw new Error(blocked);
    const run = this.active.get(t.id); if (!run) throw new Error('旧运行不在此服务中');
    if (!this.store.finish(t, 'interrupted', { error: '用户补充要求：先回收旧进程，再恢复同一会话核对进度' })) throw new Error('任务已改变');
    run.abort.abort(new Error('用户调整任务'));
    await run.done;
    if (this.stopped || !this.deps.isEnabled(groupId)) throw new Error('等待回收期间权限已撤销');
    return this.continue(groupId, id, sourceId, this.store.get(groupId, id)!.revision, input);
  }
  cancel(groupId: number, id: string, sourceId: string, revision: number): void {
    const t = this.controlled(groupId, id, sourceId);
    if (!this.store.cancel(t, revision)) throw new Error('任务状态或修订已改变，请重新查询');
    this.store.event(t.id, t.runId, 'control_message', JSON.stringify({ action: 'cancel', sourceId }));
    this.active.get(t.id)?.abort.abort(new Error('用户取消任务'));
    this.cancelChildren(t);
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
    const verification = this.deps.db.query<{ payload: string }, [string, string | null]>("SELECT payload FROM chat_agent_events WHERE task_id=? AND run_id=? AND kind='verification_result' ORDER BY id DESC LIMIT 1").get(t.id, t.runId);
    return { id: t.id, ownerId: t.ownerId, sourceMessageId: t.sourceMessageId, goal: t.goal, state: t.state,
      revision: t.revision, effort: t.effort, result: t.result, question: t.question, error: t.error,
      reclaiming: t.state !== 'running' && this.active.has(t.id),
      verification: verification ? JSON.parse(verification.payload) : null,
      spentMs: t.spentMs, expiresAt: t.expiresAt, engine: t.engine || 'swe', parentId: t.parentId || null,
      tokensUsed: t.tokensUsed || 0, tokenBudget: t.tokenBudget || 1000000, usageSource: 'provider token counts; cached tokens included; currency cost is unknown' };
  }
  private cancelChildren(t: AgentTask): void {
    for (const child of this.store.children(t)) {
      if (this.store.cancel(child, child.revision)) this.active.get(child.id)?.abort.abort(new Error('主任务已停止'));
    }
  }
  cancelChild(parent: AgentTask, child: AgentTask): void {
    if (!this.current(parent) || child.parentId !== parent.id || child.groupId !== parent.groupId) throw new Error('无权取消此子任务');
    if (this.store.cancel(child, child.revision)) this.active.get(child.id)?.abort.abort(new Error('父任务取消子任务'));
  }
  continueChild(parent: AgentTask, child: AgentTask, input: string): AgentTask {
    if (!this.current(parent) || child.parentId !== parent.id || child.groupId !== parent.groupId || this.active.has(child.id)) throw new Error('子任务不属于当前主任务，或旧进程尚未回收');
    const blocked = this.deps.guard.checkContent(input); if (blocked) throw new Error(blocked);
    const context = child.context + '\n' + JSON.stringify({ parentInput: input });
    const updated = this.store.resume(child, child.revision, context, { kind: 'parent', content: input });
    this.tick(); return updated;
  }
  async changeEffort(t: AgentTask, effort: AgentTask['effort']): Promise<unknown> {
    const run = this.configurations.get(t.id);
    if (!run || !this.current(t)) throw new Error('任务配置已失效');
    const setting = thinkingSetting(run.client.getConfigOptions(run.sessionId), run.model, effort);
    if (!setting) throw new Error('引擎未提供可切换的思考档位');
    await run.client.setConfigOption(run.sessionId, setting.id, setting.value);
    run.effort = setting.level;
    this.store.event(t.id, t.runId, 'effort_changed', JSON.stringify({ requested: effort, actual: setting.level, option: setting.id, value: setting.value }));
    return { requested: effort, actual: setting.level };
  }
  createChild(parent: AgentTask, key: string, goal: string, context: string, effort: AgentTask['effort'], engine: 'swe' | 'codex'): AgentTask {
    if (!this.current(parent) || parent.parentId) throw new Error('只有运行中的主任务可以创建独立子任务，子任务不能递归扩散');
    if (this.store.children(parent).length >= 4 && !this.store.children(parent).some((t) => t.requestKey === `child:${parent.id}:${key}`)) throw new Error('每个主任务最多 4 个独立子任务');
    if (engine === 'codex' && !this.deps.provider.capabilities?.codex) throw new Error('Codex 引擎未就绪');
    const blocked = this.deps.guard.checkContent(goal + '\n' + context); if (blocked) throw new Error(blocked);
    const child = this.store.create({ groupId: parent.groupId, ownerId: parent.ownerId, sourceMessageId: parent.sourceMessageId,
      requestKey: `child:${parent.id}:${key}`, goal, context: JSON.stringify({ parentId: parent.id, context }), effort, engine,
      parentId: parent.id, rootId: parent.rootId || parent.id, expiresAt: parent.expiresAt, tokenBudget: parent.tokenBudget || 1000000,
      budgetMs: Math.max(1000, Math.min(parent.budgetMs, 600000)) }, this.deps.config.maxPending);
    this.tick(); return child;
  }
  private tick(): void {
    if (this.stopped || Date.now() < this.retryTickAt) return;
    try {
      for (const [id, task] of this.settlements) {
        const changed = this.store.finish(task, 'interrupted', { error: '任务调度中断；先核对已有进度和外部回执，再用新原话继续' });
        this.settlements.delete(id); if (changed && !task.parentId) this.deps.notify(task.groupId);
      }
      this.tickOnce();
    } catch (error) {
      this.retryTickAt = Date.now() + 1000;
      const code = (error as { code?: string; errno?: number })?.code;
      const errno = (error as { errno?: number })?.errno;
      const busy = code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED' || errno === 5 || errno === 6;
      if (!busy) { this.ready = false; this.unavailable = '后台任务调度暂不可用，已保留任务和工作区'; this.nextProbe = Date.now() + 30000; }
      if (Date.now() >= this.nextSchedulerLog) {
        this.nextSchedulerLog = Date.now() + 30000;
        console.warn(busy ? '[Tasks] SQLite 暂忙，1秒后重试调度；未领取或重放任务' : '[Tasks] 调度失败已隔离，保留任务等待重新探测');
      }
    }
  }
  private tickOnce(): void {
    if (this.stopped || !this.deps.config.enabled) return;
    for (const t of this.store.expired()) {
      if (this.store.cancel(t, t.revision, 'expired')) { this.active.get(t.id)?.abort.abort(new Error('任务到期')); this.deps.notify(t.groupId); }
    }
    for (const item of this.active.keys()) {
      const row = this.deps.db.query<{ group_id: number }, [string]>('SELECT group_id FROM chat_agent_tasks WHERE id=?').get(item);
      const t = row && this.store.get(row.group_id, item);
      if (t?.state === 'running' && !this.current(t)) {
        this.store.cancel(t, t.revision); this.active.get(item)?.abort.abort(new Error('群权限、委托来源或期限已撤销')); continue;
      }
      if (!t || t.parentId) continue;
      const elapsed = this.store.tree(t).reduce((sum, x) => sum + x.spentMs + (x.state === 'running' ? Date.now() - (x.startedAt || Date.now()) : 0), 0);
      if (elapsed >= t.budgetMs) { this.active.get(t.id)?.abort.abort(new Error('主任务及子任务共享计算时间预算耗尽')); this.cancelChildren(t); }
    }
    if (!this.ready) { if (Date.now() >= this.nextProbe) void this.probe(); return; }
    if (!this.purging && Date.now() >= this.nextPurge) void this.purgeExpired();
    while (this.active.size < this.deps.config.concurrency + 2) {
      const t = this.store.claim(this.deps.config.concurrency, (id) => this.deps.isEnabled(id));
      if (!t) break;
      const abort = new AbortController();
      const done = this.execute(t, abort.signal).catch(() => {
        // A failed DB settlement must not become an unhandled rejection that kills QQ/HTTP.
        this.settlements.set(t.id, t);
      }).finally(() => { this.active.delete(t.id); if (!this.stopped) this.tick(); });
      this.active.set(t.id, { abort, done });
    }
  }
  private spec(t: AgentTask): WorkerSpec {
    const elapsed = t.state === 'running' ? Math.max(0, Date.now() - (t.startedAt || Date.now())) : 0;
    return { groupId: t.groupId, taskId: t.id, runId: t.runId || randomUUID(), engine: t.engine || 'swe', timeoutMs: Math.max(1000, Math.min(t.budgetMs - t.spentMs - elapsed, t.expiresAt - Date.now(), 7_200_000)) };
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
        this.inputs.forget(t.id);
        this.effects.forget(t.id);
      }
    } catch (error) { console.warn('[Tasks] 到期回收稍后重试:', this.redact(String(error))); }
    finally { this.purging = false; }
  }
  private current(t: AgentTask): boolean {
    if (this.stopped) return false;
    const current = this.store.get(t.groupId, t.id);
    const source = this.deps.chat.findMessage(t.groupId, t.sourceMessageId);
    return !this.stopped && current?.state === 'running' && current.runId === t.runId && this.deps.isEnabled(t.groupId)
      && current.expiresAt > Date.now() && !!source && !source.recalled && !source.isSelf && source.userId === t.ownerId
      && !this.deps.chat.getMember(t.groupId, source.userId)?.isBot;
  }
  assertActive(t: AgentTask): void {
    if (!this.current(t)) throw new HarnessError('AUTHORITY_REVOKED', 'policy', '此运行的权限已撤销；不能继续调用工具');
  }
  private async execute(t: AgentTask, signal: AbortSignal): Promise<void> {
    try {
    let feedback = ''; let last = ''; let stagnant = 0;
    for (let round = 0; round < COMPLETION_ROUNDS; round++) {
      const current = this.store.get(t.groupId, t.id);
      if (!current || !this.current(t) || signal.aborted) {
        if (current?.state === 'running' && current.runId === t.runId) {
          if (signal.aborted) this.store.finish(current, 'failed', { error: this.redact(String(signal.reason || '运行已停止')) });
          else this.store.cancel(current, current.revision);
          this.cancelChildren(current); if (!current.parentId) this.deps.notify(current.groupId);
        }
        return;
      }
      const repair = await this.executeRound(current, signal, round, feedback);
      if (!repair) return;
      stagnant = repair.fingerprint === last ? stagnant + 1 : 0; last = repair.fingerprint;
      if (stagnant >= 1 || round === COMPLETION_ROUNDS - 1) {
        if (this.store.finish(t, 'failed', { error: `独立验证未通过${stagnant ? '，没有新增可验证进展' : '，已达到本次返工轮次上限'}：${repair.reason}` }) && !t.parentId) this.deps.notify(t.groupId);
        return;
      }
      feedback = repair.reason;
      this.store.event(t.id, t.runId, 'verification_repair', JSON.stringify({ nextRound: round + 1, reason: feedback }));
    }
    } finally { if (t.runId) this.catalogs.delete(t.runId); }
  }
  private async executeRound(t: AgentTask, outerSignal: AbortSignal, round: number, feedback: string): Promise<{ reason: string; fingerprint: string } | null> {
    const runAbort = new AbortController();
    const signal = AbortSignal.any([outerSignal, runAbort.signal]);
    const controlCalls = new Set<Promise<unknown>>();
    const spec = this.spec(t);
    let sweRequest = 0; let codexRequest = 0;
    let catalog: ApprovedServer[] = [];
    let process: AcpProcess | null = null;
    const client = new AcpClient({ command: ['isolated-local-worker'],
      spawn: async () => {
        signal.throwIfAborted();
        try { process = await this.deps.provider.spawn(spec, readChatPrompt('taskWorker'), {
          request: (request) => {
            if (!this.current(t) || signal.aborted) throw new Error('任务运行权限已撤销');
            const work = taskControl(this, t, spec, request, signal, catalog); controlCalls.add(work);
            void work.then(() => controlCalls.delete(work), () => controlCalls.delete(work)); return work;
          },
          audit: (event) => { if (this.current(t)) {
            if (event.kind === 'model_request_start' && event.engine === 'windsurf' && String(event.path).endsWith('/GetChatMessage')) sweRequest++;
            if (event.kind === 'model_request_start' && event.engine === 'codex' && event.path === 'responses') codexRequest++;
            this.store.event(t.id, t.runId, 'transport_audit', this.redact(JSON.stringify(event)));
          } },
        }); }
        catch (error) { this.ready = false; this.unavailable = this.redact(String(error)); this.nextProbe = Date.now() + 30_000; throw error; }
        if (signal.aborted) { process.kill(); signal.throwIfAborted(); }
        return process;
      },
      onPermission: (request) => this.current(t) && !signal.aborted
        ? decidePermission(request, { workspaceRoot: '/workspace', execPolicy: 'allow', readOnlyPaths: ['/workspace/AGENTS.md'], mcpServerName: 'harness', isolatedNetwork: true })
        : { allow: false, reason: 'task run is no longer active' },
      redactLog: (line) => this.redact(line), requestTimeoutMs: 30_000 });
    let sessionId = ''; let answer = ''; let timeout = false; let eventCount = 0;
    const judgeAbort = new AbortController();
    const cancel = () => { if (sessionId) client.cancel(sessionId); client.stop(); };
    signal.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(() => { timeout = true; runAbort.abort(new Error('共享时间预算耗尽')); judgeAbort.abort(new Error('共享时间预算耗尽')); }, spec.timeoutMs);
    let cleanupWork: Promise<void> | null = null;
    const cleanup = (): Promise<void> => cleanupWork ||= (async () => {
      client.stop();
      const proc = process as AcpProcess | null;
      if (proc) await Promise.race([proc.exited, Bun.sleep(4000)]);
      await this.deps.provider.cleanup(spec);
      await Promise.allSettled([...controlCalls]);
    })().catch((error) => { cleanupWork = null; throw error; });
    try {
      catalog = this.catalogs.get(t.runId!) || this.externalTools.servers(t.groupId);
      this.catalogs.set(t.runId!, catalog);
      const selected = [...new Set(t.context.split('\n').flatMap((line) => { try { const ids = JSON.parse(line).inputIds; return Array.isArray(ids) ? ids as string[] : []; } catch { return []; } }))];
      const inputs = await this.inputs.stage(t.groupId, selected, spec, this.deps.provider);
      if (inputs.length) this.store.event(t.id, t.runId, 'inputs_imported', JSON.stringify(inputs));
      await client.start(); signal.throwIfAborted();
      let info;
      if (t.sessionId) {
        if (!client.agentCapabilities.loadSession) throw new Error('引擎不支持恢复原会话，禁止静默新建并从头重跑');
        info = await client.loadSession(t.sessionId, '/workspace', [harnessMcp()]);
      } else info = await client.newSession('/workspace', [harnessMcp()]);
      sessionId = info.sessionId;
      if (!this.store.setSession(t, sessionId)) throw new Error('任务已撤销');
      const applied: Record<string, string> = {};
      this.store.event(t.id, t.runId, 'extension_catalog', JSON.stringify((process as AcpProcess | null)?.metadata?.extensions || []));
      const requestedModel = t.engine === 'codex' ? loadCodexModel() : this.deps.config.model;
      const model = advertisedModel(info.configOptions, requestedModel, t.effort);
      if (model) { await client.setConfigOption(sessionId, 'model', model); applied.model = model; }
      const setting = thinkingSetting(client.getConfigOptions(sessionId), requestedModel, t.effort);
      if (setting) {
        if (setting.current !== setting.value) await client.setConfigOption(sessionId, setting.id, setting.value);
        applied[setting.id] = setting.value;
      }
      for (const [id, wanted] of [['speed', 'standard'], ['mode', 'accept-edits']]) {
        if (client.getConfigOptions(sessionId).find((o) => o.id === id)?.options?.some((v) => v.value === wanted)) {
          await client.setConfigOption(sessionId, id, wanted); applied[id] = wanted;
        }
      }
      this.store.event(t.id, t.runId, 'configuration', JSON.stringify({ agent: client.agentInfo, requestedModel,
        requestedEffort: t.effort, applied, current: client.getConfigOptions(sessionId).map(({ id, currentValue }) => ({ id, currentValue })) }));
      this.configurations.set(t.id, { client, sessionId, model: requestedModel, effort: setting?.level || t.effort });
      const root = t.parentId ? this.store.get(t.groupId, t.rootId || t.parentId) : null;
      const instructions = { own: this.store.journal.instructions(t), inherited: root ? { goal: root.goal, instructions: this.store.journal.instructions(root) } : null };
      const prompt = JSON.stringify({ goal: t.goal, instructions, capabilities: this.deps.provider.capabilities || {}, resuming: !!t.sessionId,
        inputs, subtask: !!t.parentId,
        previousResult: t.result, ...(feedback ? { verificationFeedback: feedback, instruction: '独立验证尚未通过。先核对已有文件和证据，修复具体缺项并重新验证；不重放已发生的外部副作用。' }
          : { instruction: t.sessionId ? '先核对工作区和已有进度，不重放已经发生的外部副作用。' : '执行目标并验证，交付产物写入 output/。' }) });
      const snapshot = this.store.journal.record(t, 'worker_context', this.redact(JSON.stringify({ rules: readChatPrompt('taskWorker'), prompt,
        sessionId, round, engine: t.engine, configuration: applied, extensions: (process as AcpProcess | null)?.metadata?.extensions || [],
        tools: taskToolDefinitions(this, t, catalog) })));
      this.store.event(t.id, t.runId, 'context_snapshot', JSON.stringify(snapshot));
      const checkTokens = (used: number) => {
        if (used >= (t.tokenBudget || 1000000)) {
          const rootTask = this.store.get(t.groupId, t.rootId || t.id) || t;
          this.active.get(rootTask.id)?.abort.abort(new Error('共享 token 预算已用完')); this.cancelChildren(rootTask);
        }
      };
      const reason = await client.prompt(sessionId, [{ type: 'text', text: prompt }], (update) => {
        if (!this.current(t) || signal.aborted) return;
        if (update.sessionUpdate === 'agent_message_chunk') {
          const block = update.content as { type?: string; text?: string } | undefined;
          if (block?.type === 'text') answer += block.text || '';
        }
        if (['tool_call', 'tool_call_update', 'usage_update', 'worker_error'].includes(update.sessionUpdate) && eventCount++ < 1200) {
          this.store.event(t.id, t.runId, update.sessionUpdate, this.redact(JSON.stringify(update)));
        }
        if (update.sessionUpdate === 'usage_update') {
          const usage = update.usage as { total?: { totalTokens?: number }; totalTokens?: number; last?: { inputTokens: number; outputTokens: number; cachedInputTokens: number } } | undefined;
          const meta = update._meta as Record<string, unknown> | undefined;
          const input = meta?.['cognition.ai/inputTokens'], output = meta?.['cognition.ai/outputTokens'];
          if (Number.isSafeInteger(input) && Number.isSafeInteger(output) && (input as number) >= 0 && (output as number) >= 0) {
            checkTokens(this.store.recordUsage(t, `swe:${round}:${sweRequest}`, requestedModel,
              this.configurations.get(t.id)?.effort || t.effort, input as number, output as number, Number(meta?.['cognition.ai/cachedReadTokens']) || 0));
          }
          if (usage?.last) checkTokens(this.store.recordUsage(t, `codex:${round}:${codexRequest}`, requestedModel, this.configurations.get(t.id)?.effort || t.effort,
            usage.last.inputTokens, usage.last.outputTokens, usage.last.cachedInputTokens));
        }
      }, spec.timeoutMs + 1000);
      signal.throwIfAborted();
      if (timeout || reason !== 'end_turn') throw new Error(`任务轮次未正常结束：${reason}${timeout ? '（计算时间预算耗尽）' : ''}`);
      this.store.event(t.id, t.runId, 'worker_report', this.redact(answer));
      const outcome = parseTaskOutcome(answer);
      if (this.store.children(t).some((x) => ['queued', 'running'].includes(x.state))) throw new Error('仍有子任务运行；主任务必须先收集结果，不能提前声明完成');
      await cleanup(); signal.throwIfAborted();
      if (!this.current(t)) return null;
      const files = await this.deps.provider.list(spec);
      if (files.length > this.deps.config.maxArtifacts) throw new Error(`产物超过 ${this.deps.config.maxArtifacts} 个，请打包或减少文件后继续`);
      const old = new Map(this.store.artifacts(t).map((a) => [a.relativePath || a.name, a]));
      const evidence: CompletionEvidence[] = taskEvidence(this.store, t);
      let textBudget = 24000;
      mkdirSync(this.deps.config.artifactDir, { recursive: true });
      for (const file of files) {
        if (file.size > this.deps.config.maxArtifactBytes) throw new Error(`产物 ${file.name} 超过单文件限制`);
        const bytes = await this.deps.provider.read(spec, file.path);
        signal.throwIfAborted(); if (!this.current(t)) return null;
        if (bytes.byteLength !== file.size || bytes.byteLength > this.deps.config.maxArtifactBytes || this.deps.guard.checkContent(Buffer.from(bytes).toString('utf8'))) throw new Error(`产物 ${file.name} 内容、大小或出站检查未通过`);
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        const relativePath = file.path.replace(/^output\//, '');
        const sample = Buffer.from(bytes.subarray(0, Math.min(12000, textBudget * 3))).toString('utf8');
        const text = sample.includes('\0') ? '' : this.redact(sample).slice(0, Math.min(6000, textBudget)); textBudget -= text.length;
        evidence.push({ id: `artifact:${relativePath}`, kind: 'artifact', data: { path: relativePath, size: bytes.byteLength, sha256, text, truncated: Buffer.byteLength(text) < bytes.byteLength } });
        if (old.get(relativePath)?.sha256 === sha256) continue;
        const id = randomUUID(); const filePath = join(this.deps.config.artifactDir, id);
        writeFileSync(filePath, bytes, { flag: 'wx' });
        this.store.saveArtifact({ id, taskId: t.id, name: file.name, relativePath, size: bytes.byteLength, sha256, filePath });
      }
      if (outcome.status === 'completed') {
        const request = { goal: t.goal, instructions, evidence };
        const judgeSnapshot = this.store.journal.record(t, 'completion_input', this.redact(JSON.stringify(request)));
        this.store.event(t.id, t.runId, 'verification_started', JSON.stringify({ round, ...judgeSnapshot }));
        const judge = this.deps.completionJudge || createCompletionJudge(this.deps.provider, t.groupId, (s) => this.redact(s));
        const verdict = await judge(request, AbortSignal.any([signal, judgeAbort.signal]), this.spec(t).timeoutMs,
          (key, input, output, cached) => checkTokens(this.store.recordUsage(t, key, loadCodexModel(), 'medium', input, output, cached)));
        signal.throwIfAborted(); if (timeout) throw new Error('独立验证期间预算耗尽');
        if (!this.current(t)) return null;
        this.store.event(t.id, t.runId, 'verification_result', this.redact(JSON.stringify({ round, ...verdict })));
        if (verdict.verdict === 'impossible') throw new Error('独立验证确认无法完成：' + verdict.reason);
        if (verdict.verdict !== 'met') return { reason: this.redact(verdict.reason), fingerprint: evidenceFingerprint(evidence) };
      }
      const data = { result: this.redact(outcome.summary), question: outcome.question ? this.redact(outcome.question) : undefined };
      if (this.store.finish(t, outcome.status === 'waiting_input' ? 'waiting_input' : 'succeeded', data) && !t.parentId) this.deps.notify(t.groupId);
    } catch (error) {
      if (!this.stopped) {
        const failure = signal.aborted ? signal.reason : error;
        const message = this.redact(timeout ? '计算时间预算耗尽；检查现有文件后再决定后续' : failure instanceof Error ? failure.message : String(failure)).slice(0, 2000);
        if (this.store.finish(t, 'failed', { error: message }) && !t.parentId) this.deps.notify(t.groupId);
      }
    } finally {
      this.configurations.delete(t.id);
      clearTimeout(timer); signal.removeEventListener('abort', cancel);
      try {
      const state = this.store.get(t.groupId, t.id)?.state;
      if (state === 'interrupted') {
        for (const child of this.store.children(t)) if (child.state === 'queued') this.store.interruptQueued(child, '主任务中断，待主任务核对新约束后显式继续');
        for (const child of this.store.children(t)) if (child.state === 'running') {
          this.store.finish(child, 'interrupted', { error: '主任务中断，保留检查点，等待主任务核对后继续' });
          this.active.get(child.id)?.abort.abort(new Error('主任务中断'));
        }
      } else if (state === 'waiting_input') {
        for (const child of this.store.children(t)) if (child.state === 'queued') this.store.interruptQueued(child, '主任务等待输入，子任务也停止领取');
        for (const child of this.store.children(t)) if (child.state === 'running') {
          this.store.finish(child, 'interrupted', { error: '主任务等待用户输入，停止消耗并保留检查点' });
          this.active.get(child.id)?.abort.abort(new Error('主任务等待输入'));
        }
      } else this.cancelChildren(t);
      } finally { await cleanup().catch(() => undefined); }
    }
    return null;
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
