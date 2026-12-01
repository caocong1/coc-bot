import { randomUUID, createHash } from 'crypto';
import type { Database } from 'bun:sqlite';
import { AcpClient, type AcpPermissionRequest, type PermissionDecision } from '../acp/AcpClient';
import type { TaskWorkerProvider, WorkerControl } from './LocalWorkerClient';
import type { WorkerSpec } from './TaskTypes';
import { runtimeFailure, type RuntimeDiagnostic } from '../RuntimeMemory';
import { assertPromptBudget, CHAT_BOOTSTRAP_MAX_BYTES, CHAT_REVIEW_MAX_BYTES } from '../ChatPrompts';

export async function disposeReplyReviewWorker(provider: TaskWorkerProvider, spec: WorkerSpec): Promise<void> {
  await provider.cleanup(spec).catch((error) => console.warn(`[Chat:${spec.groupId}] reply_review cleanup:`, error instanceof Error ? error.message : String(error)));
  for (let attempt = 0; ; attempt++) {
    try { await provider.purge(spec); return; }
    catch (error) {
      // 明确的工作区退出锁竞争才重试；断网、配置和权限错误不会拖长成五次35秒等待。
      if (attempt >= 4 || !(error instanceof Error) || !error.message.includes('WORKSPACE_BUSY')) {
        console.warn(`[Chat:${spec.groupId}] reply_review purge failed:`, error instanceof Error ? error.message : String(error));
        return;
      }
      await Bun.sleep(250 * 2 ** attempt);
    }
  }
}

/** One persistent isolated workspace/process per group, separate from task workers. */
export class IsolatedChatWorkers {
  private live = new Map<number, { client: AcpClient; spec: WorkerSpec; expires: number; rulesHash: string }>();
  private starting = new Map<number, Promise<AcpClient>>();
  private epochs = new Map<number, number>();
  private closed = false;
  constructor(private db: Database, private provider: TaskWorkerProvider, private model: string, private onLost: (groupId: number) => void,
    private onDiagnostic?: (groupId: number, event: RuntimeDiagnostic) => void) {
    db.exec('CREATE TABLE IF NOT EXISTS chat_agent_chat_workers (group_id INTEGER PRIMARY KEY, task_id TEXT NOT NULL)');
  }
  peek(groupId: number): AcpClient | undefined { const row = this.live.get(groupId); return row?.client.alive ? row.client : undefined; }
  async ensure(groupId: number, rules: string, onPermission: (r: AcpPermissionRequest) => PermissionDecision, control: WorkerControl): Promise<AcpClient> {
    assertPromptBudget('隔离群聊常驻规则', rules, CHAT_BOOTSTRAP_MAX_BYTES);
    if (this.closed) throw new Error('隔离聊天进程池已停止');
    const row = this.live.get(groupId);
    const rulesHash = createHash('sha256').update(rules).digest('hex');
    // Renew at a turn boundary, leaving at least a full chat turn in the lease.
    if (row?.client.alive && row.expires > Date.now() + 600000) {
      if (row.rulesHash !== rulesHash) {
        if (!this.provider.updateRules) throw new Error('当前 Worker 不支持安全更新规则');
        await this.provider.updateRules(row.spec, rules); row.rulesHash = rulesHash;
      }
      if (this.closed || this.live.get(groupId) !== row) throw new Error('规则更新期间群进程已撤销');
      return row.client;
    }
    if (row) { row.client.stop(); this.live.delete(groupId); this.onLost(groupId); }
    const starting = this.starting.get(groupId); if (starting) return starting;
    const epoch = this.epochs.get(groupId) || 0;
    const promise = (async () => {
      this.db.run('INSERT OR IGNORE INTO chat_agent_chat_workers (group_id,task_id) VALUES (?,?)', [groupId, randomUUID()]);
      const workspace = this.db.query<{ task_id: string }, [number]>('SELECT task_id FROM chat_agent_chat_workers WHERE group_id=?').get(groupId)!;
      const spec: WorkerSpec = { groupId, taskId: workspace.task_id, runId: randomUUID(), timeoutMs: 7200000, role: 'chat', model: this.model };
      const client = new AcpClient({ command: ['isolated-chat-worker'], spawn: () => this.provider.spawn(spec, rules, control), onPermission,
        requestTimeoutMs: 60000, onDiagnostic: (event) => this.onDiagnostic?.(groupId, event) });
      client.onExit(() => { if (this.live.get(groupId)?.client === client) {
        this.live.delete(groupId); this.onLost(groupId);
        this.onDiagnostic?.(groupId, { code: 'agent_failed', source: 'host' });
      } });
      try { await client.start(); if (this.closed || (this.epochs.get(groupId) || 0) !== epoch) throw new Error('聊天启动期间权限已撤销'); }
      catch (error) {
        this.onDiagnostic?.(groupId, runtimeFailure(error));
        this.onDiagnostic?.(groupId, { code: 'agent_failed', source: 'host' });
        client.stop(); await this.provider.cleanup(spec).catch(() => undefined); throw error;
      }
      this.live.set(groupId, { client, spec, expires: Date.now() + spec.timeoutMs, rulesHash });
      this.onDiagnostic?.(groupId, { code: 'agent_ready', source: 'host' });
      return client;
    })().finally(() => { if (this.starting.get(groupId) === promise) this.starting.delete(groupId); });
    this.starting.set(groupId, promise); return promise;
  }
  async review(groupId: number, rules: string, timeoutMs = 190_000, signal?: AbortSignal): Promise<{ client: AcpClient; spec: WorkerSpec; dispose(): Promise<void> }> {
    assertPromptBudget('隔离复核常驻规则', rules, CHAT_REVIEW_MAX_BYTES);
    if (this.closed) throw new Error('隔离聊天进程池已停止');
    signal?.throwIfAborted();
    const spec: WorkerSpec = { groupId, taskId: randomUUID(), runId: randomUUID(), timeoutMs, role: 'review', model: this.model };
    const client = new AcpClient({ command: ['isolated-reply-review'], spawn: async () => {
      const proc = await this.provider.spawn(spec, rules);
      if (signal?.aborted || this.closed) { proc.kill(); throw signal?.reason ?? new Error('隔离聊天进程池已停止'); }
      return proc;
    },
      onPermission: () => ({ allow: false, reason: 'Review has no tools or QQ authority' }),
      onDiagnostic: (event) => this.onDiagnostic?.(groupId, { ...event,
        code: event.code === 'model_rate_limited' ? 'review_rate_limited' : event.code === 'model_unavailable' ? 'review_failed' : event.code }) });
    const cancel = () => client.stop();
    signal?.addEventListener('abort', cancel, { once: true });
    let disposing: Promise<void> | undefined;
    const dispose = () => {
      signal?.removeEventListener('abort', cancel);
      client.stop();
      // ACP进程的退出还要关闭代理/传输，runner.lock可能短暂仍在。
      return disposing ??= disposeReplyReviewWorker(this.provider, spec);
    };
    try { await client.start(); signal?.throwIfAborted(); }
    catch (error) { await dispose(); throw error; }
    return { client, spec, dispose };
  }
  stopGroup(groupId: number): void {
    this.epochs.set(groupId, (this.epochs.get(groupId) || 0) + 1); this.starting.delete(groupId);
    const row = this.live.get(groupId); if (row) { this.live.delete(groupId); row.client.stop(); this.onLost(groupId); }
  }
  stop(): void { this.closed = true; for (const id of this.live.keys()) this.stopGroup(id); }
}
