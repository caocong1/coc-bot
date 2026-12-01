import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { ChatAudio } from '../../src/chat/ChatAudio';
import { ChatAudioStore } from '../../src/chat/ChatAudioStore';
import { loadChatAudioConfig } from '../../src/chat/ChatAudioConfig';
import { audioDraft } from '../../src/chat/ChatAudioTypes';
import { ChatStore } from '../../src/chat/ChatStore';
import { ChatMemory } from '../../src/chat/ChatMemory';
import { ChatPersona } from '../../src/chat/ChatPersona';
import { ChatAgentRuntime, type RuntimeDeps } from '../../src/chat/ChatAgentRuntime';
import { loadChatConfig } from '../../src/chat/ChatConfig';
import { EgressGuard } from '../../src/chat/EgressGuard';
import { MessageRenderer } from '../../src/chat/MessageRenderer';
import { NapCatActionClient, type OutgoingMessage } from '../../src/adapters/napcat/NapCatActionClient';
import type { AcpClient, AcpContentBlock, AcpUpdate } from '../../src/chat/acp/AcpClient';
import type { ChatMedia } from '../../src/chat/ChatMedia';
import { reviewReply, type ReplyReviewInput } from '../../src/chat/ChatReplyReview';
import { McpHttpServer, textResult } from '../../src/chat/mcp/McpHttpServer';

const close: Array<() => void> = [];
afterEach(() => { for (const dispose of close.splice(0).reverse()) dispose(); });

function wav(seconds = 0.1): Uint8Array {
  const rate = 8000;
  const bytes = Buffer.alloc(44 + Math.round(seconds * rate) * 2);
  bytes.write('RIFF'); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(rate, 24); bytes.writeUInt32LE(rate * 2, 28); bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34); bytes.write('data', 36); bytes.writeUInt32LE(bytes.length - 44, 40);
  for (let i = 44; i < bytes.length; i += 2) bytes.writeInt16LE(Math.round(Math.sin((i - 44) / 2 / rate * Math.PI * 880) * 1000), i);
  return bytes;
}

function fixture(options: { realProbe?: boolean; review?: RuntimeDeps['reviewReply']; maxPerTurn?: number } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'coc-audio-test-'));
  const db = new Database(':memory:');
  close.push(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  const chat = new ChatStore(db);
  const store = new ChatAudioStore(db);
  const guard = new EgressGuard(chat, { maxPerMinute: 100, maxPerTurn: options.maxPerTurn ?? 6 });
  const config = loadChatAudioConfig(root);
  config.enabled = true;
  config.transport = 'base64';
  config.tts.voices = config.tts.voices.filter(v => !v.engine && !v.design && !v.local);
  config.tts.defaultVoice = config.tts.voices[0]!.id;
  config.tts = { ...config.tts, provider: 'bailian', enabled: true, apiKey: 'unit-test-key', endpoint: 'https://tts.example.com/synthesis', dailyCharacters: 100, maxCharacters: 50 };
  const network: Array<{ url: string; init?: RequestInit }> = [];
  let reply: (url: string, init?: RequestInit) => Promise<Response> = async (url) => url === config.tts.endpoint
    ? Response.json({ output: { finish_reason: 'stop', audio: { url: 'https://audio.example.com/speech.wav' } } })
    : new Response(wav());
  const audio = new ChatAudio(store, config, guard, {
    fetcher: (async (url: string | URL | Request, init?: RequestInit) => { network.push({ url: String(url), init }); return reply(String(url), init); }) as typeof fetch,
    assertUrl: async (url) => { if (new URL(url).hostname === '127.0.0.1') throw new Error('private address'); },
    ...(options.realProbe ? {} : { probe: async () => ({ durationSeconds: 0.1, mimeType: 'audio/wav', ext: 'wav' }) }),
  });
  const requests: Array<{ group_id: number; message: Array<{ type: string; data: Record<string, unknown> }> }> = [];
  let failed = false;
  let afterSend = () => {};
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    const data = await request.json() as typeof requests[number];
    requests.push(data); afterSend();
    return Response.json({ status: failed ? 'failed' : 'ok', retcode: failed ? 1200 : 0, data: { message_id: 8000 + requests.length } });
  } });
  close.push(() => server.stop(true));
  const napcat = new NapCatActionClient(`http://127.0.0.1:${server.port}`);
  const observed: OutgoingMessage[] = [];
  const history: Promise<unknown>[] = [];
  const renderer = new MessageRenderer(chat, () => 999, undefined, store);
  napcat.onGroupMessageSent((groupId, message, messageId) => {
    observed.push(message);
    history.push(renderer.render(groupId, String(messageId), message).then((rendered) => chat.insertMessage({
      groupId, messageId: String(messageId), userId: 999, senderName: 'bot', content: rendered.content, segments: rendered.segments, isSelf: true,
    })));
  });
  let scenario = async () => {};
  let emit = (_event: AcpUpdate) => {};
  const deps: RuntimeDeps = {
    config: { ...loadChatConfig(1), dataDir: root, replyReview: true, typingDelay: false, turnTimeoutMs: 5000 },
    store: chat, memory: new ChatMemory(chat, null), media: {} as ChatMedia, audio, persona: new ChatPersona(chat), guard, napcat,
    codex: null, selfId: () => 999, botName: () => '测试 bot',
    ensureSession: async () => ({ client: { prompt: async (_id: string, _blocks: AcpContentBlock[], update: (event: AcpUpdate) => void) => { emit = update; await scenario(); return 'end_turn'; }, cancel() {} } as unknown as AcpClient, sessionId: 'audio-test', isNew: true }),
    resetSession() {}, applyThinking: async () => 'medium', availableThinking: () => ['medium'], isPaused: () => false,
    reviewReply: options.review ?? (async () => ({ approved: true, feedback: '' })),
  };
  let runtime = new ChatAgentRuntime(1, deps);
  close.push(() => runtime.dispose());
  chat.updateGroup(1, { enabled: true });
  const message = (text: string) => chat.insertMessage({ groupId: 1, messageId: String(Date.now()), userId: 101,
    senderName: '用户', content: text, segments: [], isSelf: false });
  const run = async (action: () => Promise<void>) => {
    let failure: unknown;
    scenario = async () => { try { await action(); } catch (error) { failure = error; throw error; } };
    await runtime.runTurn({ type: 'messages', detail: '音频验收' });
    await Promise.all(history);
    if (failure) throw failure;
  };
  const call = (name: string, args: Record<string, unknown>) => runtime.tools.find((tool) => tool.name === name)!.handler(args, { runtime });
  return { db, root, chat, store, audio, config, get runtime() { return runtime; }, deps, network, requests, observed, renderer, message, run, call, emit: (event: AcpUpdate) => emit(event),
    restart: () => { runtime.dispose(); runtime = new ChatAgentRuntime(1, deps); },
    failSend: () => { failed = true; }, onSend: (action: () => void) => { afterSend = action; },
    respond: (action: typeof reply) => { reply = action; } };
}

describe('音频资产与百炼请求', () => {
  test('传递模型选择的台词/音色/语气，下载不带凭据；重试可命中本群缓存', async () => {
    const f = fixture();
    const input = { text: '好，等我一下。', voice: f.config.tts.voices[1]!.id, instruction: '轻声，带一点笑意，语速自然' };
    const first = await f.audio.synthesize(1, input);
    expect(JSON.parse(String(f.network[0]!.init!.body))).toMatchObject({ model: f.config.tts.model, input: { ...input, format: 'wav', sample_rate: 24000 } });
    expect(f.network[1]!.init!.headers).toBeUndefined();
    expect(first.transcript).toBe(input.text);
    expect(first.instruction).toBe(input.instruction);
    expect((await f.audio.synthesize(1, input)).ref).toBe(first.ref);
    expect(f.network).toHaveLength(2);
    expect((await f.audio.synthesize(2, input)).ref).not.toBe(first.ref);
    expect(f.network).toHaveLength(4);
  });

  test('拒绝未配置音色、泄密、长度超限；供应商失败不伪造产物', async () => {
    const f = fixture();
    await expect(f.audio.synthesize(1, { text: '你好', voice: 'invented' })).rejects.toThrow('音色未配置');
    await expect(f.audio.synthesize(1, { text: 'sk-abcdefghijklmnopqrstuvxyz' })).rejects.toThrow('密钥');
    await expect(f.audio.synthesize(1, { text: '字'.repeat(51) })).rejects.toThrow('50');
    expect(f.network).toHaveLength(0);
    f.respond(async () => Response.json({ code: 'InvalidApiKey', message: 'secret signed URL should not escape' }));
    await expect(f.audio.synthesize(1, { text: '你好' })).rejects.toThrow('百炼未返回完整音频');
    expect(f.db.query('SELECT COUNT(*) AS n FROM chat_audio').get()).toEqual({ n: 0 });
  });

  test('原子字符预算跨服务实例保留，失败计入预算；同步异常不留下生成锁', async () => {
    const f = fixture(); f.config.tts.dailyCharacters = 4;
    f.respond(() => { throw new Error('transport failed'); });
    await expect(f.audio.synthesize(1, { text: '你好' })).rejects.toThrow('百炼语音生成');
    await expect(f.audio.synthesize(1, { text: '你好' })).rejects.toThrow('百炼语音生成');
    expect(new ChatAudioStore(f.db).reserveCharacters(1, 1, 4)).toBe(false);
    expect(f.network).toHaveLength(2);
  });

  test('取消生成不登记资产，禁止并发重复提交', async () => {
    const f = fixture();
    const abort = new AbortController();
    f.respond(async (_url, init) => new Promise<Response>((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true })));
    const pending = f.audio.synthesize(1, { text: '你好' }, abort.signal);
    await expect(f.audio.synthesize(1, { text: '你好' })).rejects.toThrow('正在生成');
    abort.abort(new Error('cancelled'));
    await expect(pending).rejects.toThrow('cancelled');
    expect(f.db.query('SELECT COUNT(*) AS n FROM chat_audio').get()).toEqual({ n: 0 });
  });

  test('公网导入每次重定向重新检查，拒绝内网和实际字节超限', async () => {
    const f = fixture();
    f.respond(async () => new Response(null, { status: 302, headers: { location: 'https://127.0.0.1/secret' } }));
    await expect(f.audio.importUrl(1, { url: 'https://audio.example.com/test.wav', name: 'test.wav', description: '用户提供' })).rejects.toThrow('private address');
    expect(f.network).toHaveLength(1);
    f.config.maxBytes = 50;
    f.respond(async () => new Response(new Uint8Array(51)));
    await expect(f.audio.importUrl(1, { url: 'https://audio.example.com/test.wav', name: 'test.wav', description: '用户提供' })).rejects.toThrow('大小上限');
  });

  test('引用隔群、过期和文件篡改均不能读取，缓存清理不触碰库素材', async () => {
    const f = fixture();
    const record = await f.audio.import(1, { bytes: wav(), name: '../sample.wav', source: '测试文件', description: '用户提供' });
    expect(record.name).toBe('sample.wav');
    await expect(f.audio.read(2, record.ref)).rejects.toThrow('本群没有');
    writeFileSync(record.filePath, wav(0.2));
    await expect(f.audio.read(1, record.ref)).rejects.toThrow('已改变');
    const sameSize = wav(); sameSize[sameSize.length - 1] = 3; writeFileSync(record.filePath, sameSize);
    await expect(f.audio.read(1, record.ref)).rejects.toThrow('内容已改变');
    f.db.run('UPDATE chat_audio SET expires_at=1 WHERE ref=?', [record.ref]);
    await expect(f.audio.read(1, record.ref)).rejects.toThrow('已到期');
    f.audio.cleanup();
    expect(Bun.file(record.filePath).size).toBe(0);
    expect(f.audio.searchSounds('狗叫')[0]?.id).toBe('dog-bark');
  });
});

describe('音频进入真实运行时和 OneBot 发送链路', () => {
  test('鉴权后的长MCP工具响应跨过HTTP空闲期限，未鉴权请求不能延长租期', async () => {
    let extended = 0;
    const mcp = new McpHttpServer('audio-http', '', (req) => req.headers.get('authorization') === 'Bearer fixture' ? {} : null,
      () => [{ name: 'slow-audio', description: 'fixture', inputSchema: {}, handler: async () => { await Bun.sleep(2200); return textResult('prepared'); } }]);
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: 1,
      fetch: (req, http) => mcp.handle(req, new URL(req.url), () => { extended++; http.timeout(req, 0); }) });
    close.push(() => server.stop(true));
    const request = { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'slow-audio' } }) };
    expect((await fetch(server.url, request)).status).toBe(401); expect(extended).toBe(0);
    const response = await fetch(server.url, { ...request, headers: { authorization: 'Bearer fixture' } });
    expect((await response.json() as { result: { content: unknown[] } }).result.content).toEqual([{ type: 'text', text: 'prepared' }]);
    expect(extended).toBe(1);
  });
  test('候选音频和语气不进入来源简报；返修可复用来源，成功交付的音频才进入后续来源', async () => {
    const f = fixture(); const asset = await f.audio.synthesize(1, { text: '候选独有台词', instruction: '候选独有语气' });
    const input: ReplyReviewInput = { groupId: 1, draft: asset.transcript, audio: audioDraft(asset, 'voice'), initialContext: '用户原话', recentConversation: '', toolEvidence: [] };
    let sources = 0; let decisions = 0;
    const client = { newSession: async () => ({ sessionId: 'audio-review', configOptions: [] }),
      prompt: async (_id: string, blocks: AcpContentBlock[], update: (event: AcpUpdate) => void) => {
        const text = (blocks[0] as { text: string }).text; const preparing = text.includes('Source data (no proposed draft):');
        if (preparing) {
          sources++;
          const data = JSON.parse(text.split('Source data (no proposed draft):\n')[1]!);
          expect(data.audio).toBeUndefined(); expect(data.draft).toBeUndefined();
          if (!data.sentMessages) expect(text).not.toContain('候选独有');
        } else { decisions++; expect(text).toContain('候选独有'); }
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: preparing ? '独立来源简报' : 'PASS' } }); return 'end_turn';
      }, cancel() {}, releaseSession: async () => {} } as unknown as AcpClient;
    const cache = {}; const policy = { corePersona: '人设', guidelines: '准则' };
    await reviewReply(client, '.', input, AbortSignal.timeout(1000), policy, cache);
    await reviewReply(client, '.', { ...input, audio: { ...input.audio!, instruction: '候选独有新语气' } }, AbortSignal.timeout(1000), policy, cache);
    expect([sources, decisions]).toEqual([1, 2]);
    await reviewReply(client, '.', { ...input, sentMessages: [{ messageId: 5, text: asset.transcript, audio: input.audio }] }, AbortSignal.timeout(1000), policy, cache);
    expect([sources, decisions]).toEqual([2, 3]);
  });
  test('语音与文件发送均复核完整元数据；回执与历史保留台词/音效，不存 Base64', async () => {
    const reviews: ReplyReviewInput[] = [];
    const f = fixture({ review: async (input) => { reviews.push(input); return { approved: true, feedback: '' }; } });
    f.message('请先说你好，再发一份狗叫文件。');
    const speech = await f.audio.synthesize(1, { text: '你好。', instruction: '自然，带笑意' });
    const sound = await f.audio.sound(1, 'dog-bark');
    await f.run(async () => {
      await expect(f.call('synthesize_speech', { text: '你好。', instruction: '自然' })).rejects.toThrow('voice');
      const prepared = await f.call('synthesize_speech', { text: '你好。', voice: f.config.tts.defaultVoice, instruction: '自然，带笑意' });
      f.emit({ sessionUpdate: 'tool_call_update', status: 'completed', title: 'synthesize_speech', content: prepared.content });
      f.emit({ sessionUpdate: 'tool_call', toolCallId: 'rejected-audio', _meta: { 'cognition.ai/inferenceToolName': 'mcp__qq_1__send_audio' } });
      f.emit({ sessionUpdate: 'tool_call_update', toolCallId: 'rejected-audio', status: 'completed', content: [{ type: 'text', text: '旧音频复核猜测，不是来源事实' }] });
      expect(String((await f.call('send_audio', { audio_ref: speech.ref, delivery: 'voice' })).content[0]!.type)).toBe('text');
      const result = await f.runtime.sendAudio({ ref: sound.ref, delivery: 'file' });
      expect(result).toContain('已发送');
    });
    expect(f.requests.map((request) => request.message[0]!.type)).toEqual(['record', 'file']);
    expect(f.requests.every((request) => String(request.message[0]!.data.file).startsWith('base64://'))).toBe(true);
    expect(reviews[0]!.audio).toMatchObject({ transcript: '你好。', instruction: '自然，带笑意', delivery: 'voice' });
    expect(reviews[0]!.draft).toBe('');
    expect(reviews[0]!.toolEvidence.join('')).not.toContain('自然，带笑意');
    expect(reviews[0]!.toolEvidence.join('')).not.toContain('旧音频复核猜测');
    expect(reviews[1]!.sentMessages?.[0]!.audio?.ref).toBe(speech.ref);
    expect(reviews[1]!.recentDeliveries?.[0]!.message.audio?.ref).toBe(speech.ref);
    expect(f.chat.recentDeliveryReceipts(1).map((receipt) => receipt.message.audio?.ref)).toEqual([speech.ref, sound.ref]);
    const history = f.chat.getRecentMessages(1, 10).map((message) => message.content).join('\n');
    expect(history).toContain('合成台词："你好。"');
    expect(history).toContain('素材描述');
    expect(history).not.toContain('base64://');
    expect(JSON.stringify(f.observed)).not.toContain('base64://');
    expect(history).not.toContain(f.config.directory);
  });

  test('复核拒绝不发音频，语气返修需要新的资产', async () => {
    const f = fixture({ review: async () => ({ approved: false, feedback: '语气与当前请求不符' }) });
    f.message('认真回答。');
    const speech = await f.audio.synthesize(1, { text: '你好。', instruction: '大笑着说' });
    await f.run(async () => { await expect(f.runtime.sendAudio({ ref: speech.ref, delivery: 'voice' })).rejects.toThrow('语气与当前请求不符'); });
    expect(f.requests).toHaveLength(0);
  });

  test('复核故障保存音频未交付记录，恢复必须重新复核，成功后才消除', async () => {
    const f = fixture({ review: async () => { throw new Error('review offline'); } });
    f.message('请发语音。');
    const speech = await f.audio.synthesize(1, { text: '你好。' });
    await f.run(async () => { await expect(f.runtime.sendAudio({ ref: speech.ref, delivery: 'voice' })).rejects.toThrow('recovery_id='); });
    const recovery = f.chat.pendingReplyRecoveries(1)[0]!;
    expect(recovery.audio?.ref).toBe(speech.ref);
    expect(f.requests).toHaveLength(0);
    let reviewed = 0;
    f.deps.reviewReply = async (input) => { reviewed++; expect(input.audio?.ref).toBe(speech.ref); return { approved: true, feedback: '' }; };
    f.restart(); // 模拟进程/会话恢复，沿用数据库里的未交付记录，不跳过正常退避。
    await f.run(async () => { await f.runtime.sendAudio({ ref: speech.ref, delivery: 'voice', recoveryId: recovery.id }); });
    expect(reviewed).toBe(1);
    expect(f.requests).toHaveLength(1);
    expect(f.chat.hasPendingReplyRecovery(1)).toBe(false);
  });

  test('新消息要求先重新判断，凭证只消费一次；发送后新消息不重放音频', async () => {
    const f = fixture(); f.message('发个声音');
    const sound = await f.audio.sound(1, 'dog-bark');
    await f.run(async () => {
      f.message('等等，先看这句。');
      let token = '';
      try { await f.runtime.sendAudio({ ref: sound.ref, delivery: 'voice' }); }
      catch (error) { token = String(error).match(/context_token=(ctx-[0-9a-f]+)/)?.[1] ?? ''; }
      expect(token).not.toBe(''); expect(f.requests).toHaveLength(0);
      f.onSend(() => { f.message('这是后来补充的。'); });
      const result = await f.runtime.sendAudio({ ref: sound.ref, delivery: 'voice', contextToken: token });
      expect(result).toContain('已发送'); expect(result).toContain('后来补充');
      await expect(f.runtime.sendAudio({ ref: sound.ref, delivery: 'voice', contextToken: token })).rejects.toThrow('失效');
    });
    expect(f.requests).toHaveLength(1);
  });

  test('复核期间关闭或改变文件都不能发出，跨群引用不能进入复核', async () => {
    const f = fixture(); f.message('请发语音。');
    const speech = await f.audio.synthesize(1, { text: '你好。' });
    const other = await f.audio.synthesize(2, { text: '另一个群。' });
    await f.run(async () => {
      await expect(f.runtime.sendAudio({ ref: other.ref, delivery: 'voice' })).rejects.toThrow('本群没有');
      f.deps.reviewReply = async () => { writeFileSync(speech.filePath, wav(0.2)); return { approved: true, feedback: '' }; };
      await expect(f.runtime.sendAudio({ ref: speech.ref, delivery: 'voice' })).rejects.toThrow('已改变');
      f.deps.reviewReply = async () => { f.runtime.dispose(); return { approved: true, feedback: '' }; };
      const next = await f.audio.synthesize(1, { text: '还在吗。' });
      await expect(f.runtime.sendAudio({ ref: next.ref, delivery: 'voice' })).rejects.toThrow('已结束');
    });
    expect(f.requests).toHaveLength(0);
  });

  test('长音频气泡受限但可以发文件；HTTP200业务失败没有成功回执和历史', async () => {
    const f = fixture(); f.message('请发文件。');
    f.config.maxVoiceSeconds = 0.05;
    const speech = await f.audio.synthesize(1, { text: '你好。' });
    await f.run(async () => {
      await expect(f.runtime.sendAudio({ ref: speech.ref, delivery: 'voice' })).rejects.toThrow('气泡上限');
      f.failSend();
      await expect(f.runtime.sendAudio({ ref: speech.ref, delivery: 'file' })).rejects.toThrow('没有成功回执');
    });
    expect(f.requests).toHaveLength(1);
    expect(f.observed).toHaveLength(0);
    expect(f.chat.getRecentMessages(1, 10).filter((message) => message.isSelf)).toHaveLength(0);
    expect(f.chat.recentTurns(1)[0]).toMatchObject({ sentCount: 0 });
    expect(f.chat.recentDeliveryReceipts(1)).toEqual([]);
  });

  test('音频与文字共用频率保险丝，不给音频另开计数', async () => {
    const f = fixture({ maxPerTurn: 1 }); f.message('发声音');
    const speech = await f.audio.synthesize(1, { text: '你好。' });
    await f.run(async () => {
      await f.runtime.sendAudio({ ref: speech.ref, delivery: 'voice' });
      await expect(f.runtime.sendMessage({ text: '再发一条' })).rejects.toThrow('达到上限');
    });
    expect(f.requests).toHaveLength(1);
  });
});

const probeAvailable = !!Bun.which(process.env.CHAT_FFPROBE_BIN || 'ffprobe');
describe('真实 FFprobe 与内置素材', () => {
  test.skipIf(!probeAvailable)('五份实际录音均有可解码音轨与来源；伪装音频被拒绝', async () => {
    const f = fixture({ realProbe: true });
    const sounds = f.audio.searchSounds('');
    expect(sounds).toHaveLength(5);
    for (const sound of sounds) {
      const record = await f.audio.sound(1, sound.id);
      expect(record.durationSeconds).toBeGreaterThan(0);
      expect(record.mimeType).toBe('audio/ogg');
      expect(record.source).toContain(sound.sourceUrl);
      expect(record.license).toContain(sound.license);
    }
    const record = await f.audio.import(1, { bytes: wav(), name: 'tone.mp3', description: '测试音', source: '本地合成测试夹具' });
    expect(record.name).toBe('tone.wav');
    await expect(f.audio.import(1, { bytes: Buffer.from('<html>not audio</html>'), name: 'fake.wav', description: '错误输入', source: '测试' })).rejects.toThrow('音频不能解码');
  });

  test('素材清单不允许路径越界或未知校验值', () => {
    const f = fixture();
    const manifest = JSON.parse(readFileSync(f.config.libraryManifest, 'utf8'));
    manifest.sounds[0].file = '../outside.ogg';
    f.config.libraryManifest = resolve(f.root, 'manifest.json');
    writeFileSync(f.config.libraryManifest, JSON.stringify(manifest));
    expect(() => f.audio.searchSounds('')).toThrow('字段、路径或校验值错误');
  });
});
