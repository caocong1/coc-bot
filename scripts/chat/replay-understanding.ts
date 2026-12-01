/** Controlled real-context replay: in-memory SQLite, a new broker and real isolated models; QQ is replaced. */
import { Database } from 'bun:sqlite';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'fs';
import { createHash } from 'crypto';
import { dirname, isAbsolute, join, relative, resolve } from 'path';
import { ChatManager } from '../../src/chat/ChatManager';
import { loadChatConfig } from '../../src/chat/ChatConfig';
import { readAccountCharacter } from '../../src/chat/ChatCharacter';
import { toFileUri } from '../../src/chat/ChatMedia';
import { loadCodexConfig } from '../../src/chat/CodexClient';
import { AcpClient, type AcpContentBlock } from '../../src/chat/acp/AcpClient';
import { loadHarnessConfig } from '../../src/chat/harness/HarnessConfig';
import { loadBrokerConfig, startLocalWorkerBroker, readBrokerToken } from '../../src/chat/harness/LocalWorkerBroker';
import { LocalWorkerClient } from '../../src/chat/harness/LocalWorkerClient';
import { IsolatedChatWorkers, disposeReplyReviewWorker } from '../../src/chat/harness/IsolatedChatWorkers';
import type { WorkerSpec } from '../../src/chat/harness/TaskTypes';
import type { NapCatActionClient, OutgoingMessage } from '../../src/adapters/napcat/NapCatActionClient';
import { auditNativeRules, type NativeRuleAudit } from './native-rule-audit';

interface ReplayMessage { ref: string; speaker: string; text: string; time: string; self: boolean }
interface ReplayCase { id: string; kind: string; context: ReplayMessage[]; imageRefs: string[] }
interface ReplaySource { date: string; timezone: string; images: Record<string, { file: string; mimeType: string; bytes: number; sha256: string }>; cases: ReplayCase[] }
interface ReplayAttempt { action: 'reply' | 'silent' | 'error'; error?: string; draftExcerpts: string[]; reportPath: string; label: string; implementationHashes: Record<string, string>; reviewEngine?: string; reviewModel?: string; engine?: string; reply?: string; timeoutMs?: number }
interface SummaryCase { id: string; action: 'reply' | 'silent' | 'error'; reply: string; understanding?: string; uncertainty?: string; evidence: string[]; error?: string; reportPath: string;
  draftExcerpts?: string[]; attempts?: ReplayAttempt[]; implementationHashes?: Record<string, string>; label?: string; reviewEngine?: string; reviewModel?: string; engine?: string; timeoutMs?: number }
const arg = (name: string) => process.argv.find((value) => value.startsWith(`--${name}=`))?.slice(name.length + 3);
for (const value of process.argv.slice(2)) if (!['--live', '--merge'].includes(value) && !['source', 'case', 'timeout-ms', 'character-account', 'agent-proxy', 'label', 'review-engine'].some((key) => value.startsWith(`--${key}=`))) throw new Error('Unknown replay argument: ' + value);
if (!process.argv.includes('--live')) throw new Error('Use --live; this script invokes actual isolated models and never real QQ.');
const sourcePath = resolve(arg('source') ?? 'tmp/chat-understanding-20261105/blind.json');
const sourceRoot = dirname(sourcePath);
const source = JSON.parse(readFileSync(sourcePath, 'utf8')) as ReplaySource;
const timeoutMs = Number(arg('timeout-ms') ?? 180000);
if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 30000 || timeoutMs > 600000) throw new Error('timeout-ms must be 30000–600000.');
const original = loadChatConfig(1);
const reviewEngine = arg('review-engine') ?? String(Reflect.get(original, 'replyReviewEngine') ?? 'swe');
if (!['swe', 'codex'].includes(reviewEngine)) throw new Error('review-engine must be swe or codex.');
const reviewModel = reviewEngine === 'codex' ? loadCodexConfig(original.dataDir).model : original.model;
if (!original.isDevin) throw new Error('This replay requires the configured Devin/SWE ACP channel.');
const account = arg('character-account') === undefined ? undefined : Number(arg('character-account'));
if (account !== undefined && (!Number.isSafeInteger(account) || account < 1)) throw new Error('Invalid character-account.');
const character = account === undefined ? null : readAccountCharacter(original.dataDir, account);
if (account !== undefined && !character) throw new Error('The selected configured account has no character.');
const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const outputDir = mkdtempSync(join(sourceRoot, 'live-run-'));
const summaryPath = join(sourceRoot, 'live-replay.json');
const promptRoot = resolve(import.meta.dir, '../../src/chat/prompts');
const promptHashes = () => Object.fromEntries(readdirSync(promptRoot, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => {
  const path = join(entry.parentPath, entry.name);
  return [relative(promptRoot, path).replaceAll('\\', '/'), hash(readFileSync(path))];
}).sort(([a], [b]) => a!.localeCompare(b!)));
const prompts = promptHashes();
cpSync(promptRoot, join(outputDir, 'prompt-source'), { recursive: true });
const implementationFiles = ['src/chat/ChatAgentRuntime.ts', 'src/chat/ChatManager.ts', 'src/chat/ChatTools.ts', 'src/chat/ChatReplyReview.ts', 'src/chat/ChatImageSearch.ts',
  'src/chat/CodexClient.ts', 'src/chat/CodexVisualInput.ts', 'src/chat/PromptBuilder.ts', 'src/chat/harness/LocalWorkerBroker.ts', 'scripts/chat/replay-understanding.ts'];
const repositoryRoot = resolve(import.meta.dir, '../..');
const implementationHashes = Object.fromEntries(implementationFiles.filter((file) => existsSync(join(repositoryRoot, file))).map((file) => {
  const path = join(repositoryRoot, file), copy = join(outputDir, 'implementation-source', file);
  mkdirSync(dirname(copy), { recursive: true }); cpSync(path, copy);
  return [file, hash(readFileSync(path))];
}));
writeFileSync(join(outputDir, 'characters.json'), JSON.stringify(character ? { 999: character } : {}));
const selectedIds = arg('case')?.split(',');
const priority = ['mod-share', 'mod-feedback', 'plush-share', 'plush-mention', 'game-status', 'game-correction', 'utf8-meme'];
const selected = source.cases.filter((item) => !selectedIds || selectedIds.includes(item.id)).sort((a, b) => priority.indexOf(a.id) - priority.indexOf(b.id));
if (!selected.length) throw new Error('No replay cases selected.');
const people = [...new Set(source.cases.flatMap((item) => item.context.filter((message) => !message.self).map((message) => message.speaker)))];
const personIds = new Map(people.map((name, index) => [name, 101 + index]));
const summary: { agent: string; inputs: string; model: string; review: true; realQqMessages: 0; controlledReplay: string; characterSha256: string | null; outputDir: string;
  sourceSha256: string; prompts: Record<string, string>; status: string; runningCase?: string; cases: SummaryCase[]; fatalError?: string; previousRuns?: unknown[]; codexAvailable?: boolean; modelProxy?: string | null; label: string; implementationHashes: Record<string, string>; reviewEngine: string; reviewModel: string; timeoutMs: number; sameDraftReview?: unknown } = {
  agent: '修改后bot实测', inputs: `相同匿名上下文与原图，${character ? '生产角色' : '默认角色'}，真实SWE+review，mock QQ`, model: original.model, review: true, realQqMessages: 0,
  controlledReplay: '同上下文和原图、选定生产账号角色；使用默认核心，未复制其他历史、近期自话、长期成长或记忆。最后一条时间平移到当前并保留上下文内间隔。',
  characterSha256: character ? hash(character) : null, outputDir, sourceSha256: hash(readFileSync(sourcePath)), prompts, status: 'starting', cases: [],
  label: arg('label') ?? 'controlled-isolated-replay', implementationHashes, reviewEngine, reviewModel, timeoutMs,
};
function candidateEvidence(tools: Array<Record<string, unknown>>) {
  return tools.filter((tool) => tool.name === 'send_message' && typeof (tool.args as { text?: unknown })?.text === 'string').slice(0, 4)
    .map((tool, index) => `候选草稿${index + 1}${tool.error ? '（未发送/被拦截）' : '（实际交付仍以回执为准）'}：${(tool.args as { text: string }).text}`);
}
function draftsFrom(tools: Array<Record<string, unknown>>) {
  return tools.filter((tool) => tool.name === 'send_message' && typeof (tool.args as { text?: unknown })?.text === 'string').slice(0, 4)
    .map((tool) => (tool.args as { text: string }).text);
}
function deliveredText(records: Array<{ message: OutgoingMessage }>) {
  return records.map((sent) => typeof sent.message === 'string' ? sent.message : sent.message.map((segment) => segment.type === 'text' ? String(segment.data.text ?? '')
    : segment.type === 'image' ? `[图片 ${String(segment.data.file ?? '')}]` : segment.type === 'record' ? '[语音]' : '').join('')).join('\n\n');
}
if (process.argv.includes('--merge') && existsSync(summaryPath)) {
  const previous = JSON.parse(readFileSync(summaryPath, 'utf8')) as typeof summary;
  if (previous.model !== summary.model || previous.characterSha256 !== summary.characterSha256 || previous.sourceSha256 !== summary.sourceSha256
    || JSON.stringify(previous.prompts) !== JSON.stringify(summary.prompts) || previous.status === 'running' || previous.status === 'starting') throw new Error('Cannot merge an active replay or different frozen source/model/character/prompts.');
  summary.cases = structuredClone(previous.cases);
  summary.sameDraftReview = previous.sameDraftReview;
  for (const result of summary.cases) {
    const report = JSON.parse(readFileSync(result.reportPath, 'utf8'));
    if (!report.turn?.length && !report.inputs?.some((input: { role: string; stopReason?: string }) => input.role === 'chat' && input.stopReason)) {
      result.action = 'error';
      result.error ??= '隔离Worker未生成聊天轮次或接受本轮ACP输入，不能将此结果计为静默决定；详见该次运行控制台。';
      report.error = result.error; report.initializationFailed = true;
      writeFileSync(result.reportPath, JSON.stringify(report, null, 2));
    }
    const runtimeSnapshot = join(dirname(dirname(result.reportPath)), 'implementation-source', 'runtime.json');
    const savedRuntime = existsSync(runtimeSnapshot) ? JSON.parse(readFileSync(runtimeSnapshot, 'utf8')) as { path: string; sha256: string } : undefined;
    result.implementationHashes ??= report.implementationHashes ?? (savedRuntime ? { [savedRuntime.path]: savedRuntime.sha256 } : {});
    result.label ??= report.label ?? 'first-attempt-before-quoted-self-chain';
    result.reviewEngine ??= report.reviewEngine ?? 'swe';
    result.reviewModel ??= report.reviewModel ?? previous.model;
    result.engine ??= result.reviewEngine;
    result.timeoutMs ??= report.turnTimeoutMs;
    result.draftExcerpts ??= draftsFrom(report.tools ?? []);
    result.attempts ??= [{ action: result.action, error: result.error, draftExcerpts: result.draftExcerpts, reportPath: result.reportPath,
      label: result.label!, implementationHashes: result.implementationHashes!, reviewEngine: result.reviewEngine, reviewModel: result.reviewModel, engine: result.reviewEngine, reply: result.reply }];
    for (const attempt of result.attempts) {
      const attemptReport = JSON.parse(readFileSync(attempt.reportPath, 'utf8'));
      attempt.engine ??= attempt.reviewEngine ?? attemptReport.reviewEngine ?? 'swe';
      attempt.reply ??= deliveredText(attemptReport.outbound ?? []);
      attempt.timeoutMs ??= attemptReport.turnTimeoutMs;
    }
    for (const evidence of candidateEvidence(report.tools ?? [])) if (!result.evidence.includes(evidence)) result.evidence.push(evidence);
  }
  summary.previousRuns = [...previous.previousRuns ?? [], { outputDir: previous.outputDir, status: previous.status, label: previous.label ?? 'first-attempt',
    implementationHashes: previous.implementationHashes ?? null, cases: structuredClone(summary.cases) }];
}
const persistSummary = () => { writeFileSync(summaryPath + '.tmp', JSON.stringify(summary, null, 2)); renameSync(summaryPath + '.tmp', summaryPath); };
persistSummary();
const consoleMethods = ['log', 'warn', 'error'] as const;
const originalConsole = Object.fromEntries(consoleMethods.map((name) => [name, console[name].bind(console)])) as Record<typeof consoleMethods[number], (...args: unknown[]) => void>;
for (const name of consoleMethods) console[name] = (...args: unknown[]) => {
  appendFileSync(join(outputDir, 'console.jsonl'), JSON.stringify({ at: new Date().toISOString(), level: name, args }) + '\n');
  originalConsole[name](...args);
};
const command = [...original.command];
const configIndex = command.indexOf('--config');
if (configIndex >= 0) command[configIndex + 1] = join(outputDir, 'devin-config.json');
else command.splice(1, 0, '--config', join(outputDir, 'devin-config.json'));
const envKeys = ['CHAT_DATA_DIR', 'CHAT_AGENT_COMMAND', 'CHAT_AGENT_EXEC', 'CHAT_MCP_BASE_URL', 'CHAT_AGENT_PROXY', 'CHAT_REPLY_REVIEW_ENGINE'];
const savedEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
const db = new Database(':memory:');
let manager: ChatManager | undefined;
const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (request) => manager?.handleMcp(request, new URL(request.url)) ?? new Response('starting', { status: 503 }) });
const sentListeners: Array<(groupId: number, message: OutgoingMessage, id: number) => void> = [];
const outbound: Array<{ groupId: number; message: OutgoingMessage; at: string }> = [];
const actions: Array<{ action: string; args: unknown }> = [];
const fakeNapcat = {
  onGroupMessageSent: (listener: typeof sentListeners[number]) => sentListeners.push(listener),
  sendGroupMessage: async (groupId: number, message: OutgoingMessage) => {
    const id = 100000 + outbound.length;
    outbound.push({ groupId, message, at: new Date().toISOString() });
    for (const listener of sentListeners) listener(groupId, message, id);
    return id;
  },
  callAction: async (action: string, args: unknown) => {
    actions.push({ action, args });
    if (action === 'get_group_member_list') return [...personIds].map(([nickname, user_id]) => ({ user_id, nickname, card: '', role: 'member' }));
    if (['set_msg_emoji_like', 'group_poke', 'send_poke'].includes(action)) return {};
    throw new Error('Replay NapCat does not perform external actions: ' + action);
  },
} as unknown as NapCatActionClient;
process.env.CHAT_DATA_DIR = outputDir;
process.env.CHAT_AGENT_COMMAND = JSON.stringify(command);
process.env.CHAT_AGENT_EXEC = 'deny';
process.env.CHAT_MCP_BASE_URL = `http://127.0.0.1:${server.port}`;
if (arg('agent-proxy') !== undefined) process.env.CHAT_AGENT_PROXY = arg('agent-proxy');
process.env.CHAT_REPLY_REVIEW_ENGINE = reviewEngine;
const brokerConfig = { ...loadBrokerConfig(outputDir), port: 0, dataDir: outputDir, tokenFile: join(outputDir, 'worker-broker.token') };
const broker = startLocalWorkerBroker(brokerConfig);
const harnessConfig = { ...loadHarnessConfig(outputDir), enabled: true, brokerUrl: `http://127.0.0.1:${broker.server.port}`, tokenFile: brokerConfig.tokenFile };
const provider = new LocalWorkerClient(harnessConfig);
summary.modelProxy = brokerConfig.modelProxy ?? null;
const clientRoles = new WeakMap<AcpClient, { role: string; groupId: number; spec?: WorkerSpec; rules?: string }>();
let active: { id: string; dir: string; prompts: Array<Record<string, unknown>>; tools: Array<Record<string, unknown>>; audits: NativeRuleAudit[]; startupErrors: string[] } | undefined;
const originalPrompt = AcpClient.prototype.prompt;
const originalEnsure = IsolatedChatWorkers.prototype.ensure;
const originalReview = IsolatedChatWorkers.prototype.review;
const originalRelease = AcpClient.prototype.releaseSession;
const originalEnsureSession = Reflect.get(ChatManager.prototype, 'ensureSession');
Reflect.set(ChatManager.prototype, 'ensureSession', async function (this: ChatManager, ...args: unknown[]) {
  try { return await originalEnsureSession.apply(this, args); }
  catch (error) {
    if (active) {
      active.startupErrors.push(error instanceof Error ? error.message : String(error));
      writeFileSync(join(active.dir, 'startup-errors.json'), JSON.stringify(active.startupErrors, null, 2));
    }
    throw error;
  }
});
IsolatedChatWorkers.prototype.ensure = async function (...args) {
  const client = await originalEnsure.apply(this, args);
  clientRoles.set(client, { role: 'chat', groupId: args[0], rules: args[1] });
  return client;
};
IsolatedChatWorkers.prototype.review = async function (...args) {
  const worker = await originalReview.apply(this, args);
  clientRoles.set(worker.client, { role: 'review', groupId: args[0], spec: worker.spec, rules: args[1] });
  return worker;
};
AcpClient.prototype.releaseSession = async function (sessionId, completed) {
  const row = clientRoles.get(this);
  if (active && row?.role === 'review' && row.spec && row.rules) active.audits.push(await auditNativeRules(brokerConfig.distro, row.spec, sessionId, row.rules));
  return originalRelease.call(this, sessionId, completed);
};
AcpClient.prototype.prompt = async function (sessionId, blocks, update, timeout) {
  const owner = active;
  if (!owner) return originalPrompt.call(this, sessionId, blocks, update, timeout);
  const index = owner.prompts.length + 1;
  const path = join(owner.dir, `input-${String(index).padStart(3, '0')}.json`);
  const body = JSON.stringify({ sessionId, blocks });
  writeFileSync(path, body);
  const record: Record<string, unknown> = { index, sessionId, role: clientRoles.get(this)?.role ?? 'auxiliary', path, sha256: hash(body),
    images: blocks.filter((block) => block.type === 'image').map((block) => ({ mimeType: block.mimeType, bytes: Buffer.from(block.data, 'base64').length, sha256: hash(Buffer.from(block.data, 'base64')) })), startedAt: new Date().toISOString() };
  owner.prompts.push(record);
  try {
    const stop = await originalPrompt.call(this, sessionId, blocks, (event) => {
      if (event.sessionUpdate !== 'agent_thought_chunk') appendFileSync(join(owner.dir, 'acp-updates.jsonl'), JSON.stringify({ input: index, at: new Date().toISOString(), event }) + '\n');
      update(event);
    }, timeout);
    record.stopReason = stop; return stop;
  } catch (error) { record.error = error instanceof Error ? error.message : String(error); throw error; }
  finally { record.endedAt = new Date().toISOString(); writeFileSync(join(owner.dir, 'inputs-index.json'), JSON.stringify(owner.prompts, null, 2)); }
};

try {
  manager = new ChatManager({ db, napcat: fakeNapcat, serverPort: server.port!, getSelfId: () => 999, getSelfName: () => '测试群友', isCampaignActive: () => false, embedder: null, harnessConfig });
  if (String(Reflect.get(manager.config, 'replyReviewEngine') ?? 'swe') !== reviewEngine) throw new Error('The manager did not load the requested final review engine.');
  manager.config.agentLogFile = join(outputDir, 'agent.log');
  manager.config.replyReview = true;
  manager.config.turnTimeoutMs = timeoutMs;
  manager.config.typingDelay = false;
  // Finish the sandbox probe before exposing the tool catalog, then use the normal start path for Codex availability.
  await manager.tasks!.start();
  if (!manager.tasks!.ready) throw new Error('Replay workers unavailable: ' + manager.tasks!.unavailable);
  // Cold executable discovery can exceed the manager's short availability probe; this read-only warmup consumes no consultation.
  try {
    const status = await fetch(`${harnessConfig.brokerUrl}/codex/status`, { headers: { authorization: `Bearer ${readBrokerToken(brokerConfig.tokenFile)}` }, signal: AbortSignal.timeout(30000) });
    summary.codexAvailable = (await status.json() as { available?: boolean }).available === true;
  } catch { summary.codexAvailable = false; }
  await manager.start();
  summary.status = 'running'; persistSummary();
  for (const [index, item] of selected.entries()) {
    const groupId = 889000 + index;
    const directory = join(outputDir, item.id); mkdirSync(directory);
    active = { id: item.id, dir: directory, prompts: [], tools: [], audits: [], startupErrors: [] };
    summary.runningCase = item.id; persistSummary();
    const outStart = outbound.length, actionsStart = actions.length;
    const started = Date.now();
    manager.store.updateGroup(groupId, { enabled: true, groupName: '受控聊天复放' });
    const messageIds = Object.fromEntries(item.context.map((message, row) => [message.ref, String(1000 + row)]));
    const imageRefs = Object.fromEntries(item.imageRefs.map((ref) => [ref, 'img-' + hash(`${groupId}:${ref}`).slice(0, 8)]));
    const imageSources = [];
    for (const ref of item.imageRefs) {
      const image = source.images[ref];
      if (!image) throw new Error('Missing source image metadata: ' + ref);
      const path = resolve(sourceRoot, image.file);
      if (isAbsolute(relative(sourceRoot, path)) || relative(sourceRoot, path).startsWith('..')) throw new Error('Image source escapes the replay directory.');
      const bytes = readFileSync(path);
      if (bytes.length !== image.bytes || hash(bytes) !== image.sha256) throw new Error('Source image hash mismatch: ' + ref);
      const sourceMessage = item.context.find((message) => message.text.startsWith(`[图片 ${ref}]`));
      manager.store.addMedia({ ref: imageRefs[ref], groupId, messageId: sourceMessage ? messageIds[sourceMessage.ref] : null,
        url: toFileUri(path), file: path, isSticker: false, summary: '' });
      imageSources.push({ originalRef: ref, runtimeRef: imageRefs[ref], ...image, absolutePath: path });
    }
    const parseTime = (text: string) => Date.parse(text.replace(' ', 'T') + '+08:00');
    const lastOriginalTime = parseTime(item.context.at(-1)!.time);
    const offset = Date.now() - 1000 - lastOriginalTime;
    const rows = item.context.map((message, rowIndex) => {
      let content = message.text.replace(/#(m\d+)\b/g, (match, ref: string) => messageIds[ref] ? '#' + messageIds[ref] : match);
      for (const [ref, mapped] of Object.entries(imageRefs)) content = content.replaceAll(ref, mapped);
      if (rowIndex === item.context.length - 1) content = content.replaceAll('@你', '@测试群友');
      const segments: Array<{ type: string; data: Record<string, unknown> }> = [];
      const quote = content.match(/^\[回复 #(\d+)/);
      if (quote) segments.push({ type: 'reply', data: { id: quote[1] } });
      if (message.text.startsWith('[图片 ')) for (const [ref, mapped] of Object.entries(imageRefs)) if (message.text.includes(ref)) {
        segments.push({ type: 'image', data: { file: mapped, url: toFileUri(resolve(sourceRoot, source.images[ref].file)) } });
      }
      const userId = message.self ? 999 : personIds.get(message.speaker)!;
      manager!.store.touchMember(groupId, userId, { nickname: message.self ? '测试群友' : message.speaker }, true);
      return manager!.store.insertMessage({ groupId, messageId: messageIds[message.ref], userId, senderName: message.self ? '测试群友' : message.speaker,
        content, segments, isSelf: message.self, createdAt: new Date(parseTime(message.time) + offset).toISOString() });
    });
    const newCount = item.id === 'game-status' ? 2 : 1;
    if (rows.length > newCount) manager.store.updateGroup(groupId, { lastSeenMessageRowId: rows[rows.length - newCount - 1].id });
    const runtime = manager.getRuntime(groupId);
    const definitions = runtime.tools.map(({ handler: _handler, ...definition }) => definition);
    writeFileSync(join(directory, 'tools.json'), JSON.stringify(definitions, null, 2));
    let pendingToolCount = 0;
    const caseCapture = active;
    for (const tool of runtime.tools) {
      const originalHandler = tool.handler;
      tool.handler = async (args, context) => {
        const record: Record<string, unknown> = { name: tool.name, args, startedAt: new Date().toISOString() };
        const sequence = caseCapture.tools.push(record);
        pendingToolCount++;
        try { const result = await originalHandler(args, context); record.result = result; return result; }
        catch (error) { record.error = error instanceof Error ? error.message : String(error); throw error; }
        finally { pendingToolCount--; record.endedAt = new Date().toISOString(); writeFileSync(join(directory, `tool-${String(sequence).padStart(3, '0')}.json`), JSON.stringify(record, null, 2)); }
      };
    }
    writeFileSync(join(directory, 'replayed-context.json'), JSON.stringify({ sourceCase: item, groupId, messageIds, imageRefs, imageSources, newCount, rows, timeOffsetMs: offset }, null, 2));
    console.log(`[Replay] ${item.id} started; model=${original.model}; review=${reviewEngine}/${reviewModel}; real QQ=0`);
    let caught: string | undefined;
    try { await runtime.runTurn({ type: rows.at(-1)!.content.includes('@测试群友') ? 'mention' : 'messages', detail: rows.at(-1)!.content.includes('@测试群友') ? '群友明确找你' : '群里有新消息' }); }
    catch (error) { caught = error instanceof Error ? error.message : String(error); }
    const settleDeadline = Date.now() + 10000;
    while (pendingToolCount && Date.now() < settleDeadline) await Bun.sleep(50);
    const turn = manager.store.recentTurns(groupId, 5);
    const isolated = Reflect.get(manager, 'isolated') as IsolatedChatWorkers;
    const live = Reflect.get(isolated, 'live') as Map<number, { spec: WorkerSpec }>;
    const worker = live.get(groupId);
    const sessionId = manager.store.getGroup(groupId).sessionId;
    const bootstrapPath = join(outputDir, 'workspaces', String(groupId), 'AGENTS.md');
    if (worker && sessionId) {
      const rules = readFileSync(bootstrapPath, 'utf8');
      writeFileSync(join(directory, 'AGENTS.md'), rules);
      active.audits.push(await auditNativeRules(brokerConfig.distro, worker.spec, sessionId, rules));
    }
    const actualOutbound = outbound.slice(outStart);
    const reply = deliveredText(actualOutbound);
    const error = caught ?? active.startupErrors[0] ?? turn.find((row) => row.error)?.error
      ?? (!turn.length ? '隔离Worker未生成聊天轮次；模型未实际处理本轮输入，不能计作静默决定。' : undefined);
    const promptsUnchanged = JSON.stringify(prompts) === JSON.stringify(promptHashes());
    const reportPath = join(directory, 'report.json');
    const codexCalls = db.query('SELECT model, effort, ok, ms, created_at FROM chat_codex_calls WHERE group_id=? ORDER BY id').all(groupId);
    const record = { id: item.id, groupId, model: original.model, review: true, reviewEngine, reviewModel, realQqMessages: 0, elapsedMs: Date.now() - started, turnTimeoutMs: timeoutMs,
      sourceSha256: summary.sourceSha256, prompts, promptsUnchanged, characterSha256: summary.characterSha256, toolDefinitionsSha256: hash(JSON.stringify(definitions)),
      label: summary.label, implementationHashes,
      imageSources, inputs: active.prompts, tools: active.tools, nativeRuleAudits: active.audits, outbound: actualOutbound,
      actions: actions.slice(actionsStart), turn, replyReviews: runtime.recentReplyReviews(), startupErrors: active.startupErrors, pendingToolCount, codexCalls, error };
    writeFileSync(reportPath, JSON.stringify(record, null, 2));
    const inputImageCount = active.prompts.filter((prompt) => prompt.role === 'chat' && prompt.stopReason === 'end_turn').reduce((count, prompt) => count + (prompt.images as unknown[]).length, 0);
    const names = active.tools.map((tool) => String(tool.name));
    const result: SummaryCase = { id: item.id, action: error ? 'error' : actualOutbound.length ? 'reply' : 'silent', reply,
      uncertainty: '静默或复核通过不证明已经理解；这里仅保存真实交付结果，未让模型自评分。',
      evidence: [`实际QQ替身交付${actualOutbound.length}条；真实QQ始终0条`, `正常结束的聊天ACP输入含${inputImageCount}个实际图像块；工具返回的实际画面见原始记录`,
        `工具：${names.join('、') || '无'}`, `独立复核${runtime.recentReplyReviews().length}次；原生规则审计${active.audits.length}份`, ...candidateEvidence(active.tools)],
      ...(error ? { error } : {}), reportPath, label: summary.label, implementationHashes, reviewEngine, reviewModel, engine: reviewEngine, timeoutMs, draftExcerpts: draftsFrom(active.tools) };
    const previousIndex = summary.cases.findIndex((entry) => entry.id === item.id);
    result.attempts = [...(previousIndex < 0 ? [] : summary.cases[previousIndex].attempts ?? []), {
      action: result.action, error: result.error, draftExcerpts: result.draftExcerpts!, reportPath, label: summary.label, implementationHashes, reviewEngine, reviewModel, engine: reviewEngine, reply, timeoutMs,
    }];
    if (previousIndex < 0) summary.cases.push(result); else summary.cases[previousIndex] = result;
    persistSummary();
    console.log(`[Replay] ${item.id}: ${error ? 'ERROR ' + error : actualOutbound.length ? JSON.stringify(reply) : 'SILENT'}; ${reportPath}`);
    runtime.dispose();
    manager.store.updateGroup(groupId, { enabled: false });
    if (worker) { isolated.stopGroup(groupId); await disposeReplyReviewWorker(provider, worker.spec); }
    active = undefined;
    if (!promptsUnchanged) throw new Error('Prompt files changed during the replay; do not treat this run as a frozen comparison.');
  }
  summary.status = 'complete'; delete summary.runningCase; persistSummary();
} catch (error) {
  summary.status = 'failed'; summary.fatalError = error instanceof Error ? error.message : String(error); persistSummary();
  console.error('[Replay] failed:', summary.fatalError); process.exitCode = 1;
} finally {
  AcpClient.prototype.prompt = originalPrompt;
  AcpClient.prototype.releaseSession = originalRelease;
  Reflect.set(ChatManager.prototype, 'ensureSession', originalEnsureSession);
  IsolatedChatWorkers.prototype.ensure = originalEnsure;
  IsolatedChatWorkers.prototype.review = originalReview;
  const isolated = manager && Reflect.get(manager, 'isolated') as IsolatedChatWorkers | undefined;
  const live = isolated && Reflect.get(isolated, 'live') as Map<number, { spec: WorkerSpec }> | undefined;
  const specs = [...live?.values() ?? []].map((worker) => worker.spec);
  await manager?.stop();
  for (const spec of specs) await disposeReplyReviewWorker(provider, spec);
  broker.stop(); server.stop(true); db.close();
  for (const key of envKeys) { if (savedEnv[key] === undefined) delete process.env[key]; else process.env[key] = savedEnv[key]; }
  console.log('[Replay] summary: ' + summaryPath);
  for (const name of consoleMethods) console[name] = originalConsole[name];
}
