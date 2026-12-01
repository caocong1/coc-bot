import { createHash } from 'crypto';
import type { Database } from 'bun:sqlite';
import type { AgentTask } from './TaskTypes';
import { HarnessError } from './HarnessError';

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value !== null && typeof value === 'object') return '{' + Object.keys(value).sort().map((k) => JSON.stringify(k) + ':' + canonicalJson((value as Record<string, unknown>)[k])).join(',') + '}';
  return JSON.stringify(value);
}
export const fingerprint = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');
/** Intent before mutation, acknowledgement after. An uncertain effect is never replayed. */
export class ToolEffects {
  private pending = new Map<string, Promise<unknown>>();
  constructor(readonly db: Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS chat_agent_effects (
      task_id TEXT NOT NULL,operation_key TEXT NOT NULL,fingerprint TEXT NOT NULL,tool TEXT NOT NULL,
      state TEXT NOT NULL,result TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,
      PRIMARY KEY(task_id,operation_key))`);
  }
  async run(t: AgentTask, key: string, tool: string, hash: string, perform: () => Promise<unknown>): Promise<unknown> {
    const handle = `${t.id}:${key}`;
    const begin = this.db.transaction(() => {
      const row = this.db.query<{ fingerprint: string; state: string; result: string | null }, [string, string]>(
        'SELECT fingerprint,state,result FROM chat_agent_effects WHERE task_id=? AND operation_key=?').get(t.id, key);
      if (row) {
        if (row.fingerprint !== hash) throw new HarnessError('OPERATION_KEY_CONFLICT', 'input', '同一操作键不能替换参数、工具或权限版本；先检查已有回执');
        if (row.state === 'acknowledged') return { result: JSON.parse(row.result!), existing: true };
        if (this.pending.has(handle)) return { pending: this.pending.get(handle)! };
        throw new HarnessError('EFFECT_UNKNOWN', 'unknown_effect', `外部操作 ${key} 已提交但结果不确定；先核对外部状态，不能更换键盲目重试`);
      }
      this.db.run("INSERT INTO chat_agent_effects (task_id,operation_key,fingerprint,tool,state,created_at,updated_at) VALUES (?,?,?,?,'intent',?,?)",
        [t.id, key, hash, tool, Date.now(), Date.now()]);
      return {};
    }).immediate();
    if ('existing' in begin) return begin.result;
    if ('pending' in begin) return begin.pending;
    const work = (async () => {
      try {
        const result = await perform();
        const body = JSON.stringify(result);
        if (body === undefined || Buffer.byteLength(body) > 512000) throw new Error('Invalid external acknowledgement');
        this.db.run("UPDATE chat_agent_effects SET state='acknowledged',result=?,updated_at=? WHERE task_id=? AND operation_key=? AND fingerprint=? AND state='intent'",
          [body, Date.now(), t.id, key, hash]);
        return result;
      } catch {
        this.db.run("UPDATE chat_agent_effects SET state='unknown',updated_at=? WHERE task_id=? AND operation_key=? AND state='intent'", [Date.now(), t.id, key]);
        throw new HarnessError('EFFECT_UNKNOWN', 'unknown_effect', `外部操作 ${key} 没有确定回执；先核对外部状态，不能重复执行`);
      } finally { this.pending.delete(handle); }
    })();
    this.pending.set(handle, work); return work;
  }
  list(t: AgentTask) {
    return this.db.query<{ key: string; tool: string; state: string; updatedAt: number }, [string]>(
      'SELECT operation_key AS key,tool,state,updated_at AS updatedAt FROM chat_agent_effects WHERE task_id=? ORDER BY created_at,operation_key LIMIT 100').all(t.id);
  }
  forget(taskId: string) { this.db.run('DELETE FROM chat_agent_effects WHERE task_id=?', [taskId]); }
}
