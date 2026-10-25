import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ChatStore } from '../../src/chat/ChatStore';
import { EgressGuard } from '../../src/chat/EgressGuard';
import { TaskSupervisor } from '../../src/chat/harness/TaskSupervisor';
import { loadHarnessConfig } from '../../src/chat/harness/HarnessConfig';
import { previewPath, startPreviewGateway } from '../../src/chat/harness/PreviewGateway';
import type { TaskWorkerProvider } from '../../src/chat/harness/LocalWorkerClient';
import type { PreviewRequest, PreviewStatus } from '../../src/chat/harness/PreviewBroker';

const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });
const bytes = (s: string) => Buffer.from(s);
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'coc-preview-'));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const db = new Database(':memory:'); cleanup.push(() => db.close());
  const chat = new ChatStore(db);
  let enabled = true;
  const requests: PreviewRequest[] = []; const revoked: string[] = [];
  let publish = async (r: PreviewRequest): Promise<PreviewStatus> => ({ id: r.id, state: 'active', url: 'https://fixture-preview.trycloudflare.com', expiresAt: r.expiresAt });
  const provider: TaskWorkerProvider = { probe: async () => {}, spawn: async () => { throw new Error('unused'); }, list: async () => [], read: async () => bytes(''), cleanup: async () => {}, purge: async () => {},
    publishPreview: async (r) => { requests.push(r); return publish(r); }, revokePreview: async (id) => { revoked.push(id); }, previewStatus: async (id) => ({ id, state: 'gone' }) };
  const config = { ...loadHarnessConfig(directory), enabled: true }; mkdirSync(config.artifactDir, { recursive: true });
  const service = new TaskSupervisor({ config, db, chat, guard: new EgressGuard(chat, { maxPerMinute: 10, maxPerTurn: 6 }), provider,
    isEnabled: () => enabled, isAdmin: (_g, id) => id === 102, notify: () => {} });
  const message = (id: string, userId = 101, groupId = 1, isSelf = false) => chat.insertMessage({ groupId, messageId: id, userId, senderName: 'fixture', content: '请公开分享并给临时地址', segments: [], isSelf });
  message('1');
  const task = service.store.create({ groupId: 1, ownerId: 101, sourceMessageId: '1', requestKey: 'create', goal: 'public preview', context: '', effort: 'medium', budgetMs: 60_000, expiresAt: Date.now() + 300_000 }, 30);
  const active = service.store.claim(2, () => true)!; service.store.finish(active, 'succeeded', { result: 'fixture' });
  const artifact = (path: string, content: string) => {
    const data = bytes(content); const id = randomUUID(); const filePath = join(config.artifactDir, id); writeFileSync(filePath, data);
    const a = { id, taskId: task.id, name: path.split('/').at(-1)!, relativePath: path, filePath, size: data.length, sha256: createHash('sha256').update(data).digest('hex') };
    service.store.saveArtifact(a); return a;
  };
  artifact('site/index.html', '<!doctype html><title>hello</title><script src="app.js"></script>');
  artifact('site/app.js', 'document.title="latest"');
  artifact('private.txt', 'not selected');
  const run = (key = 'publish', source = '1', groupId = 1, ttl = 60) => service.publications.publish(groupId, task.id, source, key, 'site', 'index.html', ttl);
  return { db, service, task, requests, revoked, message, artifact, run, setEnabled: (v: boolean) => { enabled = v; }, setPublish: (fn: typeof publish) => { publish = fn; } };
}

describe('独立公开数据面', () => {
  test('只提供固定文件和入口，没有控制/目录/外部代理路由，修改原数组不能改变快照', async () => {
    const html = bytes('<!doctype html><title>fixture</title>');
    const gateway = startPreviewGateway([{ path: 'index.html', bytes: html }, { path: 'assets/a.js', bytes: bytes('42') }], 'index.html', Date.now() + 60_000);
    cleanup.push(() => gateway.stop()); const url = `http://127.0.0.1:${gateway.server.port}`;
    html.fill(0);
    const res = await fetch(url); expect(await res.text()).toContain('fixture');
    expect(res.headers.get('content-security-policy')).toContain("connect-src 'self'");
    expect(res.headers.get('content-security-policy')).toContain("worker-src 'none'");
    expect(res.headers.get('referrer-policy')).toBe('no-referrer'); expect(res.headers.get('set-cookie')).toBeNull();
    expect(await (await fetch(`${url}/assets/a.js`)).text()).toBe('42');
    for (const path of ['/api/health', '/probe', '/codex/run', '/assets/', '/.env', '/%2e%2e/secret', '/assets%5csecret']) expect((await fetch(url + path)).status).toBe(404);
    expect((await fetch(url, { method: 'POST' })).status).toBe(405);
    expect(await (await fetch(url, { method: 'HEAD' })).text()).toBe('');
  });
  test('期限与撤销实时生效，无需等待控制服务定时器', async () => {
    let clock = 1000;
    const gateway = startPreviewGateway([{ path: 'index.html', bytes: bytes('html') }], 'index.html', 1100, () => clock);
    cleanup.push(() => gateway.stop()); const url = `http://127.0.0.1:${gateway.server.port}`;
    expect((await fetch(url)).status).toBe(200); clock = 1100; expect((await fetch(url)).status).toBe(410);
    clock = 1000; gateway.revoke(); expect((await fetch(url)).status).toBe(410);
  });
  test('嵌套入口重定向到实际目录，保留相对资源路径', async () => {
    const gateway = startPreviewGateway([{ path: 'game/index.html', bytes: bytes('<script src="app.js"></script>') }, { path: 'game/app.js', bytes: bytes('42') }], 'game/index.html', Date.now() + 60_000);
    cleanup.push(() => gateway.stop()); const url = `http://127.0.0.1:${gateway.server.port}`;
    const redirect = await fetch(url, { redirect: 'manual' }); expect(redirect.status).toBe(302); expect(redirect.headers.get('location')).toBe('/game/index.html');
    expect((await fetch(url)).url).toBe(url + '/game/index.html');
  });
  test('拒绝隐藏文件、绝对路径、重复清单、非 HTML 入口和编码跳转', () => {
    for (const path of ['/index.html', '../x', '.env', 'a/.env', 'a//b', 'a/../b', 'a%2fb', 'a\\b', 'file:x']) expect(() => previewPath(path)).toThrow();
    expect(() => startPreviewGateway([{ path: 'index.html', bytes: bytes('1') }, { path: 'index.html', bytes: bytes('2') }], 'index.html', 1000)).toThrow();
    expect(() => startPreviewGateway([{ path: 'app.js', bytes: bytes('1') }], 'app.js', 1000)).toThrow('HTML');
  });
});

describe('发布的授权、证据和生命周期', () => {
  test('绑定真实本群来源和发起人/管理员，不能用他人、机器人或跨群来源', async () => {
    const f = fixture(); f.message('2', 103); f.message('3', 101, 2); f.message('self', 101, 1, true);
    for (const source of ['missing', '2', '3', 'self']) await expect(f.run('pub-' + source, source)).rejects.toThrow();
    await expect(f.run('cross-group', '1', 2)).rejects.toThrow('本群'); expect(f.requests).toHaveLength(0);
    f.message('admin', 102); expect((await f.run('admin-pub', 'admin')).state).toBe('active');
  });
  test('只公开选中目录的最新真实版本，期限不超过任务留存，重试保持同一发布 ID', async () => {
    const f = fixture(); const latest = f.artifact('site/app.js', 'document.title="new"');
    const p = await f.run(); expect(p.state).toBe('active'); expect(p.expiresAt).toBeLessThanOrEqual(f.task.expiresAt);
    expect(f.requests[0].files.map((file) => file.path)).toEqual(['index.html', 'app.js']);
    expect(f.requests[0].files.find((file) => file.path === 'app.js')?.id).toBe(latest.id);
    expect((await f.run()).id).toBe(p.id); expect(f.requests[1].id).toBe(p.id);
    await expect(f.service.publications.publish(1, f.task.id, '1', 'publish', '', 'index.html', 60)).rejects.toThrow('另一份');
  });
  test('相同发布的并发重试合并为一次创建，参数冲突仍拒绝', async () => {
    const f = fixture();
    const [a, b] = await Promise.all([f.run(), f.run()]); expect(a.id).toBe(b.id); expect(f.requests).toHaveLength(1);
  });
  test('篡改字节、疑似凭据、缺入口和非法期限均不进入公共运行器', async () => {
    const f = fixture();
    const a = f.artifact('site/bad.txt', 'unchanged'); writeFileSync(a.filePath, 'tampered');
    await expect(f.run()).rejects.toThrow('改变'); expect(f.requests).toHaveLength(0);
    writeFileSync(a.filePath, 'unchanged'); f.artifact('site/secret.txt', 'sk-' + 'A'.repeat(24));
    await expect(f.run()).rejects.toThrow('密钥'); expect(f.requests).toHaveLength(0);
    for (const ttl of [0, 1441, 1.5, NaN]) await expect(f.run('ttl-' + ttl, '1', 1, ttl)).rejects.toThrow('期限');
  });
  test('只有成功且未到期的任务可发布，关闭群聊撤销权限', async () => {
    const f = fixture(); f.db.run("UPDATE chat_agent_tasks SET state='running' WHERE id=?", [f.task.id]);
    await expect(f.run()).rejects.toThrow('已完成');
    f.db.run("UPDATE chat_agent_tasks SET state='succeeded',expires_at=? WHERE id=?", [Date.now() - 1, f.task.id]);
    await expect(f.run()).rejects.toThrow('未到期'); expect(f.requests).toHaveLength(0);
  });
  test('撤销需要新授权；网络失败或服务对账不会将旧链接报成活动', async () => {
    const f = fixture(); const p = await f.run();
    await expect(f.service.publications.revoke(1, f.task.id, p.id, '1')).rejects.toThrow('新消息');
    f.message('2'); await f.service.publications.revoke(1, f.task.id, p.id, '2');
    expect(f.revoked).toContain(p.id); expect(f.service.publications.list(1, f.task.id)[0].url).toBeNull();
    await expect(f.run()).rejects.toThrow('已撤销');
    await f.run('next'); await f.service.publications.reconcile();
    expect(f.service.publications.list(1, f.task.id).every((row) => row.url === null)).toBe(true);
  });
  test('发布途中关闭群聊或撤销时，已启动的网关也必须回收', async () => {
    const f = fixture(); let complete!: (r: PreviewStatus) => void;
    f.setPublish(() => new Promise((done) => { complete = done; }));
    const running = f.run();
    while (!f.requests.length) await Bun.sleep(1);
    f.setEnabled(false);
    complete({ id: f.requests[0].id, state: 'active', url: 'https://fixture-preview.trycloudflare.com', expiresAt: f.requests[0].expiresAt });
    await expect(running).rejects.toThrow('撤销'); expect(f.revoked).toContain(f.requests[0].id);
    expect(f.service.publications.list(1, f.task.id)[0].url).toBeNull();
  });
  test('没有实际就绪地址或内容检查失败时，保留失败记录且不返回链接', async () => {
    const f = fixture(); f.setPublish(async (r) => ({ id: r.id, state: 'starting' }));
    await expect(f.run()).rejects.toThrow('实际就绪');
    const p = f.service.publications.list(1, f.task.id)[0]; expect(p.state).toBe('failed'); expect(p.url).toBeNull(); expect(f.revoked).toContain(p.id);
  });
  test('关闭群聊立即标记并撤销本群已有预览，定时对账会重试回收', async () => {
    const f = fixture(); const p = await f.run(); f.setEnabled(false); f.service.cancelGroup(1);
    expect(f.service.publications.list(1, f.task.id)[0].state).toBe('revoked'); expect(f.revoked).toContain(p.id);
    await f.service.publications.reconcile(); expect(f.service.publications.list(1, f.task.id)[0].state).toBe('closed');
  });
});
