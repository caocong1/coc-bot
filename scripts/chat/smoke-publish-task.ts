/** Replay delivery of a synthetic live-task report without another model call or QQ access. */
import { Database } from 'bun:sqlite';
import { readFileSync, writeFileSync } from 'fs';
import { resolve, dirname, join, basename } from 'path';
import { randomUUID } from 'crypto';
import { ChatStore } from '../../src/chat/ChatStore';
import { EgressGuard } from '../../src/chat/EgressGuard';
import { loadHarnessConfig } from '../../src/chat/harness/HarnessConfig';
import { loadBrokerConfig, startLocalWorkerBroker } from '../../src/chat/harness/LocalWorkerBroker';
import { LocalWorkerClient } from '../../src/chat/harness/LocalWorkerClient';
import { TaskSupervisor } from '../../src/chat/harness/TaskSupervisor';
import { fetchPublicPreview } from '../../src/chat/harness/PreviewNetwork';
import type { TaskArtifact } from '../../src/chat/harness/TaskTypes';
const directory = resolve(process.argv[2] || '');
if (!process.argv.includes('--live') || dirname(directory) !== resolve('tmp') || !/^harness-smoke-[a-zA-Z0-9]+$/.test(basename(directory))) throw new Error('仅使用 --live 和本仓库 tmp/harness-smoke-* 合成任务目录');
const original = JSON.parse(readFileSync(join(directory, 'report.json'), 'utf8'));
if (original.task.groupId !== 881001 || !original.web || original.task.state !== 'succeeded') throw new Error('需要真实合成网页任务的成功报告');
const db = new Database(':memory:'); const chat = new ChatStore(db);
const broker = startLocalWorkerBroker({ ...loadBrokerConfig(directory), port: 0 });
const config = { ...loadHarnessConfig(directory), enabled: true, brokerUrl: `http://127.0.0.1:${broker.server.port}`, tokenFile: join(directory, 'worker-broker.token'), artifactDir: join(directory, 'artifacts') };
const provider = new LocalWorkerClient(config);
const service = new TaskSupervisor({ config, db, chat, guard: new EgressGuard(chat, { maxPerMinute: 10, maxPerTurn: 6 }), provider, isEnabled: () => true, isAdmin: () => false, notify: () => {} });
const message = (id: string, content: string) => chat.insertMessage({ groupId: 881001, messageId: id, userId: 101, senderName: '合成验收用户', content, segments: [], isSelf: false });
message('1', '请公开部署这份合成测试网页并给临时地址。');
const task = service.store.create({ groupId: 881001, ownerId: 101, sourceMessageId: '1', requestKey: randomUUID(), goal: original.task.goal, context: '', effort: 'medium', budgetMs: 60_000, expiresAt: Date.now() + 180_000 }, 30);
service.store.finish(service.store.claim(2, () => true)!, 'succeeded', { result: '复用已由真实任务与浏览器验证的合成产物，只验收交付' });
for (const a of original.artifacts as TaskArtifact[]) service.store.saveArtifact({ ...a, taskId: task.id, filePath: join(config.artifactDir, a.id) });
const report: Record<string, unknown> = { startedAt: new Date().toISOString(), originalTaskId: original.task.id, taskId: task.id };
try {
  console.log('正在通过真实鉴权 Broker 发布合成任务的既有产物');
  const preview = await service.publications.publish(task.groupId, task.id, '1', 'delivery-smoke', 'site', 'index.html', 2);
  if (!preview.url || preview.state !== 'active') throw new Error('no public preview');
  const expected = (original.artifacts as TaskArtifact[]).find((a) => a.relativePath === 'site/index.html')!;
  if (await (await fetchPublicPreview(preview.url, 15_000)).text() !== readFileSync(join(config.artifactDir, expected.id), 'utf8')) throw new Error('public bytes mismatch');
  message('2', '验收完成，请撤销临时地址。'); await service.publications.revoke(task.groupId, task.id, preview.id, '2');
  Object.assign(report, { preview, publicBytesVerified: true, revoked: true });
  console.log('真实任务产物→主服务授权/哈希→鉴权 Broker→TLS 网关/公网→实际字节→原话撤销，通过');
} catch (error) { report.error = String(error); throw error; }
finally { broker.stop(); db.close(); writeFileSync(join(directory, 'publish-report.json'), JSON.stringify(report, null, 2)); }
