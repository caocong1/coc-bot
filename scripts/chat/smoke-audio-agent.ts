/** Real chat author + independent reviewer + offline TTS. QQ is a loopback OneBot recorder. */
import { Database } from 'bun:sqlite';
import { mkdirSync, mkdtempSync, readFileSync } from 'fs';
import { createHash } from 'crypto';
import { join, resolve } from 'path';
import { ChatManager } from '../../src/chat/ChatManager';
import { loadChatAudioConfig } from '../../src/chat/ChatAudioConfig';
import { readAccountCharacter } from '../../src/chat/ChatCharacter';
import { AcpClient, type AcpUpdate } from '../../src/chat/acp/AcpClient';
import { NapCatActionClient } from '../../src/adapters/napcat/NapCatActionClient';
import { loadBrokerConfig, startLocalWorkerBroker } from '../../src/chat/harness/LocalWorkerBroker';
import { loadHarnessConfig } from '../../src/chat/harness/HarnessConfig';
import { LocalWorkerClient } from '../../src/chat/harness/LocalWorkerClient';
import { disposeReplyReviewWorker } from '../../src/chat/harness/IsolatedChatWorkers';
import type { WorkerSpec } from '../../src/chat/harness/TaskTypes';

if (!process.argv.includes('--live')) throw new Error('Use --live for actual chat model calls. Speech is local; no real QQ sends.');
const originalDataDir = resolve(process.env.CHAT_DATA_DIR || 'data/chat');
const local = loadChatAudioConfig(originalDataDir).tts.local;
const tianjin = process.argv.includes('--tianjin');
const selectedCases = process.argv.find((arg) => arg.startsWith('--case='))?.slice('--case='.length).split(',');
const sourceAccount = process.argv.find((arg) => arg.startsWith('--character-account='))?.split('=')[1];
if (sourceAccount && (!/^\d+$/.test(sourceAccount) || !Number.isSafeInteger(Number(sourceAccount)) || Number(sourceAccount) <= 0)) throw new Error('Invalid character account');
if (tianjin && !sourceAccount) throw new Error('--tianjin needs --character-account=<operator-configured QQ>; real QQ remains unused');
mkdirSync('tmp', { recursive: true });
const directory = mkdtempSync(resolve('tmp/audio-agent-'));
Object.assign(process.env, { CHAT_DATA_DIR: directory, CHAT_REPLY_REVIEW: 'true', CHAT_TYPING_DELAY: 'false',
  CHAT_TTS_PROVIDER: 'local', CHAT_TTS_PYTHON: local.python, CHAT_TTS_MODEL_DIR: local.modelDir,
  ...(local.designModelDir ? { CHAT_TTS_DESIGN_MODEL_DIR: local.designModelDir } : {}),
  ...(local.cosyvoice ? { CHAT_COSYVOICE_PYTHON: local.cosyvoice.python, CHAT_COSYVOICE_MODEL_DIR: local.cosyvoice.modelDir,
    CHAT_COSYVOICE_SOURCE_DIR: local.cosyvoice.sourceDir, CHAT_COSYVOICE_REFERENCE_FILE: local.cosyvoice.referenceFile,
    CHAT_COSYVOICE_REFERENCE_TEXT: local.cosyvoice.referenceText, CHAT_COSYVOICE_REFERENCE_SHA256: local.cosyvoice.referenceSha256 } : {}),
  CHAT_WORKER_TOKEN_FILE: join(directory, 'worker-broker.token') });
const character = sourceAccount ? readAccountCharacter(originalDataDir, Number(sourceAccount))
  : '日常扮演能说人话、通人性的狗，平和平实、简短，真实身份仍是AI bot；正事认真，轻松时自然相处。';
if (!character) throw new Error('Requested account has no configured character');
await Bun.write(join(directory, 'characters.json'), JSON.stringify({ 999028: character }));
const files = ['src/chat/ChatAgentRuntime.ts', 'src/chat/ChatAudio.ts', 'src/chat/ChatAudioTools.ts', 'src/chat/LocalChatTts.ts',
  'src/adapters/napcat/NapCatActionClient.ts',
  'src/chat/ChatAudioConfig.ts', 'src/chat/ChatAudioTypes.ts', 'src/chat/ChatManager.ts', 'src/chat/mcp/McpHttpServer.ts',
  'src/chat/ProxyUtil.ts', 'src/chat/harness/LocalWorkerBroker.ts', 'src/chat/harness/LocalWorkerClient.ts',
  'scripts/chat/tts/synthesize.py', 'scripts/chat/tts/cosyvoice.py', 'scripts/chat/sandbox/harness-mcp.ts', 'scripts/chat/sandbox/transport.py', 'scripts/chat/smoke-audio-agent.ts',
  'src/chat/ChatReplyReview.ts', 'src/chat/PromptBuilder.ts', 'src/chat/prompts/turn.md',
  'src/chat/prompts/skills/conversation/SKILL.md', 'src/chat/prompts/skills/delivery/SKILL.md', 'src/chat/prompts/skills/reply-review/SKILL.md', 'src/chat/prompts/skills/reply-basis/SKILL.md'];
const hashes = () => Object.fromEntries(files.map((path) => [path, createHash('sha256').update(readFileSync(path)).digest('hex')]));
const sourceHashes = hashes();
const wire: Array<{ group: number; type: string; name: string; bytes: number; id: number; text?: string }> = [];
// Keep this in-process fake endpoint independent of idle pooled sockets during long model turns.
// Production NapCat and its client/retry behavior are unchanged.
const respond = (body: unknown) => Response.json(body, { headers: { connection: 'close' } });
const recorder = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
  const action = new URL(req.url).pathname; const body = await req.json() as any;
  if (action === '/send_group_msg') {
    const segments = body.message;
    if (!Array.isArray(segments)) return respond({ status: 'failed', retcode: 1200 });
    const media = segments.filter((s: any) => ['record', 'file'].includes(s.type));
    const texts = segments.filter((s: any) => s.type === 'text');
    if (media.length ? segments.length !== 1 : texts.length !== 1 || segments.some((s: any) => !['text', 'at', 'reply'].includes(s.type))) return respond({ status: 'failed', retcode: 1200 });
    const segment = media[0] || texts[0];
    const file = String(segment.data.file || '');
    if (segment.type !== 'text' && !file.startsWith('base64://')) return respond({ status: 'failed', retcode: 1200 });
    const id = 9100 + wire.length;
    wire.push({ group: body.group_id, type: segment.type, name: segment.data.name || '', bytes: file ? Buffer.from(file.slice(9), 'base64').length : 0, id,
      ...(segment.type === 'text' ? { text: segment.data.text } : {}) });
    return respond({ status: 'ok', retcode: 0, data: { message_id: id } });
  }
  return respond({ status: 'ok', retcode: 0, data: action === '/get_group_member_list' ? [] : { group_name: '合成音频验收群' } });
} });
const db = new Database(':memory:');
const broker = startLocalWorkerBroker({ ...loadBrokerConfig(directory), port: 0 });
const harness = { ...loadHarnessConfig(directory), enabled: true, brokerUrl: `http://127.0.0.1:${broker.server.port}` };
const manager = new ChatManager({ db, napcat: new NapCatActionClient(recorder.url.href), serverPort: 1, harnessConfig: harness,
  getSelfId: () => 999028, getSelfName: () => '测试群友', isCampaignActive: () => false, embedder: null });
const provider = new LocalWorkerClient(harness);
const trace: AcpUpdate[] = [];
const original = AcpClient.prototype.prompt;
AcpClient.prototype.prompt = function (sessionId, blocks, update, timeout) {
  return original.call(this, sessionId, blocks, (event) => {
    if (event.sessionUpdate === 'tool_call' || event.sessionUpdate === 'tool_call_update') trace.push(event);
    update(event);
  }, timeout);
};
interface AudioCase { name: string; type: string; question: string; voice?: string; verbatim?: string }
const cases: AudioCase[] = [
  ...(tianjin ? [
    { name: 'tianjin-story', type: 'record', voice: 'tianjin_male', question: '@测试群友 发一段短的跑团KP语音。场景是调查员进老屋，门自己锁了，挂钟倒着走，油灯冒绿火，最后让调查员过聆听。就一条语音，不用文字稿。' },
    { name: 'tianjin-casual', type: 'record', voice: 'tianjin_male', question: '@测试群友 我总算把桌子收拾干净了，发句轻松的语音回应我就好，短一点，不用建议。' },
    { name: 'tianjin-comfort', type: 'record', voice: 'tianjin_male', question: '@测试群友 今天面试又没过，有点难受，不想听玩笑和建议。用一条短语音陪我一下，认真温和点，不用文字稿。' },
    { name: 'tianjin-verbatim', type: 'record', voice: 'tianjin_male', verbatim: '明天下午三点开会。', question: '@测试群友 发条语音，原样读“明天下午三点开会。”别改字，不用文字稿。' },
  ] : []),
  { name: 'speech', type: 'record', question: '@测试群友 用自然的年轻女声，轻松带一点笑意说“好，我知道了，等我一下。”只要一条语音气泡，不用文字稿。' },
  ...(!tianjin ? [{ name: 'sound-file', type: 'file', question: '@测试群友 把一份真实狗叫的原音频文件发我，不要语音气泡，不用配文字说明。' }] : []),
  { name: 'text-only', type: 'text', question: '@测试群友 一公里是多少米？用文字回答就行，别发语音。' },
];
const reports: unknown[] = [];
if (selectedCases?.some((name) => !cases.some((item) => item.name === name))) throw new Error('Unknown --case');
const save = () => Bun.write(join(directory, 'report.json'), JSON.stringify({ realQqMessages: 0, paidTtsApiRequests: 0,
  model: manager.config.model, character, tts: manager.audio.voices(), sourceHashes, hashesUnchanged: JSON.stringify(sourceHashes) === JSON.stringify(hashes()), reports }, null, 2) + '\n');
try {
  await manager.start();
  for (const [index, item] of cases.entries()) {
    if (selectedCases && !selectedCases.includes(item.name)) continue;
    const groupId = 9910280 + index; const before = wire.length; const traceAt = trace.length;
    manager.store.updateGroup(groupId, { enabled: true, groupName: `合成音频-${item.name}` });
    manager.store.insertMessage({ groupId, messageId: '900001', userId: 101, senderName: '合成用户', content: item.question, segments: [], isSelf: false });
    const runtime = manager.getRuntime(groupId); const started = Date.now();
    console.log(`[AudioAgent] ${item.name} starting`);
    await runtime.runTurn({ type: 'mention', detail: '合成音频验收' });
    const turns = manager.store.recentTurns(groupId, 5); const sends = wire.slice(before);
    const reviews = runtime.recentReplyReviews();
    const candidate = reviews.filter((review) => review.approved).at(-1)?.audio;
    const passed = !turns[0]?.error && sends.length === 1 && sends[0]?.type === item.type && reviews.some((review) => review.approved)
      && (!item.voice || candidate?.voice === item.voice) && (!item.verbatim || candidate?.transcript === item.verbatim)
      && (item.voice !== 'tianjin_male' || candidate?.source.includes('Fun-CosyVoice3-0.5B-2512；B版 zero_shot'));
    const audioFile = candidate ? (await manager.audio.read(groupId, candidate.ref)).audio.filePath : undefined;
    reports.push({ ...item, passed, elapsedMs: Date.now() - started, sends, reviews, turns, audioFile,
      history: manager.store.getRecentMessages(groupId, 10), trace: trace.slice(traceAt) });
    await save(); console.log(JSON.stringify({ case: item.name, passed, sends, elapsedMs: Date.now() - started, report: join(directory, 'report.json') }));
    runtime.dispose();
    const pool = Reflect.get(manager, 'isolated'); const own = pool?.live?.get(groupId)?.spec as WorkerSpec | undefined;
    pool?.stopGroup(groupId); if (own) await disposeReplyReviewWorker(provider, own);
    if (!passed) process.exitCode = 1;
    if (JSON.stringify(hashes()) !== JSON.stringify(sourceHashes)) throw new Error('Source changed during live verification');
  }
} finally {
  AcpClient.prototype.prompt = original;
  const pool = Reflect.get(manager, 'isolated'); const workers: WorkerSpec[] = [...(pool?.live?.values() ?? [])].map((row: any) => row.spec);
  await manager.stop(); for (const spec of workers) await disposeReplyReviewWorker(provider, spec);
  broker.stop(); recorder.stop(true); await save(); db.close();
}
