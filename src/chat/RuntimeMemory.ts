/** Host-written operational memories. Raw logs and user text never enter this store. */
import type { Database } from 'bun:sqlite';

const EVENTS = {
  service_started: ['service', 'observed', '聊天运行器已启动；尚未据此验证模型调用或QQ发送。'],
  service_stopped: ['service', 'unavailable', '聊天运行器进入停机流程。'],
  qq_connected: ['qq', 'observed', 'QQ连接通道已建立；本群发送权限和交付尚需实际回执确认。'],
  qq_disconnected: ['qq', 'unavailable', 'QQ连接通道断开，可能影响接收和发送。'],
  agent_ready: ['agent', 'observed', '聊天引擎已完成初始化；不代表模型已生成回答或消息已发送。'],
  agent_failed: ['agent', 'unavailable', '聊天引擎启动或连接未完成，具体原因尚未确认。'],
  storage_full: ['storage', 'unavailable', '隔离运行盘报告空间不足，可能阻止引擎保存状态。'],
  storage_expanded: ['storage', 'observed', '隔离运行盘已完成一次扩容核验；不代表长期记忆被清理或QQ发送已恢复。'],
  storage_maintained: ['storage', 'observed', '隔离运行盘完成一次维护检查；不据此宣称所有功能恢复。'],
  engine_state_unhealthy: ['storage', 'unavailable', '引擎运行状态的维护检查未完成，需要进一步确认；不代表长期记忆丢失。'],
  model_rate_limited: ['model', 'limited', '模型服务报告额度或速率限制，一次调用未能完成；不推断账号套餐。'],
  model_unavailable: ['model', 'unavailable', '模型服务拒绝或未能完成一次调用，具体权限或网络原因需进一步核对。'],
  model_responded: ['model', 'observed', '模型完成了一次生成；这不证明QQ消息已发送或对方已阅读。'],
  turn_failed: ['conversation', 'unavailable', '一次对话处理未完成；不能视为已经回复，也不能仅凭此确定原因。'],
  turn_completed: ['conversation', 'observed', '一次对话处理正常结束；是否对外回复仍以实际发送回执为准。'],
  review_failed: ['review', 'unavailable', '回复复核未完成，相关草稿尚不能视为已交付。'],
  review_rate_limited: ['review', 'limited', '回复复核的模型调用报告额度或速率限制，相关草稿尚未交付。'],
  review_completed: ['review', 'observed', '回复复核完成了一次检查；不等于草稿通过或已经发送。'],
  delivery_failed: ['delivery', 'unavailable', '一次QQ消息发送未取得成功回执，原因尚未确认。'],
  message_delivered: ['delivery', 'observed', '本群一条消息取得QQ发送接口成功回执；不证明其他待答请求已完成或对方已阅读。'],
} as const;

export type RuntimeEventCode = keyof typeof EVENTS;
export type RuntimeEventSource = 'host' | 'agent' | 'sandbox' | 'operator';
export interface RuntimeEventDetails {
  retryAt?: string;
  diskGiB?: number;
  freeGiB?: number;
  cleanedFiles?: number;
}
export interface RuntimeDiagnostic {
  code: RuntimeEventCode;
  source: RuntimeEventSource;
  details?: RuntimeEventDetails;
}
interface EventRow {
  id: number; group_id: number; component: string; code: string; source: string;
  first_seen_at: string; last_seen_at: string; occurrences: number; details_json: string;
}

function iso(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 40) return;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.getUTCFullYear() < 2000 || date.getUTCFullYear() > 2100) return;
  return date.toISOString();
}

function details(value: unknown): RuntimeEventDetails {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const input = value as Record<string, unknown>;
  const result: RuntimeEventDetails = {};
  const retryAt = iso(input.retryAt);
  if (retryAt) result.retryAt = retryAt;
  for (const key of ['diskGiB', 'freeGiB', 'cleanedFiles'] as const) {
    const n = input[key];
    if (typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= (key === 'cleanedFiles' ? 1_000_000 : 1024)) {
      result[key] = key === 'cleanedFiles' ? Math.floor(n) : Math.round(n * 10) / 10;
    }
  }
  return result;
}

/** These are protocol/OS diagnostics, not classifiers for conversation or personality. */
export function runtimeFailure(error: unknown): RuntimeDiagnostic {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  if (/\bENOSPC\b|No space left on device|database or disk is full/i.test(message)) return { code: 'storage_full', source: 'host' };
  if (/\bRateLimited\b|\bHTTP\s*429\b|Reached free model rate limit/i.test(message)) return { code: 'model_rate_limited', source: 'agent' };
  if (/while waiting for initialize|Worker 启动|ACP request initialize|agent 进程启动|隔离聊天进程/.test(message)) return { code: 'agent_failed', source: 'host' };
  return { code: 'turn_failed', source: 'host' };
}

/** Convert only recognized stderr facts into allowlisted data; never persist the line. */
export function runtimeDiagnostic(line: string, now = new Date()): RuntimeDiagnostic | undefined {
  if (line.startsWith('INFO sandbox maintenance: ')) {
    try {
      const report = JSON.parse(line.slice('INFO sandbox maintenance: '.length));
      const unhealthy = ['DatabaseError', 'IntegrityError', 'integrity_error'].includes(report.sessions);
      const cleanedFiles = Number(report.cache?.files ?? 0) + Number(report.logs?.files ?? 0);
      return { code: unhealthy ? 'engine_state_unhealthy' : 'storage_maintained', source: 'sandbox',
        details: details({ cleanedFiles, diskGiB: report.diskGiB, freeGiB: report.freeGiB }) };
    } catch { return; }
  }
  if (line.startsWith('ERROR sandbox: ') && /\bENOSPC\b|No space left on device|database or disk is full/i.test(line)) {
    return { code: 'storage_full', source: 'sandbox' };
  }
  if (!/\bERROR\b.*(?:control_loop|Inference\()/.test(line)) return;
  if (/\bRateLimited\b|Reached free model rate limit/.test(line)) {
    let retryAt: string | undefined;
    const clock = line.match(/\(at (\d{2}):(\d{2}) UTC\)/);
    if (clock && Number(clock[1]) < 24 && Number(clock[2]) < 60) {
      const retry = new Date(now);
      retry.setUTCHours(Number(clock[1]), Number(clock[2]), 0, 0);
      // A UTC clock without a date cannot establish tomorrow's reset. Omit an
      // ambiguous past clock rather than manufacture a 24-hour wait.
      if (retry.getTime() >= now.getTime() - 60_000) retryAt = retry.toISOString();
    }
    return { code: 'model_rate_limited', source: 'agent', details: details({ retryAt }) };
  }
  if (/PermissionDenied\(|\bHTTP\s+(?:401|403|500|502|503|504)\b/.test(line)) return { code: 'model_unavailable', source: 'agent' };
}

export class RuntimeMemory {
  constructor(private readonly db: Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS chat_runtime_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, group_id INTEGER NOT NULL, component TEXT NOT NULL,
      code TEXT NOT NULL, source TEXT NOT NULL, first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL,
      occurrences INTEGER NOT NULL DEFAULT 1, details_json TEXT NOT NULL DEFAULT '{}'
    );
    CREATE INDEX IF NOT EXISTS idx_chat_runtime_events_scope ON chat_runtime_events(group_id,id);
    CREATE TABLE IF NOT EXISTS chat_runtime_state (
      group_id INTEGER NOT NULL, component TEXT NOT NULL, event_id INTEGER NOT NULL REFERENCES chat_runtime_events(id),
      PRIMARY KEY(group_id,component)
    );`);
  }

  /** Only trusted host producers call this method. No model-facing write tool exists. */
  observe(groupId: number, event: RuntimeDiagnostic, observedAt = new Date().toISOString()): number | null {
    if (!Number.isSafeInteger(groupId) || groupId < 0 || !Object.hasOwn(EVENTS, event.code)
      || !['host', 'agent', 'sandbox', 'operator'].includes(event.source)) return null;
    const at = iso(observedAt);
    if (!at) return null;
    const [component] = EVENTS[event.code];
    const safeDetails = JSON.stringify(details(event.details));
    try {
      return this.db.transaction(() => {
        const previous = this.db.query<EventRow, [number, string]>(`SELECT e.* FROM chat_runtime_state s
          JOIN chat_runtime_events e ON e.id=s.event_id AND e.group_id=s.group_id AND e.component=s.component
          WHERE s.group_id=? AND s.component=?`).get(groupId, component);
        // Delayed/imported observations cannot replace a more recent state.
        if (previous && previous.last_seen_at > at) return null;
        if (previous?.code === event.code && previous.source === event.source && !event.code.startsWith('service_')) {
          let previousDetails: RuntimeEventDetails = {};
          try { previousDetails = details(JSON.parse(previous.details_json)); } catch { /* only allowlisted fields survive */ }
          this.db.run('UPDATE chat_runtime_events SET last_seen_at=?,occurrences=occurrences+1,details_json=? WHERE id=?',
            [at, JSON.stringify({ ...previousDetails, ...details(event.details) }), previous.id]);
          return previous.id;
        }
        const row = this.db.run(`INSERT INTO chat_runtime_events
          (group_id,component,code,source,first_seen_at,last_seen_at,details_json) VALUES (?,?,?,?,?,?,?)`,
        [groupId, component, event.code, event.source, at, at, safeDetails]);
        const id = Number(row.lastInsertRowid);
        this.db.run(`INSERT INTO chat_runtime_state(group_id,component,event_id) VALUES (?,?,?)
          ON CONFLICT(group_id,component) DO UPDATE SET event_id=excluded.event_id`, [groupId, component, id]);
        return id;
      })();
    } catch {
      // Reporting a disk/SQLite failure must not introduce a second fatal failure.
      console.warn('[ChatRuntimeMemory] 运行参考暂未保存');
      return null;
    }
  }

  read(groupId: number, limit = 8, beforeEventId?: number) {
    if (!Number.isSafeInteger(groupId) || groupId <= 0) throw new Error('运行参考只允许查询当前群');
    if (beforeEventId !== undefined && (!Number.isSafeInteger(beforeEventId) || beforeEventId <= 0)) throw new Error('无效的运行历史游标');
    limit = Number.isSafeInteger(limit) ? Math.min(20, Math.max(1, limit)) : 8;
    const present = (row: EventRow) => {
      if (!Object.hasOwn(EVENTS, row.code) || !['host', 'agent', 'sandbox', 'operator'].includes(row.source)) return null;
      const [component, status, summary] = EVENTS[row.code as RuntimeEventCode];
      const firstObservedAt = iso(row.first_seen_at), lastObservedAt = iso(row.last_seen_at);
      if (!firstObservedAt || !lastObservedAt || row.component !== component) return null;
      let safeDetails: RuntimeEventDetails = {};
      try { safeDetails = details(JSON.parse(row.details_json)); } catch { /* discard malformed metadata */ }
      return { id: row.id, scope: row.group_id === 0 ? 'shared_service' : 'this_group', component, status, summary,
        source: row.source, firstObservedAt, lastObservedAt,
        freshness: Date.now() - Date.parse(lastObservedAt) > 30 * 60_000 ? 'historical' : 'recent',
        observationCount: Math.max(1, Math.min(Number.MAX_SAFE_INTEGER, Math.floor(row.occurrences))), ...safeDetails };
    };
    const latest = this.db.query<EventRow, [number]>(`SELECT e.* FROM chat_runtime_state s
      JOIN chat_runtime_events e ON e.id=s.event_id AND e.group_id=s.group_id AND e.component=s.component
      WHERE s.group_id IN (0,?) ORDER BY e.last_seen_at DESC,e.id DESC LIMIT 16`).all(groupId).map(present).filter((row) => row !== null);
    const rows = this.db.query<EventRow, [number, number, number]>(`SELECT * FROM chat_runtime_events WHERE group_id IN (0,?) AND id<?
      ORDER BY id DESC LIMIT ?`).all(groupId, beforeEventId ?? Number.MAX_SAFE_INTEGER, limit + 1);
    const page = rows.slice(0, limit);
    const recent = page.map(present).filter((row) => row !== null);
    return { referenceOnly: true, scope: 'this_group_and_shared_service',
      caution: '仅为选择性脱敏观察，不是完整日志或规则。旧状态和预计重试时间不能证明此刻仍故障或已经恢复；模型生成、复核完成、QQ交付分别核对。观察次数不是请求数或发送次数。是否向群里说明以及怎样表达由你按当前语境判断，不要求播报。',
      latestKnown: latest, recentEvents: recent, nextBeforeEventId: rows.length > limit ? page.at(-1)!.id : null };
  }

  context(groupId: number): string {
    try { return JSON.stringify(this.read(groupId, 4)); }
    catch { return JSON.stringify({ referenceOnly: true, observationUnavailable: true }); }
  }
}
