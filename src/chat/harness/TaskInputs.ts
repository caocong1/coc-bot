import { randomUUID } from 'crypto';
import type { Database } from 'bun:sqlite';
import type { NapCatActionClient } from '../../adapters/napcat/NapCatActionClient';
import type { TaskWorkerProvider } from './LocalWorkerClient';
import type { WorkerSpec } from './TaskTypes';

export interface TaskInput { id: string; groupId: number; userId: number; fileId: string; busid: number; name: string; size: number; createdAt: number; expiresAt: number }
/** Metadata is indexed on upload; bytes are fetched only for explicitly selected IDs. */
export class TaskInputs {
  constructor(private db: Database, private napcat?: Pick<NapCatActionClient, 'callAction'>) {
    db.exec(`CREATE TABLE IF NOT EXISTS chat_agent_inputs (id TEXT PRIMARY KEY, groupId INTEGER NOT NULL, userId INTEGER NOT NULL,
      fileId TEXT NOT NULL, busid INTEGER NOT NULL, name TEXT NOT NULL, size INTEGER NOT NULL, createdAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL,
      UNIQUE(groupId,fileId));`);
    db.exec('CREATE TABLE IF NOT EXISTS chat_agent_input_receipts (task_id TEXT NOT NULL,input_id TEXT NOT NULL,group_id INTEGER NOT NULL,manifest TEXT NOT NULL,PRIMARY KEY(task_id,input_id))');
  }
  observe(event: Record<string, unknown>): TaskInput | null {
    if (event.notice_type !== 'group_upload') return null;
    const f = event.file as Record<string, unknown> | undefined;
    const groupId = Number(event.group_id), userId = Number(event.user_id), size = Number(f?.size), busid = Number(f?.busid ?? 0);
    if (!f || !Number.isSafeInteger(groupId) || groupId <= 0 || !Number.isSafeInteger(userId) || userId <= 0
      || !Number.isSafeInteger(size) || size < 0 || size > 20 * 1024 ** 2 || !Number.isSafeInteger(busid) || busid < 0
      || typeof f.id !== 'string' || !f.id || f.id.length > 300 || typeof f.name !== 'string' || !f.name || f.name.length > 200) return null;
    const row: TaskInput = { id: randomUUID(), groupId, userId, fileId: f.id, busid, name: f.name, size, createdAt: Date.now(), expiresAt: Date.now() + 86_400_000 };
    this.db.run('INSERT OR IGNORE INTO chat_agent_inputs (id,groupId,userId,fileId,busid,name,size,createdAt,expiresAt) VALUES (?,?,?,?,?,?,?,?,?)', Object.values(row));
    return this.db.query<TaskInput, [number, string]>('SELECT * FROM chat_agent_inputs WHERE groupId=? AND fileId=?').get(groupId, f.id);
  }
  list(groupId: number): TaskInput[] {
    return this.db.query<TaskInput, [number, number]>('SELECT * FROM chat_agent_inputs WHERE groupId=? AND expiresAt>? ORDER BY createdAt DESC LIMIT 40').all(groupId, Date.now());
  }
  select(groupId: number, ids: unknown): TaskInput[] {
    if (!Array.isArray(ids) || ids.length > 8 || ids.some((id) => typeof id !== 'string') || new Set(ids).size !== ids.length) throw new Error('input_ids 最多选择 8 个不同的本群文件 ID');
    const rows = this.list(groupId);
    return ids.map((id) => { const row = rows.find((r) => r.id === id); if (!row) throw new Error('本群文件不存在或已过期'); return row; });
  }
  async stage(groupId: number, ids: string[], spec: WorkerSpec, provider: TaskWorkerProvider): Promise<unknown[]> {
    if (!ids.length) return [];
    const result = [];
    for (const id of ids) {
      const imported = this.db.query<{ manifest: string }, [string, string, number]>('SELECT manifest FROM chat_agent_input_receipts WHERE task_id=? AND input_id=? AND group_id=?').get(spec.taskId, id, groupId);
      if (imported) { result.push(JSON.parse(imported.manifest)); continue; }
      if (!this.napcat || !provider.importInput) throw new Error('当前环境没有群文件导入通道');
      const input = this.select(groupId, [id])[0];
      const value = await this.napcat.callAction<{ url?: string }>('get_group_file_url', { group_id: groupId, file_id: input.fileId, busid: input.busid });
      if (!value || typeof value.url !== 'string' || value.url.length > 4000) throw new Error('NapCat 没有返回可用的群文件下载地址');
      const manifest = await provider.importInput(spec, { ...input, url: value.url });
      this.db.run('INSERT INTO chat_agent_input_receipts (task_id,input_id,group_id,manifest) VALUES (?,?,?,?)', [spec.taskId, id, groupId, JSON.stringify(manifest)]);
      result.push(manifest);
    }
    return result;
  }
  forget(taskId: string): void { this.db.run('DELETE FROM chat_agent_input_receipts WHERE task_id=?', [taskId]); }
}
