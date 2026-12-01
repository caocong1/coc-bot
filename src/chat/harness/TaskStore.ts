import { randomUUID } from 'crypto';
import type { Database } from 'bun:sqlite';
import type { AgentTask, TaskArtifact, TaskEvent, TaskReceipt, TaskState } from './TaskTypes';
import { TaskJournal, type TaskInstruction } from './TaskJournal';

type Row = Record<string, string | number | null>;
function task(row: Row): AgentTask {
  return {
    id: String(row.id), groupId: Number(row.group_id), ownerId: Number(row.owner_id), sourceMessageId: String(row.source_message_id),
    requestKey: String(row.request_key), goal: String(row.goal), context: String(row.context), state: row.state as TaskState,
    revision: Number(row.revision), effort: row.effort as AgentTask['effort'], runId: row.run_id as string | null,
    sessionId: row.session_id as string | null, startedAt: row.started_at as number | null,
    budgetMs: Number(row.budget_ms), spentMs: Number(row.spent_ms), expiresAt: Number(row.expires_at),
    createdAt: Number(row.created_at), updatedAt: Number(row.updated_at), question: row.question as string | null,
    result: row.result as string | null, error: row.error as string | null,
    notificationVersion: Number(row.notification_version), observedVersion: Number(row.observed_version),
    engine: row.engine === 'codex' ? 'codex' : 'swe', parentId: row.parent_id as string | null, rootId: String(row.root_id || row.id),
    tokenBudget: Number(row.token_budget || 1000000), tokensUsed: Number(row.tokens_used || 0),
  };
}

export class TaskStore {
  readonly journal: TaskJournal;
  constructor(readonly db: Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS chat_agent_tasks (
        id TEXT PRIMARY KEY, group_id INTEGER NOT NULL, owner_id INTEGER NOT NULL,
        source_message_id TEXT NOT NULL, request_key TEXT NOT NULL, goal TEXT NOT NULL, context TEXT NOT NULL,
        state TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0, effort TEXT NOT NULL,
        run_id TEXT, session_id TEXT, started_at INTEGER, budget_ms INTEGER NOT NULL, spent_ms INTEGER NOT NULL DEFAULT 0,
        expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        question TEXT, result TEXT, error TEXT, notification_version INTEGER NOT NULL DEFAULT 0,
        observed_version INTEGER NOT NULL DEFAULT 0, UNIQUE(group_id, request_key)
      );
      CREATE INDEX IF NOT EXISTS chat_agent_task_queue ON chat_agent_tasks(state, created_at);
      CREATE INDEX IF NOT EXISTS chat_agent_task_group ON chat_agent_tasks(group_id, updated_at);
      CREATE TABLE IF NOT EXISTS chat_agent_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, run_id TEXT, kind TEXT NOT NULL,
        payload TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS chat_agent_event_task ON chat_agent_events(task_id, id);
      CREATE TABLE IF NOT EXISTS chat_agent_artifacts (
        id TEXT PRIMARY KEY, task_id TEXT NOT NULL, name TEXT NOT NULL, size INTEGER NOT NULL,
        sha256 TEXT NOT NULL, file_path TEXT NOT NULL, created_at INTEGER NOT NULL
      );
    `);
    const columns = db.query<{ name: string }, []>('PRAGMA table_info(chat_agent_artifacts)').all();
    if (!columns.some((c) => c.name === 'relative_path')) db.exec("ALTER TABLE chat_agent_artifacts ADD COLUMN relative_path TEXT NOT NULL DEFAULT ''");
    const taskColumns = db.query<{ name: string }, []>('PRAGMA table_info(chat_agent_tasks)').all();
    for (const [name, type] of [['engine', "TEXT NOT NULL DEFAULT 'swe'"], ['parent_id', 'TEXT'], ['root_id', 'TEXT'],
      ['token_budget', 'INTEGER NOT NULL DEFAULT 1000000'], ['tokens_used', 'INTEGER NOT NULL DEFAULT 0']]) {
      if (!taskColumns.some((c) => c.name === name)) db.exec(`ALTER TABLE chat_agent_tasks ADD COLUMN ${name} ${type}`);
    }
    db.exec(`CREATE TABLE IF NOT EXISTS chat_agent_usage (
      task_id TEXT NOT NULL,run_id TEXT NOT NULL,provider_key TEXT NOT NULL,model TEXT NOT NULL,effort TEXT NOT NULL,
      input_tokens INTEGER NOT NULL,output_tokens INTEGER NOT NULL,cached_tokens INTEGER NOT NULL,
      cost_micros INTEGER,currency TEXT,created_at INTEGER NOT NULL,PRIMARY KEY(task_id,run_id,provider_key))`);
    db.exec(`CREATE TABLE IF NOT EXISTS chat_agent_run_tokens (
      task_id TEXT NOT NULL,run_id TEXT NOT NULL,base_tokens INTEGER NOT NULL,
      reported_tokens INTEGER NOT NULL DEFAULT 0,ledger_tokens INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(task_id,run_id))`);
    // Existing ledgers are a lower bound for historical spend, including old resumed Codex runs.
    db.exec(`UPDATE chat_agent_tasks SET tokens_used=MAX(tokens_used,COALESCE((SELECT SUM(input_tokens+output_tokens)
      FROM chat_agent_usage WHERE task_id=chat_agent_tasks.id),0))`);
    this.journal = new TaskJournal(db);
  }

  get(groupId: number, id: string): AgentTask | null {
    const row = this.db.query<Row, [number, string]>('SELECT * FROM chat_agent_tasks WHERE group_id=? AND id=?').get(groupId, id);
    return row ? task(row) : null;
  }
  list(groupId: number): AgentTask[] {
    return this.db.query<Row, [number]>('SELECT * FROM chat_agent_tasks WHERE group_id=? AND parent_id IS NULL ORDER BY updated_at DESC LIMIT 30').all(groupId).map(task);
  }
  controllable(groupId: number): AgentTask[] {
    return this.db.query<Row, [number]>("SELECT * FROM chat_agent_tasks WHERE group_id=? AND state IN ('queued','running','waiting_input','interrupted')").all(groupId).map(task);
  }
  create(input: Pick<AgentTask, 'groupId' | 'ownerId' | 'sourceMessageId' | 'requestKey' | 'goal' | 'context' | 'effort' | 'budgetMs' | 'expiresAt'> & Partial<Pick<AgentTask, 'engine' | 'parentId' | 'rootId' | 'tokenBudget'>>, maxPending: number): AgentTask {
    return this.db.transaction(() => {
      const previous = this.db.query<Row, [number, string]>('SELECT * FROM chat_agent_tasks WHERE group_id=? AND request_key=?').get(input.groupId, input.requestKey);
      if (previous) {
        const t = task(previous);
        if (t.ownerId !== input.ownerId || t.sourceMessageId !== input.sourceMessageId || t.goal !== input.goal || t.context !== input.context || t.effort !== input.effort
          || t.engine !== (input.engine || 'swe') || t.parentId !== (input.parentId || null)) throw new Error('request_key 已用于另一份委托，不能覆盖');
        return t;
      }
      const count = this.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM chat_agent_tasks WHERE state IN ('queued','running','waiting_input')").get()!.n;
      if (count >= maxPending) throw new Error('后台任务已达到待办上限');
      const id = randomUUID(); const now = Date.now();
      this.db.run(`INSERT INTO chat_agent_tasks (id,group_id,owner_id,source_message_id,request_key,goal,context,state,effort,budget_ms,expires_at,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,'queued',?,?,?,?,?)`,
      [id, input.groupId, input.ownerId, input.sourceMessageId, input.requestKey, input.goal, input.context, input.effort, input.budgetMs, input.expiresAt, now, now]);
      this.db.run('UPDATE chat_agent_tasks SET engine=?,parent_id=?,root_id=?,token_budget=? WHERE id=?', [input.engine || 'swe', input.parentId || null, input.rootId || id, input.tokenBudget || 1000000, id]);
      this.journal.append({ id }, { kind: input.parentId ? 'parent' : 'initial', sourceId: input.sourceMessageId, userId: input.ownerId, content: input.context }, 0);
      this.event(id, null, 'created', JSON.stringify({ sourceMessageId: input.sourceMessageId }));
      return this.get(input.groupId, id)!;
    }).immediate();
  }
  claim(concurrency: number, enabled: (groupId: number) => boolean): AgentTask | null {
    // An idle scheduler must not acquire SQLite's single writer lock every second.
    if (!this.db.query("SELECT 1 FROM chat_agent_tasks WHERE state='queued' AND expires_at>? LIMIT 1").get(Date.now())) return null;
    return this.db.transaction(() => {
      const active = this.db.query<{ group_id: number; parent_id: string | null }, []>("SELECT group_id,parent_id FROM chat_agent_tasks WHERE state='running'").all();
      const roots = active.filter((r) => !r.parent_id), children = active.filter((r) => r.parent_id);
      const groups = new Set(roots.map((r) => r.group_id));
      const candidate = this.db.query<Row, [number]>("SELECT * FROM chat_agent_tasks WHERE state='queued' AND expires_at>? ORDER BY created_at LIMIT 100").all(Date.now())
        .map(task).sort((a, b) => Number(!!b.parentId) - Number(!!a.parentId))
        .find((t) => (t.parentId ? children.length < 2 && this.get(t.groupId, t.parentId)?.state === 'running' : roots.length < concurrency && !groups.has(t.groupId)) && enabled(t.groupId));
      if (!candidate) return null;
      const runId = randomUUID(); const now = Date.now();
      this.db.run("UPDATE chat_agent_tasks SET state='running',run_id=?,started_at=?,updated_at=?,revision=revision+1 WHERE id=? AND state='queued'",
        [runId, now, now, candidate.id]);
      this.db.run('INSERT INTO chat_agent_run_tokens (task_id,run_id,base_tokens) VALUES (?,?,?)', [candidate.id, runId, candidate.tokensUsed || 0]);
      this.event(candidate.id, runId, 'run_started', '{}');
      return this.get(candidate.groupId, candidate.id)!;
    }).immediate();
  }
  setSession(t: AgentTask, sessionId: string): boolean {
    return this.db.run("UPDATE chat_agent_tasks SET session_id=? WHERE id=? AND state='running' AND run_id=?", [sessionId, t.id, t.runId]).changes === 1;
  }
  children(t: AgentTask): AgentTask[] {
    return this.db.query<Row, [string]>('SELECT * FROM chat_agent_tasks WHERE parent_id=? ORDER BY created_at').all(t.id).map(task);
  }
  tree(t: AgentTask): AgentTask[] {
    return this.db.query<Row, [string, string]>('SELECT * FROM chat_agent_tasks WHERE root_id=? OR id=?').all(t.rootId || t.id, t.rootId || t.id).map(task);
  }
  usage(t: AgentTask, cumulative: number): number {
    if (!Number.isSafeInteger(cumulative) || cumulative < 0) throw new Error('Invalid provider usage');
    this.db.transaction(() => {
      const current = this.get(t.groupId, t.id);
      if (current?.state !== 'running' || current.runId !== t.runId) return;
      this.db.run('UPDATE chat_agent_run_tokens SET reported_tokens=MAX(reported_tokens,?) WHERE task_id=? AND run_id=?', [cumulative, t.id, t.runId]);
      this.refreshTokens(t);
    }).immediate();
    return this.tree(t).reduce((n, item) => n + (item.tokensUsed || 0), 0);
  }
  private refreshTokens(t: AgentTask): void {
    this.db.run(`UPDATE chat_agent_tasks SET tokens_used=MAX(tokens_used,COALESCE((SELECT base_tokens+MAX(reported_tokens,ledger_tokens)
      FROM chat_agent_run_tokens WHERE task_id=? AND run_id=?),tokens_used)) WHERE id=? AND run_id=? AND state='running'`, [t.id, t.runId, t.id, t.runId]);
  }
  recordUsage(t: AgentTask, key: string, model: string, effort: string, input: number, output: number, cached: number): number {
    if (![input, output, cached].every((v) => Number.isSafeInteger(v) && v >= 0 && v <= 100000000) || cached > input) return this.usage(t, 0);
    return this.db.transaction(() => {
    const current = this.get(t.groupId, t.id);
    if (current?.state !== 'running' || current.runId !== t.runId) return this.tree(t).reduce((n, x) => n + (x.tokensUsed || 0), 0);
    this.db.run(`INSERT INTO chat_agent_usage (task_id,run_id,provider_key,model,effort,input_tokens,output_tokens,cached_tokens,created_at)
      VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(task_id,run_id,provider_key) DO UPDATE SET
      input_tokens=MAX(input_tokens,excluded.input_tokens),output_tokens=MAX(output_tokens,excluded.output_tokens),cached_tokens=MAX(cached_tokens,excluded.cached_tokens)`,
      [t.id, t.runId!, key.slice(0, 160), model, effort, input, output, cached, Date.now()]);
    this.db.run(`UPDATE chat_agent_run_tokens SET ledger_tokens=(SELECT COALESCE(SUM(input_tokens+output_tokens),0)
      FROM chat_agent_usage WHERE task_id=? AND run_id=?) WHERE task_id=? AND run_id=?`, [t.id, t.runId, t.id, t.runId]);
    this.refreshTokens(t);
    return this.tree(t).reduce((n, x) => n + (x.tokensUsed || 0), 0);
    }).immediate();
  }
  usageSummary(t: AgentTask) {
    const ids = this.tree(t).map((x) => x.id);
    const rows = ids.flatMap((id) => this.db.query<Record<string, string | number | null>, [string]>(`SELECT model,effort,COUNT(*) requests,SUM(input_tokens) inputTokens,
      SUM(output_tokens) outputTokens,SUM(cached_tokens) cachedTokens,COUNT(cost_micros) pricedRequests,SUM(cost_micros) costMicros,currency
      FROM chat_agent_usage WHERE task_id=? GROUP BY model,effort,currency`).all(id));
    return { tasks: ids.length, providerReports: rows, costStatus: rows.length && rows.every((r) => r.requests === r.pricedRequests) ? 'reported' : 'unknown',
      note: 'Counts are provider-reported; cached tokens are included in input tokens. Missing currency charges are null, not zero.' };
  }
  finish(t: AgentTask, state: 'succeeded' | 'failed' | 'waiting_input' | 'interrupted', data: { result?: string; question?: string; error?: string }): boolean {
    const now = Date.now();
    const changed = this.db.run(`UPDATE chat_agent_tasks SET state=?,result=?,question=?,error=?,spent_ms=spent_ms+?,started_at=NULL,
      revision=revision+1,notification_version=notification_version+1,updated_at=? WHERE id=? AND state='running' AND run_id=?`,
    [state, data.result ?? null, data.question ?? null, data.error ?? null, Math.max(0, now - (t.startedAt ?? now)), now, t.id, t.runId]).changes === 1;
    if (changed) this.event(t.id, t.runId, state, JSON.stringify(data));
    return changed;
  }
  interruptQueued(t: AgentTask, reason: string): void {
    const changed = this.db.run("UPDATE chat_agent_tasks SET state='interrupted',error=?,revision=revision+1,notification_version=notification_version+1,updated_at=? WHERE id=? AND state='queued'",
      [reason, Date.now(), t.id]).changes;
    if (changed) this.event(t.id, t.runId, 'interrupted', JSON.stringify({ error: reason }));
  }
  resume(t: AgentTask, revision: number, context: string, instruction?: TaskInstruction): AgentTask {
    return this.db.transaction(() => {
    const now = Date.now();
    if (t.expiresAt <= now || t.spentMs >= t.budgetMs) throw new Error('任务已到期或计算时间预算已用完');
    const root = this.get(t.groupId, t.rootId || t.id) || t;
    const tree = this.tree(t);
    if (tree.reduce((n, x) => n + (x.tokensUsed || 0), 0) >= (root.tokenBudget || 1000000)) throw new Error('主任务共享 token 预算已用完');
    if (tree.reduce((n, x) => n + x.spentMs + (x.state === 'running' ? Math.max(0, now - (x.startedAt || now)) : 0), 0) >= root.budgetMs) throw new Error('主任务共享计算时间预算已用完');
    if (context.length > 128000) throw new Error('任务材料超过128000字上限；原始要求未被截断');
    this.journal.instructions(t);
    const changed = this.db.run(`UPDATE chat_agent_tasks SET state='queued',context=?,question=NULL,error=NULL,result=NULL,
      revision=revision+1,updated_at=? WHERE id=? AND revision=? AND state IN ('waiting_input','interrupted','failed','succeeded')`,
    [context, now, t.id, revision]).changes;
    if (!changed) throw new Error('任务状态或修订已改变，请先重新查询；运行中的任务不能并发提交第二个 prompt');
    if (instruction) this.journal.append(t, instruction, revision + 1);
    this.event(t.id, null, 'continued', '{}');
    return this.get(t.groupId, t.id)!;
    }).immediate();
  }
  cancel(t: AgentTask, revision: number, state: 'cancelled' | 'expired' = 'cancelled'): boolean {
    const now = Date.now();
    const changed = this.db.run(`UPDATE chat_agent_tasks SET state=?,spent_ms=spent_ms+?,started_at=NULL,revision=revision+1,
      notification_version=notification_version+1,updated_at=? WHERE id=? AND revision=? AND state IN ('queued','running','waiting_input','interrupted')`,
    [state, t.state === 'running' ? Math.max(0, now - (t.startedAt ?? now)) : 0, now, t.id, revision]).changes === 1;
    if (changed) this.event(t.id, t.runId, state, '{}');
    return changed;
  }
  recover(): AgentTask[] {
    const interrupted = this.db.query<Row, []>("SELECT * FROM chat_agent_tasks WHERE state='running'").all().map(task);
    for (const t of interrupted) this.finish(t, 'interrupted', { error: '服务中断；先核对工作区与已发生的副作用，再显式继续，不自动重跑' });
    return interrupted;
  }
  expired(): AgentTask[] {
    return this.db.query<Row, [number]>("SELECT * FROM chat_agent_tasks WHERE expires_at<=? AND state IN ('queued','running','waiting_input','interrupted')").all(Date.now()).map(task);
  }
  expiredWorkspaces(): AgentTask[] {
    return this.db.query<Row, [number]>(`SELECT t.* FROM chat_agent_tasks t WHERE expires_at<=? AND state<>'running'
      AND NOT EXISTS (SELECT 1 FROM chat_agent_events e WHERE e.task_id=t.id AND e.kind='workspace_purged') LIMIT 30`).all(Date.now()).map(task);
  }
  forgetArtifacts(t: AgentTask): void {
    this.db.run('DELETE FROM chat_agent_artifacts WHERE task_id=?', [t.id]);
    this.journal.forget(t.id);
    this.event(t.id, t.runId, 'workspace_purged', '{}');
  }
  pending(groupId: number): AgentTask[] {
    return this.db.query<Row, [number]>('SELECT * FROM chat_agent_tasks WHERE group_id=? AND parent_id IS NULL AND notification_version>observed_version ORDER BY updated_at LIMIT 20').all(groupId).map(task);
  }
  acknowledge(groupId: number, receipts: TaskReceipt[]): void {
    for (const r of receipts) this.db.run('UPDATE chat_agent_tasks SET observed_version=MAX(observed_version,MIN(notification_version,?)) WHERE id=? AND group_id=?', [r.version, r.id, groupId]);
  }
  event(taskId: string, runId: string | null, kind: string, payload: string): void {
    if (payload.length > 12000) payload = JSON.stringify({ ...this.journal.record({ id: taskId, runId }, kind, payload), preview: payload.slice(0, 2000), spilled: true });
    this.db.run('INSERT INTO chat_agent_events (task_id,run_id,kind,payload,created_at) VALUES (?,?,?,?,?)', [taskId, runId, kind, payload, Date.now()]);
  }
  recentEvents(t: AgentTask, limit = 40): TaskEvent[] {
    return this.db.query<Row, [string, number]>('SELECT * FROM chat_agent_events WHERE task_id=? ORDER BY id DESC LIMIT ?').all(t.id, Math.max(1, Math.min(limit, 100)))
      .reverse().map((r) => ({ id: Number(r.id), taskId: t.id, runId: r.run_id as string | null, kind: String(r.kind), payload: String(r.payload), createdAt: Number(r.created_at) }));
  }
  events(t: AgentTask, after = 0): TaskEvent[] {
    return this.db.query<Row, [string, number]>('SELECT * FROM chat_agent_events WHERE task_id=? AND id>? ORDER BY id LIMIT 60').all(t.id, after)
      .map((r) => ({ id: Number(r.id), taskId: String(r.task_id), runId: r.run_id as string | null, kind: String(r.kind), payload: String(r.payload), createdAt: Number(r.created_at) }));
  }
  saveArtifact(a: TaskArtifact): void {
    this.db.run('INSERT INTO chat_agent_artifacts (id,task_id,name,size,sha256,file_path,relative_path,created_at) VALUES (?,?,?,?,?,?,?,?)', [a.id, a.taskId, a.name, a.size, a.sha256, a.filePath, a.relativePath || a.name, Date.now()]);
  }
  artifacts(t: AgentTask): TaskArtifact[] {
    return this.db.query<Row, [string]>('SELECT * FROM chat_agent_artifacts WHERE task_id=? ORDER BY created_at,rowid').all(t.id)
      .map((r) => ({ id: String(r.id), taskId: t.id, name: String(r.name), relativePath: String(r.relative_path || r.name), size: Number(r.size), sha256: String(r.sha256), filePath: String(r.file_path) }));
  }
  artifact(groupId: number, id: string): TaskArtifact | null {
    const row = this.db.query<Row, [number, string, number]>(`SELECT a.* FROM chat_agent_artifacts a
      JOIN chat_agent_tasks t ON t.id=a.task_id WHERE t.group_id=? AND a.id=? AND t.expires_at>?
      AND t.state NOT IN ('cancelled','expired')`).get(groupId, id, Date.now());
    return row ? { id: String(row.id), taskId: String(row.task_id), name: String(row.name), relativePath: String(row.relative_path || row.name), size: Number(row.size), sha256: String(row.sha256), filePath: String(row.file_path) } : null;
  }
}
