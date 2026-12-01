import { afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createHash, randomUUID } from 'crypto';
import { TaskInputs } from '../../src/chat/harness/TaskInputs';
import { TaskStore } from '../../src/chat/harness/TaskStore';
import { ApprovedMcp } from '../../src/chat/harness/ApprovedMcp';
import { startAppGateway } from '../../src/chat/harness/AppGateway';
import type { TaskWorkerProvider } from '../../src/chat/harness/LocalWorkerClient';
import { startPreviewGateway } from '../../src/chat/harness/PreviewGateway';
import { ChatManager } from '../../src/chat/ChatManager';
const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0)) close(); });
test('隔离群的同名会话不能串用配置或权限，进程的群绑定优先于会话字符串', async () => {
  const calls: number[] = [];
  const client = (groupId: number) => ({ getConfigOptions: () => [{ id: 'model', currentValue: 'swe-2-high', options: [
    { value: 'swe-2-medium' }, { value: 'swe-2-high' } ] }], setConfigOption: async () => { calls.push(groupId); } });
  const clients = new Map([[1, client(1)], [2, client(2)]]);
  const manager = Object.assign(Object.create(ChatManager.prototype), { isolated: { peek: (id: number) => clients.get(id) },
    loadedSessions: new Map([[1, 'same-native-session-name'], [2, 'same-native-session-name']]), config: { model: 'swe-2' },
    runtimes: new Map([[1, { canUseAgentTools: true }], [2, { canUseAgentTools: true }]]) });
  expect(await manager.applyThinking('same-native-session-name', 'medium', 2)).toBe('medium');
  expect(calls).toEqual([2]);
  expect(manager.clientForSession('same-native-session-name')).toBeNull();
  const permission = { sessionId: 'same-native-session-name', toolCall: { name: 'mcp__qq_2__send_message' }, options: [] };
  expect(manager.onPermission(permission, 1).allow).toBe(false); expect(manager.onPermission(permission, 2).allow).toBe(true);
});
test('群文件只登记元数据，按本群 ID 显式选择并通过固定 OneBot API 导入', async () => {
  const db = new Database(':memory:'); cleanup.push(() => db.close()); const calls: any[] = [], imports: any[] = [];
  const inputs = new TaskInputs(db, { callAction: async (action: string, args: unknown) => { calls.push({ action, args }); return { url: 'https://example.com/data.csv' } as any; } });
  const notice = { notice_type: 'group_upload', group_id: 1, user_id: 101, file: { id: 'qq-file-id', name: 'data.csv', size: 12, busid: 102 } };
  const row = inputs.observe(notice)!; expect(row.id).toBeTruthy(); expect(calls).toHaveLength(0);
  expect(inputs.observe(notice)?.id).toBe(row.id); expect(inputs.list(2)).toHaveLength(0);
  expect(() => inputs.select(2, [row.id])).toThrow(); expect(() => inputs.select(1, [row.id, row.id])).toThrow();
  expect(inputs.observe({ ...notice, file: { ...notice.file, size: 21 * 1024 ** 2 } })).toBeNull();
  await inputs.stage(1, [row.id], { groupId: 1, taskId: randomUUID(), runId: randomUUID(), timeoutMs: 1000 }, {
    importInput: async (_spec, input) => { imports.push(input); return { sha256: 'verified-by-provider' }; },
  } as TaskWorkerProvider);
  expect(calls).toEqual([{ action: 'get_group_file_url', args: { group_id: 1, file_id: 'qq-file-id', busid: 102 } }]);
  expect(imports[0]).toMatchObject({ id: row.id, name: 'data.csv', size: 12, userId: 101 });
  const spec = { groupId: 1, taskId: 'existing-task', runId: randomUUID(), timeoutMs: 1000 };
  const provider = { importInput: async () => { imports.push('cache-first-import'); return { path: 'input/data.csv', sha256: 'immutable' }; } } as unknown as TaskWorkerProvider;
  await inputs.stage(1, [row.id], spec, provider);
  db.run('UPDATE chat_agent_inputs SET expiresAt=0');
  await inputs.stage(1, [row.id], spec, provider);
  expect(imports.filter((i) => i === 'cache-first-import')).toHaveLength(1);
});
test('两条主任务等待时仍保留子任务槽位，恢复后保留引擎、归属和使用量', () => {
  const db = new Database(':memory:'); cleanup.push(() => db.close()); const store = new TaskStore(db);
  const add = (groupId: number, parentId?: string, rootId?: string) => store.create({ groupId, ownerId: 1, sourceMessageId: '1',
    requestKey: randomUUID(), goal: 'synthetic', context: '', effort: 'medium', budgetMs: 60000, expiresAt: Date.now() + 60000,
    engine: 'codex', parentId, rootId }, 30);
  const a = add(1), b = add(2); store.claim(2, () => true); store.claim(2, () => true);
  expect(store.claim(2, () => true)).toBeNull(); const child = add(1, a.id, a.id);
  const running = store.claim(2, () => true)!; expect(running.id).toBe(child.id); expect(running.engine).toBe('codex');
  expect(store.usage(running, 123)).toBe(123); expect(store.usage(running, 100)).toBe(123);
  expect(store.tree(a).map((t) => t.id)).toContain(child.id); expect(store.tree(b).map((t) => t.id)).not.toContain(child.id);
  store.finish(running, 'succeeded', { result: 'done' }); const current = store.get(1, child.id)!;
  const continued = store.resume(current, current.revision, 'new user feedback'); expect(continued.state).toBe('queued'); expect(continued.sessionId).toBe(current.sessionId);
});
test('外部 MCP 按运营者群授权、版本和工具哈希封闭，不能发现后自动扩大权限', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'coc-tools-test-')); cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const tools = [{ name: 'query', description: 'approved query', inputSchema: { type: 'object' } }];
  const path = join(dir, 'catalog.json'); const server = { id: 'lookup', version: '1.0.0', url: 'https://example.com/mcp', groups: [1], tools,
    sha256: createHash('sha256').update(JSON.stringify(tools)).digest('hex') };
  writeFileSync(path, JSON.stringify({ servers: [server] })); const registry = new ApprovedMcp(path);
  expect(registry.definitions(1)[0].name).toBe('ext_lookup__query'); expect(registry.definitions(2)).toHaveLength(0);
  await expect(registry.call(2, 'ext_lookup__query', {})).rejects.toThrow('未获授权');
  writeFileSync(path, JSON.stringify({ servers: [{ ...server, tools: [...tools, { ...tools[0], name: 'write' }] }] }));
  expect(() => registry.definitions(1)).toThrow('哈希');
});
test('动态数据网关转发实际 POST 和 WebSocket，并在撤销时关闭已有连接', async () => {
  let count = 0; const key = 'synthetic-ingress-capability';
  const backend = Bun.serve({ hostname: '127.0.0.1', port: 0,
    fetch(req, server) { if (req.headers.get('x-harness-ingress') !== key) return new Response('denied', { status: 403 });
      if (new URL(req.url).pathname === '/ws' && server.upgrade(req)) return;
      if (req.method === 'POST') count++; return Response.json({ count }); },
    websocket: { message(ws, message) { ws.send('echo:' + message); } },
  }); cleanup.push(() => backend.stop(true));
  const gateway = startAppGateway(backend.port!, key, Date.now() + 10000, () => true, undefined, randomUUID()); cleanup.push(() => gateway.stop());
  const url = `http://127.0.0.1:${gateway.server.port}`;
  expect(await (await fetch(url, { method: 'POST' })).json()).toEqual({ count: 1 });
  expect((await fetch(url, { method: 'POST', headers: { origin: 'https://foreign.example' } })).status).toBe(403);
  const ws = new WebSocket(url.replace('http:', 'ws:') + '/ws');
  const message = await new Promise<string>((resolve, reject) => { const timer = setTimeout(() => reject(new Error('WS timeout')), 2000);
    ws.onopen = () => ws.send('test'); ws.onmessage = (event) => { clearTimeout(timer); resolve(String(event.data)); }; ws.onerror = () => { clearTimeout(timer); reject(new Error('WS failed')); }; });
  expect(message).toBe('echo:test'); const closed = new Promise<void>((resolve) => { ws.onclose = () => resolve(); }); gateway.stop(); await closed;
  expect(ws.readyState).toBe(WebSocket.CLOSED);
});
test('公开下载只暴露一个固定文件，带附件响应头并拒绝合并目录', async () => {
  const file = { path: 'data.csv', bytes: Buffer.from('n,square\n1,1\n') };
  const gateway = startPreviewGateway([file], 'data.csv', Date.now() + 10000, Date.now, undefined, true); cleanup.push(() => gateway.stop());
  const url = `http://127.0.0.1:${gateway.server.port}`; const response = await fetch(url);
  expect(response.headers.get('content-disposition')).toContain('attachment;'); expect(await response.text()).toBe(file.bytes.toString());
  expect((await fetch(url + '/other.csv')).status).toBe(404);
  expect(() => startPreviewGateway([file, { path: 'private.txt', bytes: Buffer.from('private') }], 'data.csv', Date.now() + 10000, Date.now, undefined, true)).toThrow();
});
