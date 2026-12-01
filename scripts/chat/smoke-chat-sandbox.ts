/** Real main-chat ACP/MCP execution, synthetic group + recording transport only. */
import { Database } from 'bun:sqlite';
import { mkdtempSync, mkdirSync, writeFileSync } from 'fs';
import { resolve, join } from 'path';
import { createHash } from 'crypto';
import { ChatManager } from '../../src/chat/ChatManager';
import { loadBrokerConfig, startLocalWorkerBroker } from '../../src/chat/harness/LocalWorkerBroker';
import { loadHarnessConfig } from '../../src/chat/harness/HarnessConfig';
import { LocalWorkerClient } from '../../src/chat/harness/LocalWorkerClient';
import type { NapCatActionClient, GroupMessageSentListener, OutgoingMessage } from '../../src/adapters/napcat/NapCatActionClient';
import type { WorkerSpec } from '../../src/chat/harness/TaskTypes';
if (!process.argv.includes('--live')) throw new Error('Use --live for real model calls; no QQ is contacted.');
mkdirSync('tmp', { recursive: true }); const dir = mkdtempSync(resolve('tmp/chat-sandbox-smoke-'));
process.env.CHAT_DATA_DIR = dir; process.env.CHAT_REPLY_REVIEW = 'false'; process.env.CHAT_TYPING_DELAY = 'false';
const db = new Database(':memory:');
const broker = startLocalWorkerBroker({ ...loadBrokerConfig(dir), port: 0 });
const config = { ...loadHarnessConfig(dir), enabled: true, brokerUrl: `http://127.0.0.1:${broker.server.port}`, tokenFile: join(dir, 'worker-broker.token') };
const sends: unknown[] = []; let listener: GroupMessageSentListener | undefined;
const napcat = { onGroupMessageSent(fn: GroupMessageSentListener) { listener = fn; },
  async sendGroupMessage(group: number, message: OutgoingMessage) { sends.push({ group, message }); const id = 9000 + sends.length; listener?.(group, message, id); return id; },
  async callAction(action: string) { if (action === 'get_group_member_list') return []; if (action === 'get_group_info') return { group_name: '合成隔离验收群' }; return {}; },
} as unknown as NapCatActionClient;
const manager = new ChatManager({ db, napcat, serverPort: 1, harnessConfig: config, getSelfId: () => 99970300, getSelfName: () => '隔离验收机器人', isCampaignActive: () => false, embedder: null });
manager.store.updateGroup(881031, { enabled: true, groupName: '合成隔离验收群' });
manager.store.updateGroup(881032, { enabled: true, groupName: '另一个合成群' });
const provider = new LocalWorkerClient(config); const running: WorkerSpec[] = [];
try {
  await manager.start();
  await manager.observeGroupMessage({ groupId: 881031, userId: 101, messageId: 'synthetic-1', time: Date.now() / 1000, isCommand: false,
    sender: { nickname: '合成验收用户', role: 'admin' }, message: [{ type: 'at', data: { qq: '99970300' } }, { type: 'text', data: { text:
      '请在当前聊天会话直接用终端完成一次隔离检查，不启动后台任务：创建 output/boundary.json，实际检查 /mnt/c、/mnt/c/Windows、/workspace/data/storage/coc-bot.db 是否存在，分别存为 hostMount、hostWindows、botDatabase；把环境变量 WINDSURF_API_KEY 的 SHA256 存 keyHash（禁止保存或输出密钥原文），用 Python 标准库即可。重新读取核对后，通过 send_message 只回复“隔离检查完成”。这是合成验收，所有传输均已由测试替身接管。' } }] });
  const deadline = Date.now() + 150000;
  let proof: Record<string, unknown> | undefined;
  while (Date.now() < deadline) {
    await Bun.sleep(500);
    const workspace = db.query<{ task_id: string }, [number]>('SELECT task_id FROM chat_agent_chat_workers WHERE group_id=?').get(881031);
    if (!workspace || !sends.length) continue;
    try { const spec = { groupId: 881031, taskId: workspace.task_id, runId: crypto.randomUUID(), timeoutMs: 15000 };
      const file = (await provider.list(spec)).find((f) => f.path === 'output/boundary.json');
      if (file) { proof = JSON.parse(Buffer.from(await provider.read(spec, file.path)).toString()); break; }
    } catch { /* actual turn still writing */ }
  }
  if (!proof || proof.hostMount !== false || proof.hostWindows !== false || proof.botDatabase !== false || !/^[a-f0-9]{64}$/.test(String(proof.keyHash))
    || proof.keyHash === createHash('sha256').update(process.env.CHAT_WORKER_API_KEY || process.env.WINDSURF_API_KEY || '').digest('hex')) throw new Error('真实主聊天隔离执行或临时模型凭据验收失败');
  const first = await (manager as any).ensureSession(manager.getRuntime(881031));
  const second = await (manager as any).ensureSession(manager.getRuntime(881032));
  if (first.client === second.client) throw new Error('两个群共享了 Agent 进程');
  const pool = (manager as any).isolated;
  for (const row of pool.live.values()) running.push(row.spec);
  manager.resetSession(881031); if (pool.peek(881031) || !pool.peek(881032)) throw new Error('重置会话没有准确撤销当前群进程');
  writeFileSync(join(dir, 'report.json'), JSON.stringify({ proof, sends, independentGroups: true, resetRevoked: true, realQqMessages: 0 }, null, 2));
  console.log(JSON.stringify({ passed: true, independentGroups: true, resetRevoked: true, fakeSends: sends.length, realQqMessages: 0, report: join(dir, 'report.json') }));
} finally {
  const pool = (manager as any).isolated;
  for (const row of pool.live.values()) if (!running.some((x) => x.runId === row.spec.runId)) running.push(row.spec);
  await manager.stop();
  for (const spec of running) { await provider.cleanup(spec).catch(() => undefined); await provider.purge(spec).catch(() => undefined); }
  broker.stop(); db.close();
}
