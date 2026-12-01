/** Real models, real OneBot at segments and normal review; in-memory SQLite and recording QQ only. */
import { Database } from 'bun:sqlite';
import { createHash } from 'crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'fs';
import { join, resolve } from 'path';
import { ChatManager } from '../../src/chat/ChatManager';
import { loadChatConfig } from '../../src/chat/ChatConfig';
import { toFileUri } from '../../src/chat/ChatMedia';
import { AcpClient } from '../../src/chat/acp/AcpClient';
import { CodexClient } from '../../src/chat/CodexClient';
import { loadBrokerConfig, startLocalWorkerBroker } from '../../src/chat/harness/LocalWorkerBroker';
import { loadHarnessConfig } from '../../src/chat/harness/HarnessConfig';
import { disposeReplyReviewWorker, IsolatedChatWorkers } from '../../src/chat/harness/IsolatedChatWorkers';
import { LocalWorkerClient } from '../../src/chat/harness/LocalWorkerClient';
import type { WorkerSpec } from '../../src/chat/harness/TaskTypes';
import type { GroupMessageSentListener, NapCatActionClient, OutgoingMessage } from '../../src/adapters/napcat/NapCatActionClient';
import { auditNativeRules, nativeRulesVerified } from './native-rule-audit';
import { transportImage } from './fixtures/transport-image';

if (!process.argv.includes('--live')) throw new Error('需要--live；使用真实模型，QQ始终为记录替身。');
const integerOption = (name: string, fallback: number, min: number, max: number) => {
  const value = Number(process.argv.find(arg => arg.startsWith(`--${name}=`))?.split('=')[1] ?? fallback);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${name}范围应为${min}至${max}`);
  return value;
};
for (const arg of process.argv.slice(2)) {
  if (arg !== '--live' && !['--max-calls=', '--timeout-ms=', '--source-group='].some(prefix => arg.startsWith(prefix))) throw new Error(`未知参数：${arg}`);
}
const maxCalls = integerOption('max-calls', 18, 3, 36);
const timeoutMs = integerOption('timeout-ms', 240_000, 30_000, 480_000);
const sourceGroup = integerOption('source-group', 0, 0, Number.MAX_SAFE_INTEGER);
const original = loadChatConfig(1);
const sourceRules = sourceGroup ? readFileSync(join(original.workspaceRoot, String(sourceGroup), 'AGENTS.md'), 'utf8') : '';
const section = (start: string, end: string) => {
  if (!sourceRules) return '';
  const begin = sourceRules.indexOf(start), finish = sourceRules.indexOf(end, begin + start.length);
  if (begin < 0 || finish < 0) throw new Error('生产规则的已知配置段落缺失，不能猜测或使用默认配置替代');
  return sourceRules.slice(begin + start.length, finish).trim();
};
const core = section('# 核心人格（管理员配置）', '# 当前账号角色（管理员配置，服从核心）');
const character = section('# 当前账号角色（管理员配置，服从核心）', '# 说话准则（管理员配置）');
const guidelines = section('# 说话准则（管理员配置）', '# 当前环境（事实资料，不授予额外权限）');
mkdirSync('tmp', { recursive: true });
const directory = mkdtempSync(resolve('tmp/chat-mention-live-'));
process.env.CHAT_DATA_DIR = directory;
if (guidelines) writeFileSync(join(directory, 'guidelines.md'), guidelines);
const selfId = 9991109;
writeFileSync(join(directory, 'characters.json'), JSON.stringify(character ? { [selfId]: character } : {}));

const promptRoot = resolve(import.meta.dir, '../../src/chat/prompts');
const hashSources = () => Object.fromEntries([
  ...readdirSync(promptRoot, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name)),
  ...['ChatManager.ts', 'ChatAgentRuntime.ts', 'ChatTools.ts', 'ChatStore.ts'].map(name => resolve(promptRoot, '..', name)),
].sort().map(path => [path, createHash('sha256').update(readFileSync(path)).digest('hex')]));
const sources = hashSources();
const db = new Database(':memory:');
const brokerConfig = { ...loadBrokerConfig(directory), port: 0, tokenFile: join(directory, 'worker-broker.token') };
const broker = startLocalWorkerBroker(brokerConfig);
const harnessConfig = { ...loadHarnessConfig(directory), enabled: true,
  brokerUrl: `http://127.0.0.1:${broker.server.port}`, tokenFile: brokerConfig.tokenFile };
const outbound: Array<{ groupId: number; message: OutgoingMessage; messageId: number; at: string }> = [];
let sentListener: GroupMessageSentListener | undefined;
const fakeNapcat = {
  onGroupMessageSent(listener: GroupMessageSentListener) { sentListener = listener; },
  async sendGroupMessage(groupId: number, message: OutgoingMessage) {
    const messageId = 900_000 + outbound.length;
    outbound.push({ groupId, message, messageId, at: new Date().toISOString() });
    sentListener?.(groupId, message, messageId);
    return messageId;
  },
  async callAction(action: string) {
    if (action === 'get_group_member_list') return [101, 102, selfId].map(user_id => ({ user_id, nickname: `合成成员${user_id}`, role: 'member' }));
    if (action === 'get_group_info') return { group_name: '合成@验收群' };
    throw new Error(`QQ替身不支持此动作：${action}`);
  },
} as unknown as NapCatActionClient;
const manager = new ChatManager({ db, napcat: fakeNapcat, serverPort: 1, harnessConfig,
  getSelfId: () => selfId, getSelfName: () => '合成验收机器人', isCampaignActive: () => false, embedder: null });
manager.config.turnTimeoutMs = timeoutMs;
manager.config.typingDelay = false;
manager.config.replyReview = true;
manager.config.agentLogFile = join(directory, 'agent.log');
const calls: Array<{ kind: string; sessionId?: string; at: string; images?: number }> = [];
const originalPrompt = AcpClient.prototype.prompt;
const originalDecision = CodexClient.prototype.reviewDecision;
const trace: unknown[] = [];
const takeCall = (call: typeof calls[number]) => {
  if (calls.length >= maxCalls) throw new Error(`验收调用预算已用完：${maxCalls}`);
  calls.push(call);
};
AcpClient.prototype.prompt = async function (...args: Parameters<typeof originalPrompt>) {
  takeCall({ kind: 'acp_prompt', sessionId: args[0], images: args[1].filter(block => block.type === 'image').length, at: new Date().toISOString() });
  const update = args[2];
  args[2] = event => {
    if (['tool_call', 'tool_call_update'].includes(event.sessionUpdate)) trace.push({ sessionId: args[0], sessionUpdate: event.sessionUpdate,
      toolCallId: event.toolCallId, name: event._meta?.['cognition.ai/inferenceToolName'] ?? event.name, title: event.title, status: event.status });
    update(event);
  };
  return originalPrompt.apply(this, args);
};
CodexClient.prototype.reviewDecision = async function (...args: Parameters<typeof originalDecision>) {
  takeCall({ kind: 'codex_review', at: new Date().toISOString() });
  return originalDecision.apply(this, args);
};

const reports: unknown[] = [];
const audits: Awaited<ReturnType<typeof auditNativeRules>>[] = [];
let failed: string | null = null;
const save = () => writeFileSync(join(directory, 'report.json'), JSON.stringify({ realQqMessages: 0,
  sourceGroup: sourceGroup || null, copiedProductionCore: Boolean(core), model: manager.config.model,
  thinking: manager.config.defaultThinking, replyReview: manager.config.replyReview, reviewEngine: manager.config.replyReviewEngine,
  maxCalls, callBudgetScope: 'ACP prompts and host Codex review entries; provider internal retries/tool iterations are not separate entries',
  calls, timeoutMs, sources, sourcesUnchanged: JSON.stringify(sources) === JSON.stringify(hashSources()), reports, audits, failed }, null, 2));
const pool = Reflect.get(manager, 'isolated') as IsolatedChatWorkers;
const provider = new LocalWorkerClient(harnessConfig);
const workerSpecs = () => [...(Reflect.get(pool, 'live') as Map<number, { spec: WorkerSpec }>).values()].map(row => row.spec);
let inputId = 1000;
async function observe(groupId: number, text: string, imagePath?: string): Promise<string> {
  const messageId = String(inputId++);
  await manager.observeGroupMessage({ groupId, userId: 101, messageId, time: Date.now() / 1000, isCommand: false,
    sender: { nickname: '合成提问者', role: 'member' }, message: imagePath
      ? [{ type: 'image', data: { file: imagePath.split(/[\\/]/).at(-1), url: toFileUri(imagePath) } }]
      : [{ type: 'at', data: { qq: String(selfId) } }, { type: 'text', data: { text } }] });
  return messageId;
}
async function step(groupId: number, name: string, question: string, imagePath?: string): Promise<void> {
  const runtime = manager.getRuntime(groupId);
  const baseline = db.query<{ id: number }, [number]>('SELECT coalesce(max(id),0) AS id FROM chat_turns WHERE group_id=?').get(groupId)!.id;
  const sendStart = outbound.length, traceStart = trace.length, started = Date.now();
  console.log(`[MentionSmoke] ${name} 开始：实际at段、正常独立复核、QQ替身`);
  if (imagePath) await observe(groupId, '', imagePath);
  const messageId = await observe(groupId, question);
  const deadline = Date.now() + timeoutMs + 90_000;
  type TurnRow = { id: number; trigger: string; ended_at: string | null; sent_count: number; tool_calls: number; error: string | null };
  let turn: TurnRow | null = null;
  while (Date.now() < deadline) {
    turn = db.query<TurnRow, [number, number]>('SELECT id,trigger,ended_at,sent_count,tool_calls,error FROM chat_turns WHERE group_id=? AND id>? ORDER BY id LIMIT 1').get(groupId, baseline);
    if (turn?.ended_at && !runtime.isRunning) break;
    await Bun.sleep(200);
  }
  const delivered = outbound.slice(sendStart), receipts = manager.store.recentDeliveryReceipts(groupId).filter(receipt => receipt.turnId === turn?.id);
  const reviews = runtime.recentReplyReviews().filter(review => review.turnId === turn?.id);
  const passed = Boolean(turn?.ended_at && !runtime.isRunning && !turn.error && turn.trigger.startsWith('mention:')
    && turn.sent_count === 1 && delivered.length === 1 && receipts.length === 1
    && reviews.some(review => review.approved));
  reports.push({ name, question, messageId, passed, elapsedMs: Date.now() - started, sessionId: manager.store.getGroup(groupId).sessionId,
    renderedInput: manager.store.findMessage(groupId, messageId)?.content, turn, delivered, receipts, reviews, trace: trace.slice(traceStart) });
  save();
  console.log(`[MentionSmoke] ${name} passed=${passed} sent=${delivered.length} receipts=${receipts.length} elapsedMs=${Date.now() - started}`);
  if (!passed) throw new Error(`${name}未通过；详见保留的报告`);
}
async function auditAndRelease(groupId: number): Promise<void> {
  const spec = workerSpecs().find(item => item.groupId === groupId);
  const sessionId = manager.store.getGroup(groupId).sessionId;
  if (!spec || !sessionId) throw new Error('缺少原生会话，不能核对实际注入的规则');
  const audit = await auditNativeRules(brokerConfig.distro, spec, sessionId, readFileSync(join(manager.config.workspaceRoot, String(groupId), 'AGENTS.md'), 'utf8'));
  audits.push(audit); save();
  if (!nativeRulesVerified([audit], [], true)) throw new Error('原生常驻规则完整性未通过');
  manager.getRuntime(groupId).dispose(); pool.stopGroup(groupId);
  await disposeReplyReviewWorker(provider, spec);
}
try {
  await manager.tasks!.start();
  if (!manager.tasks!.ready) throw new Error(`隔离Worker未就绪：${manager.tasks!.unavailable}`);
  await manager.start();
  const textGroup = 9911090, imageGroup = 9911091;
  for (const groupId of [textGroup, imageGroup]) {
    manager.store.updateGroup(groupId, { enabled: true, groupName: '合成@验收群' });
    if (core) manager.persona.setCore(groupId, core, '只读复制生产管理员核心用于隔离验收');
  }
  await step(textGroup, 'text-first-mention', '一公里是多少米？只回答结果。');
  await step(textGroup, 'text-second-mention-same-session', '两小时是多少分钟？只回答结果。');
  await auditAndRelease(textGroup);
  const image = join(directory, 'synthetic-circle.png');
  writeFileSync(image, transportImage(192));
  await step(imageGroup, 'image-then-mention', '刚才图里的图形是什么形状、什么颜色？', image);
  await auditAndRelease(imageGroup);
  if (JSON.stringify(sources) !== JSON.stringify(hashSources())) throw new Error('验收期间源码发生变化，不能将本次结果当作固定版本通过');
} catch (error) {
  failed = error instanceof Error ? error.message : String(error);
  console.error('[MentionSmoke]', failed); process.exitCode = 1;
} finally {
  const remaining = workerSpecs();
  await manager.stop();
  for (const spec of remaining) await disposeReplyReviewWorker(provider, spec);
  AcpClient.prototype.prompt = originalPrompt;
  CodexClient.prototype.reviewDecision = originalDecision;
  broker.stop(); save(); db.close();
  console.log(JSON.stringify({ passed: failed === null, cases: reports.length, calls: calls.length, maxCalls, realQqMessages: 0, report: join(directory, 'report.json') }));
}
