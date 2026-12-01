import { createHash, randomUUID } from 'crypto';
import { dirname, resolve } from 'path';
import type { Database } from 'bun:sqlite';
import type { EgressGuard } from '../EgressGuard';
import type { TaskStore } from './TaskStore';
import type { TaskWorkerProvider } from './LocalWorkerClient';
import type { AgentTask } from './TaskTypes';
import type { PreviewRequest } from './PreviewBroker';
import { previewPath } from './PreviewGateway';

export interface TaskPreview { id: string; taskId: string; sourceMessageId: string; requestKey: string; state: string; url: string | null; expiresAt: number; error: string | null }
interface PublicationDeps {
  db: Database; store: TaskStore; provider: TaskWorkerProvider; guard: EgressGuard; artifactDir: string;
  isEnabled(groupId: number): boolean;
  authorize(groupId: number, taskId: string, sourceId: string, requireNew: boolean): AgentTask;
}
export class TaskPublications {
  private publishing = new Map<string, { fingerprint: string; promise: Promise<TaskPreview> }>();
  constructor(private readonly deps: PublicationDeps) {
    deps.db.exec(`CREATE TABLE IF NOT EXISTS chat_agent_previews (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL, group_id INTEGER NOT NULL, source_message_id TEXT NOT NULL,
      request_key TEXT NOT NULL, arguments TEXT NOT NULL, request TEXT NOT NULL, state TEXT NOT NULL,
      url TEXT, expires_at INTEGER NOT NULL, error TEXT, created_at INTEGER NOT NULL, UNIQUE(group_id,request_key)
    )`);
  }
  private row(r: Record<string, unknown>): TaskPreview {
    return { id: String(r.id), taskId: String(r.task_id), sourceMessageId: String(r.source_message_id), requestKey: String(r.request_key),
      state: String(r.state), url: r.url as string | null, expiresAt: Number(r.expires_at), error: r.error as string | null };
  }
  list(groupId: number, taskId: string): TaskPreview[] {
    return this.deps.db.query<Record<string, unknown>, [number, string]>('SELECT * FROM chat_agent_previews WHERE group_id=? AND task_id=? ORDER BY created_at DESC LIMIT 20').all(groupId, taskId).map((r) => {
      const item = this.row(r); if (item.expiresAt <= Date.now() && ['active', 'provisioning'].includes(item.state)) return { ...item, state: 'expired', url: null };
      return item;
    });
  }
  async publish(groupId: number, taskId: string, sourceId: string, requestKey: string, root: string, entry: string, ttlMinutes: number, app?: PreviewRequest['app'], downloadId?: string): Promise<TaskPreview> {
    const key = JSON.stringify([groupId, requestKey]);
    const fingerprint = JSON.stringify([taskId, sourceId, root, entry, ttlMinutes, app || null, downloadId || null]);
    const existing = this.publishing.get(key);
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw new Error('request_key 已用于另一份发布请求');
      return existing.promise;
    }
    const promise = this.publishOnce(groupId, taskId, sourceId, requestKey, root, entry, ttlMinutes, app, downloadId).finally(() => this.publishing.delete(key));
    this.publishing.set(key, { fingerprint, promise });
    return promise;
  }
  private async publishOnce(groupId: number, taskId: string, sourceId: string, requestKey: string, root: string, entry: string, ttlMinutes: number, app?: PreviewRequest['app'], downloadId?: string): Promise<TaskPreview> {
    const task = this.deps.authorize(groupId, taskId, sourceId, false);
    this.requirePublishable(task);
    if (!this.deps.provider.publishPreview) throw new Error('当前 Worker 未提供公共预览');
    if (!requestKey.trim() || requestKey.length > 160 || !Number.isSafeInteger(ttlMinutes) || ttlMinutes < 1 || ttlMinutes > 1440) throw new Error('预览请求键或期限无效');
    if (root) previewPath(root); previewPath(entry);
    if (app && (app.root !== root || !['bun', 'python'].includes(app.runtime) || !Number.isSafeInteger(app.port) || app.port < 1024 || app.port > 65535
      || [18901, 18903].includes(app.port) || !/^\/[a-zA-Z0-9/_-]{0,200}$/.test(app.healthPath))) throw new Error('无效隔离应用运行参数');
    if (downloadId && app) throw new Error('文件分享不能同时启动应用');
    const argumentsJson = JSON.stringify({ taskId, sourceId, root, entry, ttlMinutes, ...(app ? { app } : {}), ...(downloadId ? { downloadId } : {}) });
    const previous = this.deps.db.query<Record<string, unknown>, [number, string]>('SELECT * FROM chat_agent_previews WHERE group_id=? AND request_key=?').get(groupId, requestKey);
    let id: string; let request: PreviewRequest;
    if (previous) {
      if (previous.arguments !== argumentsJson) throw new Error('request_key 已用于另一份发布请求');
      const row = this.row(previous);
      if (row.expiresAt <= Date.now()) throw new Error('这次发布已到期；需要新的发布请求');
      if (!['active', 'provisioning'].includes(row.state)) throw new Error('这次发布已撤销或失败；需要新的发布请求');
      id = row.id; request = JSON.parse(String(previous.request));
    } else {
      const prefix = root ? root + '/' : '';
      // Keep the newest version for each relative path; never merge another task/group.
      const latest = new Map(this.deps.store.artifacts(task).filter((a) => !downloadId || a.id === downloadId).map((a) => [a.relativePath || a.name, a]));
      const files = [];
      let total = 0;
      for (const [path, a] of latest) {
        if (downloadId && a.id !== downloadId) continue;
        if (!path.startsWith(prefix)) continue;
        const relative = previewPath(path.slice(prefix.length));
        if (dirname(resolve(a.filePath)) !== resolve(this.deps.artifactDir)) throw new Error('产物路径越界');
        if (a.size > 20 * 1024 ** 2 || (total += a.size) > 64 * 1024 ** 2) throw new Error('预览大小超过限制');
        const bytes = new Uint8Array(await Bun.file(a.filePath).arrayBuffer());
        if (bytes.length !== a.size || createHash('sha256').update(bytes).digest('hex') !== a.sha256) throw new Error('产物内容已经改变');
        const block = this.deps.guard.checkContent(Buffer.from(bytes).toString('utf8')) || this.deps.guard.checkContent(relative);
        if (block) throw new Error(block);
        files.push({ id: a.id, path: relative, size: a.size, sha256: a.sha256 });
      }
      if (!files.some((f) => f.path === entry) || files.length > 64) throw new Error('选定产物目录缺少入口或文件超过 64 个');
      id = randomUUID();
      request = { id, taskId, groupId, expiresAt: Math.min(task.expiresAt, Date.now() + ttlMinutes * 60_000), entry, files };
      if (app) request.app = app;
      if (downloadId) request.download = true;
      this.requirePublishable(this.deps.store.get(groupId, taskId)!);
      this.deps.db.run(`INSERT INTO chat_agent_previews (id,task_id,group_id,source_message_id,request_key,arguments,request,state,expires_at,created_at)
        VALUES (?,?,?,?,?,?,?,'provisioning',?,?)`, [id, taskId, groupId, sourceId, requestKey, argumentsJson, JSON.stringify(request), request.expiresAt, Date.now()]);
    }
    try {
      const result = await this.deps.provider.publishPreview(request);
      const current = this.deps.store.get(groupId, taskId);
      const rowState = this.deps.db.query<{ state: string }, [string]>('SELECT state FROM chat_agent_previews WHERE id=?').get(id)?.state;
      if (!current || !['active', 'provisioning'].includes(rowState || '') || !this.deps.isEnabled(groupId) || current.state !== 'succeeded' || current.expiresAt <= Date.now()) {
        await this.deps.provider.revokePreview?.(id);
        throw new Error('发布期间任务权限已撤销，链接已回收');
      }
      if (result.id !== id || result.state !== 'active' || result.expiresAt !== request.expiresAt || !result.url || !/^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/.test(result.url)) throw new Error('网关未返回实际就绪的公开入口');
      this.deps.db.run("UPDATE chat_agent_previews SET state='active',url=?,error=NULL WHERE id=? AND state IN ('active','provisioning')", [result.url, id]);
      this.deps.store.event(taskId, null, 'preview_ready', JSON.stringify({ id, url: result.url, expiresAt: request.expiresAt, files: request.files.length }));
      return this.list(groupId, taskId).find((p) => p.id === id)!;
    } catch (error) {
      this.deps.db.run("UPDATE chat_agent_previews SET state='failed',url=NULL,error=? WHERE id=? AND state<>'revoked'", [String(error).slice(0, 1000), id]);
      await this.deps.provider.revokePreview?.(id).catch(() => undefined);
      throw error;
    }
  }
  private requirePublishable(task: AgentTask) {
    if (!task || !this.deps.isEnabled(task.groupId) || task.expiresAt <= Date.now() || task.state !== 'succeeded') throw new Error('只能发布本群已完成且未到期、仍获授权的任务产物');
  }
  async revoke(groupId: number, taskId: string, id: string, sourceId: string): Promise<void> {
    this.deps.authorize(groupId, taskId, sourceId, true);
    const changed = this.deps.db.run("UPDATE chat_agent_previews SET state='revoked',url=NULL WHERE group_id=? AND task_id=? AND id=?", [groupId, taskId, id]).changes;
    if (!changed) throw new Error('本群任务没有这个预览');
    await this.deps.provider.revokePreview?.(id);
    this.deps.store.event(taskId, null, 'preview_revoked', JSON.stringify({ id, sourceId }));
  }
  async revokeGroup(groupId: number): Promise<void> {
    const rows = this.deps.db.query<{ id: string }, [number]>("SELECT id FROM chat_agent_previews WHERE group_id=? AND state IN ('active','provisioning')").all(groupId);
    this.deps.db.run("UPDATE chat_agent_previews SET state='revoked',url=NULL WHERE group_id=? AND state IN ('active','provisioning')", [groupId]);
    for (const row of rows) await this.deps.provider.revokePreview?.(row.id);
  }
  async reconcile(): Promise<void> {
    if (!this.deps.provider.previewStatus) return;
    const rows = this.deps.db.query<Record<string, unknown>, []>("SELECT p.* FROM chat_agent_previews p WHERE p.state IN ('active','provisioning','revoked') ORDER BY created_at LIMIT 100").all();
    for (const r of rows) {
      const p = this.row(r); const groupId = Number(r.group_id); const task = this.deps.store.get(groupId, p.taskId);
      if (p.state === 'revoked' || p.expiresAt <= Date.now() || !this.deps.isEnabled(groupId) || !task || task.state !== 'succeeded') {
        await this.deps.provider.revokePreview?.(p.id);
        this.deps.db.run('UPDATE chat_agent_previews SET state=?,url=NULL WHERE id=?', [p.expiresAt <= Date.now() ? 'expired' : 'closed', p.id]);
      } else if (p.state !== 'provisioning' || Number(r.created_at) < Date.now() - 120_000) {
        const status = await this.deps.provider.previewStatus(p.id);
        if (status.state === 'gone') this.deps.db.run("UPDATE chat_agent_previews SET state='closed',url=NULL,error='预览运行器已停止；不会自动重新发布' WHERE id=?", [p.id]);
      }
    }
  }
}
