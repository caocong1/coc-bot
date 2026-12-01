/** Real author + isolated review path. Synthetic SQLite/QQ, including explicitly injected transport faults. */
import { Database } from 'bun:sqlite';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'fs';
import { resolve, join } from 'path';
import { createHash } from 'crypto';
import { ChatManager } from '../../src/chat/ChatManager';
import { AcpClient, AcpRequestTimeoutError, type AcpContentBlock } from '../../src/chat/acp/AcpClient';
import { loadBrokerConfig, startLocalWorkerBroker } from '../../src/chat/harness/LocalWorkerBroker';
import { loadHarnessConfig } from '../../src/chat/harness/HarnessConfig';
import { LocalWorkerClient } from '../../src/chat/harness/LocalWorkerClient';
import { disposeReplyReviewWorker } from '../../src/chat/harness/IsolatedChatWorkers';
import type { NapCatActionClient, GroupMessageSentListener, OutgoingMessage } from '../../src/adapters/napcat/NapCatActionClient';
import type { WorkerSpec } from '../../src/chat/harness/TaskTypes';

if (!process.argv.includes('--live')) throw new Error('Use --live for actual model calls. QQ transport is always a recording fake.');
const cases = ['normal', 'timeout-retry', 'timeout-cancel', 'exhausted-recover', 'role-play'];
const wanted = process.argv.find((arg) => arg.startsWith('--case='))?.slice(7).split(',') ?? cases;
if (wanted.some((name) => !cases.includes(name))) throw new Error('Unknown case');
mkdirSync('tmp', { recursive: true });
const dir = mkdtempSync(resolve('tmp/reply-review-live-'));
process.env.CHAT_DATA_DIR = dir; process.env.CHAT_REPLY_REVIEW = 'true'; process.env.CHAT_TYPING_DELAY = 'false';
writeFileSync(join(dir, 'characters.json'), JSON.stringify({ 999027: '日常扮演能说人话、通人性的狗，名叫Doge。温和、平实，轻松时自然相处，正事认真；真实身份是AI bot。' }));
const frozen = ['src/chat/ChatReplyReview.ts', 'src/chat/ChatAgentRuntime.ts', 'src/chat/ChatManager.ts', 'src/chat/prompts/turn.md',
  'src/chat/ChatTools.ts', 'src/chat/ChatStore.ts', 'src/chat/harness/IsolatedChatWorkers.ts', 'scripts/chat/sandbox/worker.py',
  'src/chat/prompts/skills/reply-review/SKILL.md', 'src/chat/prompts/skills/reply-basis/SKILL.md'];
const hashes = () => Object.fromEntries(frozen.map((path) => [path, createHash('sha256').update(readFileSync(path)).digest('hex')]));
const codeHashes = hashes();
const db = new Database(':memory:');
const broker = startLocalWorkerBroker({ ...loadBrokerConfig(dir), port: 0 });
const config = { ...loadHarnessConfig(dir), enabled: true, brokerUrl: `http://127.0.0.1:${broker.server.port}`, tokenFile: join(dir, 'worker-broker.token') };
const outbound: Array<{ group: number; message: OutgoingMessage; id: number; at: string }> = [];
let listener: GroupMessageSentListener | undefined;
const napcat = {
  onGroupMessageSent(fn: GroupMessageSentListener) { listener = fn; },
  async sendGroupMessage(group: number, message: OutgoingMessage) {
    const id = 9000 + outbound.length; outbound.push({ group, message, id, at: new Date().toISOString() }); listener?.(group, message, id); return id;
  },
  async callAction(action: string) { if (action === 'get_group_member_list') return []; if (action === 'get_group_info') return { group_name: '合成复核验收群' }; return {}; },
} as unknown as NapCatActionClient;
const manager = new ChatManager({ db, napcat, serverPort: 1, harnessConfig: config, getSelfId: () => 999027,
  getSelfName: () => 'Doge', isCampaignActive: () => false, embedder: null });
const provider = new LocalWorkerClient(config);
const originalPrompt = AcpClient.prototype.prompt;
const originalLog = console.log;
const events: unknown[] = [];
console.log = (...args: unknown[]) => {
  const message = String(args[0]); const marker = '] reply_review ';
  if (message.includes(marker)) { try { events.push(JSON.parse(message.split(marker)[1])); } catch { /* ordinary diagnostic */ } }
  originalLog(...args);
};
let currentCase = ''; let groupId = 0; let faultInjected = false; let failing = false; let decisionCalls = 0; let sourceCalls = 0;
let delayedDraft = ''; let cancelled = false;
const reports: unknown[] = [];
const add = (text: string, id: string) => manager.store.insertMessage({ groupId, userId: 101, senderName: '合成用户',
  messageId: id, content: text, segments: [], isSelf: false });
AcpClient.prototype.prompt = async function (...args: Parameters<typeof originalPrompt>) {
  const text = args[1].filter((block): block is Extract<AcpContentBlock, { type: 'text' }> => block.type === 'text').map((block) => block.text).join('\n');
  const reviewing = text.includes('Review only this JSON data and the attached source frames:\n');
  const preparing = text.includes('Source data (no proposed draft):\n');
  if (preparing) sourceCalls++;
  if (reviewing) {
    decisionCalls++;
    if (currentCase === 'exhausted-recover' && failing) throw new AcpRequestTimeoutError('session/prompt', 60000); // injected, not observed model latency
    if (currentCase.startsWith('timeout-') && !faultInjected) {
      faultInjected = true;
      delayedDraft = JSON.parse(text.split('Review only this JSON data and the attached source frames:\n')[1]).draft;
      const result = await originalPrompt.apply(this, args); // real model completes, but its transport completion is deliberately withheld
      if (currentCase === 'timeout-cancel') { add('@Doge 取消刚才的问题，不需要回答了。', '900002'); cancelled = true; }
      originalLog(`[ReviewSmoke] injected withheld completion (${result}); waiting for the actual 60s stage deadline`);
      return await new Promise<string>(() => {}); // stage timeout must invalidate even a real PASS; isolated process is then disposed
    }
  }
  return originalPrompt.apply(this, args);
};
function save() {
  writeFileSync(join(dir, 'report.json'), JSON.stringify({ model: manager.config.model, realQqMessages: 0, codeHashes,
    hashesUnchanged: JSON.stringify(hashes()) === JSON.stringify(codeHashes), reports }, null, 2));
}
try {
  await manager.start();
  for (const [index, name] of wanted.entries()) {
    currentCase = name; groupId = 9910270 + index; faultInjected = false; failing = name === 'exhausted-recover';
    cancelled = false; delayedDraft = ''; sourceCalls = 0; decisionCalls = 0;
    manager.store.updateGroup(groupId, { enabled: true, groupName: `合成复核验收-${name}` });
    const question = name === 'role-play' ? '@Doge 摸摸狗头，今天挺乖呀。' : '@Doge 一公里是多少米？直接回答就好。';
    add(question, '900001');
    const runtime = manager.getRuntime(groupId); const start = Date.now(); const sendAt = outbound.length; const eventAt = events.length;
    originalLog(`[ReviewSmoke] ${name} starting`);
    await runtime.runTurn({ type: 'mention', detail: '合成用户明确提问' });
    const firstTurn = manager.store.recentTurns(groupId, 1)[0];
    const pendingAfterFirst = manager.store.pendingReplyRecoveries(groupId);
    const sentAfterFirst = outbound.length - sendAt;
    if (name === 'exhausted-recover') {
      if (!firstTurn?.error || !pendingAfterFirst.length || sentAfterFirst !== 0) throw new Error('Injected outage did not retain fail-closed delivery state');
      failing = false; // let the normal runtime backoff/retry schedule recover, without manually advancing the read cursor
      const deadline = Date.now() + 240000;
      while (Date.now() < deadline) {
        await Bun.sleep(500);
        if (!runtime.isRunning && !manager.store.hasPendingReplyRecovery(groupId)
          && manager.store.countAfter(groupId, manager.store.getGroup(groupId).lastSeenMessageRowId, true) === 0) break;
      }
    }
    const sends = outbound.slice(sendAt); const reviews = runtime.recentReplyReviews();
    const pending = manager.store.pendingReplyRecoveries(groupId);
    const turns = manager.store.recentTurns(groupId, 20);
    const passed = !runtime.isRunning && !pending.length && !turns[0]?.error
      && (name === 'timeout-cancel' ? cancelled && !sends.some((send) => JSON.stringify(send.message).includes(delayedDraft)) : sends.length === 1)
      && (!name.startsWith('timeout-') || faultInjected && decisionCalls >= 2);
    reports.push({ name, question, passed, elapsedMs: Date.now() - start, sourceCalls, decisionCalls, faultInjected,
      injectedFault: name.startsWith('timeout-') ? 'withheld first real decision completion until the host stage deadline' : name === 'exhausted-recover' ? 'typed transport timeout during both isolated review attempts until first turn ends' : null,
      sentAfterFirst, pendingAfterFirst, pending, sends, reviews, turns, events: events.slice(eventAt) });
    save(); originalLog(JSON.stringify({ name, passed, sends: sends.length, sourceCalls, decisionCalls, elapsedMs: Date.now() - start, report: join(dir, 'report.json') }));
    runtime.dispose();
    // Per-case teardown: do not hold five idle author workers in the production resource slice.
    const pool = Reflect.get(manager, 'isolated');
    const own = pool?.live?.get(groupId)?.spec as WorkerSpec | undefined;
    pool?.stopGroup(groupId);
    if (own) await disposeReplyReviewWorker(provider, own);
    if (!passed) process.exitCode = 1;
    if (JSON.stringify(hashes()) !== JSON.stringify(codeHashes)) throw new Error('Source changed during live evaluation');
  }
} finally {
  AcpClient.prototype.prompt = originalPrompt; console.log = originalLog;
  const pool = Reflect.get(manager, 'isolated');
  const workers: WorkerSpec[] = [...(pool?.live?.values() ?? [])].map((row: any) => row.spec);
  await manager.stop();
  for (const spec of workers) await disposeReplyReviewWorker(provider, spec);
  broker.stop(); db.close(); save();
}
