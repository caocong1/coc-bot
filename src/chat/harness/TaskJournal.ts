import { createHash, randomUUID } from 'crypto';
import type { Database } from 'bun:sqlite';
import type { AgentTask } from './TaskTypes';
import { HarnessError } from './HarnessError';

export interface TaskInstruction { sourceId?: string; userId?: number; kind: 'initial' | 'user' | 'parent' | 'legacy'; content: string }
const MAX_INSTRUCTIONS = 128_000;
/** Lossless task requirements and recoverable model-visible records; never a permission store. */
export class TaskJournal {
  constructor(readonly db: Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS chat_agent_instructions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,task_id TEXT NOT NULL,revision INTEGER NOT NULL,
      kind TEXT NOT NULL,source_id TEXT,user_id INTEGER,content TEXT NOT NULL,created_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS chat_agent_instruction_task ON chat_agent_instructions(task_id,id);
      CREATE TABLE IF NOT EXISTS chat_agent_records (
      id TEXT PRIMARY KEY,task_id TEXT NOT NULL,run_id TEXT,kind TEXT NOT NULL,content TEXT NOT NULL,
      sha256 TEXT NOT NULL,created_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS chat_agent_record_task ON chat_agent_records(task_id,created_at);`);
  }
  instructions(t: AgentTask): Array<TaskInstruction & { id: number; revision: number }> {
    // Old tasks retain their exact available material. This backfill conveys no authority.
    if (!this.db.query('SELECT 1 FROM chat_agent_instructions WHERE task_id=? LIMIT 1').get(t.id)) {
      this.append(t, { kind: 'legacy', content: t.context }, t.revision);
    }
    return this.db.query<any, [string]>('SELECT * FROM chat_agent_instructions WHERE task_id=? ORDER BY id').all(t.id)
      .map((r) => ({ id: r.id, revision: r.revision, kind: r.kind, sourceId: r.source_id, userId: r.user_id, content: r.content }));
  }
  append(t: Pick<AgentTask, 'id'>, entry: TaskInstruction, revision: number): void {
    const size = this.db.query<{ n: number }, [string]>('SELECT COALESCE(SUM(LENGTH(content)),0) n FROM chat_agent_instructions WHERE task_id=?').get(t.id)!.n;
    if (typeof entry.content !== 'string' || size + entry.content.length > MAX_INSTRUCTIONS) throw new Error('任务原始要求超过128000字上限；未截断或覆盖任何旧要求');
    this.db.run('INSERT INTO chat_agent_instructions (task_id,revision,kind,source_id,user_id,content,created_at) VALUES (?,?,?,?,?,?,?)',
      [t.id, revision, entry.kind, entry.sourceId || null, entry.userId || null, entry.content, Date.now()]);
  }
  record(t: Pick<AgentTask, 'id' | 'runId'>, kind: string, content: string): { id: string; sha256: string; characters: number } {
    if (Buffer.byteLength(content) > 2 * 1024 ** 2) throw new Error('运行记录超过2MiB，不能静默截断');
    const total = this.db.query<{ n: number }, [string]>('SELECT COALESCE(SUM(LENGTH(CAST(content AS BLOB))),0) n FROM chat_agent_records WHERE task_id=?').get(t.id)!.n;
    if (total + Buffer.byteLength(content) > 32 * 1024 ** 2) throw new Error('任务运行记录达到32MiB上限');
    const id = randomUUID(), sha256 = createHash('sha256').update(content).digest('hex');
    this.db.run('INSERT INTO chat_agent_records (id,task_id,run_id,kind,content,sha256,created_at) VALUES (?,?,?,?,?,?,?)',
      [id, t.id, t.runId, kind, content, sha256, Date.now()]);
    return { id, sha256, characters: content.length };
  }
  read(groupId: number, taskId: string, id: string, offset = 0, limit = 6000) {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 12000) throw new HarnessError('INVALID_RECORD_RANGE', 'input', '运行记录分页参数无效：offset>=0，1<=limit<=12000');
    const row = this.db.query<any, [string, string, number, number]>(`SELECT r.* FROM chat_agent_records r JOIN chat_agent_tasks t ON t.id=r.task_id
      WHERE r.id=? AND t.id=? AND t.group_id=? AND t.expires_at>?`).get(id, taskId, groupId, Date.now());
    if (!row) throw new HarnessError('RECORD_UNAVAILABLE', 'policy', '本任务没有此运行记录或记录已到期');
    return { id, kind: row.kind, sha256: row.sha256, total: row.content.length, offset, text: row.content.slice(offset, offset + limit),
      next_offset: offset + limit < row.content.length ? offset + limit : null };
  }
  content(taskId: string, id: string): string | null {
    return this.db.query<{ content: string }, [string, string]>('SELECT content FROM chat_agent_records WHERE task_id=? AND id=?').get(taskId, id)?.content || null;
  }
  forget(taskId: string): void {
    this.db.run('DELETE FROM chat_agent_records WHERE task_id=?', [taskId]);
    this.db.run('DELETE FROM chat_agent_instructions WHERE task_id=?', [taskId]);
  }
}
