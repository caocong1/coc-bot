/** Replay delivery of a synthetic live-task report without another model call or QQ access. */
import { Database } from 'bun:sqlite';
import { readFileSync, writeFileSync, mkdirSync, existsSync, linkSync, copyFileSync } from 'fs';
import { resolve, dirname, join, basename } from 'path';
import { randomUUID } from 'crypto';
import { ChatStore } from '../../src/chat/ChatStore';
import { EgressGuard } from '../../src/chat/EgressGuard';
import { loadHarnessConfig } from '../../src/chat/harness/HarnessConfig';
import { loadBrokerConfig, startLocalWorkerBroker } from '../../src/chat/harness/LocalWorkerBroker';
import { LocalWorkerClient } from '../../src/chat/harness/LocalWorkerClient';
import { TaskSupervisor } from '../../src/chat/harness/TaskSupervisor';
import { fetchPublicPreview, publicPreviewProxy } from '../../src/chat/harness/PreviewNetwork';
import type { TaskArtifact } from '../../src/chat/harness/TaskTypes';
const directory = resolve(process.argv[2] || '');
if (!process.argv.includes('--live') || dirname(directory) !== resolve('tmp') || !/^harness-smoke-[a-zA-Z0-9]+$/.test(basename(directory))) throw new Error('仅使用 --live 和本仓库 tmp/harness-smoke-* 合成任务目录');
const original = JSON.parse(readFileSync(join(directory, 'report.json'), 'utf8'));
const appMode = process.argv.includes('--service');
const downloadMode = process.argv.includes('--download');
if (original.task.groupId !== 881001 || (!original.web && !appMode && !downloadMode) || original.task.state !== 'succeeded') throw new Error('需要真实合成文件/网页/应用任务的成功报告');
if (!existsSync(join(directory, 'preview-runtime/manifest.json'))) {
  mkdirSync(join(directory, 'preview-runtime'), { recursive: true });
  linkSync(resolve('data/chat/preview-runtime/cloudflared.exe'), join(directory, 'preview-runtime/cloudflared.exe'));
  copyFileSync(resolve('data/chat/preview-runtime/manifest.json'), join(directory, 'preview-runtime/manifest.json'));
}
const db = new Database(':memory:'); const chat = new ChatStore(db);
const external = process.argv.includes('--broker');
const dataDir = external ? resolve('data/chat') : directory;
const brokerConfig = loadBrokerConfig(dataDir);
const broker = external ? { server: { port: brokerConfig.port }, stop() {} } : startLocalWorkerBroker({ ...brokerConfig, port: 0 });
const config = { ...loadHarnessConfig(dataDir), enabled: true, brokerUrl: `http://127.0.0.1:${broker.server.port}`, tokenFile: join(dataDir, 'worker-broker.token'), artifactDir: join(dataDir, 'artifacts') };
const provider = new LocalWorkerClient(config);
const service = new TaskSupervisor({ config, db, chat, guard: new EgressGuard(chat, { maxPerMinute: 10, maxPerTurn: 6 }), provider, isEnabled: () => true, isAdmin: () => false, notify: () => {} });
const message = (id: string, content: string) => chat.insertMessage({ groupId: 881001, messageId: id, userId: 101, senderName: '合成验收用户', content, segments: [], isSelf: false });
message('1', '请公开部署这份合成测试网页并给临时地址。');
const task = service.store.create({ groupId: 881001, ownerId: 101, sourceMessageId: '1', requestKey: randomUUID(), goal: original.task.goal, context: '', effort: 'medium', budgetMs: 60_000, expiresAt: Date.now() + 180_000 }, 30);
// The backend snapshot is read only from this previously verified synthetic Linux workspace.
if (appMode) db.run('UPDATE chat_agent_tasks SET id=? WHERE id=?', [original.task.id, task.id]);
if (appMode) task.id = original.task.id;
service.store.finish(service.store.claim(2, () => true)!, 'succeeded', { result: '复用已由真实任务与浏览器验证的合成产物，只验收交付' });
const temporaryFiles: string[] = [];
for (const a of original.artifacts as TaskArtifact[]) {
  const id = external ? randomUUID() : a.id;
  const path = join(config.artifactDir, id);
  if (external) { writeFileSync(path, readFileSync(join(directory, 'artifacts', a.id)), { flag: 'wx' }); temporaryFiles.push(path); }
  service.store.saveArtifact({ ...a, id, taskId: task.id, filePath: path });
}
const report: Record<string, unknown> = { startedAt: new Date().toISOString(), originalTaskId: original.task.id, taskId: task.id };
try {
  console.log('正在通过真实鉴权 Broker 发布合成任务的既有产物');
  const download = downloadMode ? service.store.artifacts(task).find((a) => a.name === 'squares.csv') : undefined;
  if (downloadMode && !download) throw new Error('No synthetic CSV artifact');
  const preview = await service.publications.publish(task.groupId, task.id, '1', 'delivery-smoke', appMode ? 'app' : downloadMode ? '' : 'site', appMode ? 'server.ts' : downloadMode ? download!.name : 'index.html', 2,
    appMode ? { runtime: 'bun', port: 3000, root: 'app', healthPath: '/health' } : undefined, download?.id);
  if (!preview.url || preview.state !== 'active') throw new Error('no public preview');
  if (appMode) {
    const health = await (await fetchPublicPreview(preview.url + '/health', 15000)).text();
    const boundary = await (await fetchPublicPreview(preview.url + '/boundary', 15000)).json() as Record<string, boolean>;
    const count = await (await fetchPublicPreview(preview.url + '/api/count', 15000)).json() as { count: number };
    if (health !== 'ok' || count.count !== 0 || Object.values(boundary).some(Boolean)) throw new Error('public backend/isolation mismatch');
    const increment = await (await fetchPublicPreview(preview.url + '/api/increment', 15000, 'POST')).json() as { count: number };
    if (increment.count !== 1) throw new Error('Public POST did not change actual backend state');
    const ws = new WebSocket(preview.url.replace('https:', 'wss:') + '/ws', { proxy: await publicPreviewProxy(), headers: { origin: preview.url } });
    const echo = await new Promise<string>((resolve, reject) => { const timer = setTimeout(() => { ws.close(); reject(new Error('public websocket timeout')); }, 15000);
      ws.onopen = () => ws.send('probe'); ws.onmessage = (event) => { clearTimeout(timer); ws.close(); resolve(String(event.data)); };
      ws.onerror = () => { clearTimeout(timer); ws.close(); reject(new Error('public websocket connection failed')); }; });
    if (echo.replace(/\s/g, '') !== 'echo:probe') throw new Error('Public websocket did not echo through the isolated backend');
    Object.assign(report, { health, boundary, count, increment, websocketEcho: echo });
  } else if (downloadMode) {
    if (await (await fetchPublicPreview(preview.url, 15000)).text() !== readFileSync(join(config.artifactDir, download!.id), 'utf8')) throw new Error('public download bytes mismatch');
    Object.assign(report, { downloadArtifactId: download!.id });
  } else {
    const expected = service.store.artifacts(task).find((a) => a.relativePath === 'site/index.html')!;
    if (await (await fetchPublicPreview(preview.url, 15_000)).text() !== readFileSync(join(config.artifactDir, expected.id), 'utf8')) throw new Error('public bytes mismatch');
  }
  message('2', '验收完成，请撤销临时地址。'); await service.publications.revoke(task.groupId, task.id, preview.id, '2');
  Object.assign(report, { preview, publicBytesVerified: true, revoked: true });
  console.log('真实任务产物→主服务授权/哈希→鉴权 Broker→TLS 网关/公网→实际字节→原话撤销，通过');
} catch (error) { report.error = String(error); throw error; }
finally {
  if (external) for (const p of service.publications.list(task.groupId, task.id)) await provider.revokePreview(p.id).catch(() => undefined);
  broker.stop(); db.close();
  for (const path of temporaryFiles) { if (dirname(path) !== resolve('data/chat/artifacts')) throw new Error('Unsafe temporary artifact cleanup'); await Bun.file(path).delete(); }
  writeFileSync(join(directory, external ? 'production-publish-report.json' : 'publish-report.json'), JSON.stringify({ ...report, productionBroker: external }, null, 2));
}
