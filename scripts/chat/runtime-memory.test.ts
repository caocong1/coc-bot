import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { RuntimeMemory, runtimeDiagnostic, runtimeFailure, type RuntimeDiagnostic } from '../../src/chat/RuntimeMemory';
import { AcpClient, type AcpProcess } from '../../src/chat/acp/AcpClient';
import { ChatAgentRuntime } from '../../src/chat/ChatAgentRuntime';
import { ChatStore } from '../../src/chat/ChatStore';
import { ChatMemory } from '../../src/chat/ChatMemory';
import { ChatPersona } from '../../src/chat/ChatPersona';
import { EgressGuard } from '../../src/chat/EgressGuard';
import { loadChatConfig } from '../../src/chat/ChatConfig';
import type { ChatMedia } from '../../src/chat/ChatMedia';
import type { NapCatActionClient } from '../../src/adapters/napcat/NapCatActionClient';
import type { ReplyReviewInput } from '../../src/chat/ChatReplyReview';

const databases: Database[] = [];
const runtimes: ChatAgentRuntime[] = [];
afterEach(() => { setSystemTime(); for (const runtime of runtimes.splice(0)) runtime.dispose(); for (const db of databases.splice(0)) db.close(); });
function fixture() { const db = new Database(':memory:'); databases.push(db); return { db, memory: new RuntimeMemory(db) }; }

describe('选择性脱敏运行记忆', () => {
  test('重复故障合并，保留恢复前历史；生成成功不能冒充QQ交付', () => {
    const { db, memory } = fixture();
    const first = memory.observe(1, { code: 'model_rate_limited', source: 'agent', details: { retryAt: '2026-11-03T04:01:00Z' } });
    memory.observe(1, { code: 'model_rate_limited', source: 'agent' });
    expect(db.query('SELECT COUNT(*) n FROM chat_runtime_events').get()).toEqual({ n: 1 });
    const repeated = memory.read(1).latestKnown[0]!;
    expect(repeated.id).toBe(first!);
    expect(repeated.observationCount).toBe(2);
    expect(repeated.retryAt).toBe('2026-11-03T04:01:00.000Z');
    memory.observe(1, { code: 'agent_ready', source: 'host' });
    expect(memory.read(1).latestKnown.find(e => e.component === 'model')!.status).toBe('limited');
    memory.observe(1, { code: 'model_responded', source: 'host' });
    memory.observe(1, { code: 'turn_completed', source: 'host' });
    expect(memory.read(1).latestKnown.some(e => e.component === 'delivery')).toBe(false);
    expect(memory.read(1).recentEvents.some(e => e.id === first)).toBe(true);
    memory.observe(1, { code: 'message_delivered', source: 'host' });
    expect(memory.read(1).latestKnown.find(e => e.component === 'delivery')!.summary).toContain('发送接口成功回执');
  });

  test('只存白名单字段，不靠替换敏感词脱敏；读取也重新校验元数据', () => {
    const { db, memory } = fixture();
    const secret = 'sk-secret-local-path-C:\\private\\bot.db?token=secret';
    memory.observe(1, { code: 'model_rate_limited', source: 'agent', details: {
      retryAt: secret, diskGiB: 10, freeGiB: Number.NaN, cleanedFiles: -1, error: secret, message: secret,
    } as never, rawLog: secret } as never);
    const stored = JSON.stringify(db.query('SELECT * FROM chat_runtime_events').all());
    expect(stored).not.toContain(secret);
    expect(stored).not.toContain('rawLog');
    db.run('UPDATE chat_runtime_events SET details_json=?', [JSON.stringify({ diskGiB: 10, message: secret, headers: secret })]);
    expect(memory.context(1)).not.toContain(secret);
    expect(memory.read(1).latestKnown[0]!.diskGiB).toBe(10);
    expect(memory.observe(1, { code: secret, source: 'agent' } as never)).toBeNull();
    expect(memory.observe(1, { code: 'model_unavailable', source: secret } as never)).toBeNull();
  });

  test('本群及共享服务可见，其他群及伪造跨群state指针不可见', () => {
    const { db, memory } = fixture();
    memory.observe(0, { code: 'qq_connected', source: 'host' });
    memory.observe(1, { code: 'agent_ready', source: 'host' });
    const other = memory.observe(2, { code: 'storage_full', source: 'host', details: { freeGiB: 999 } });
    db.run('INSERT INTO chat_runtime_state VALUES(?,?,?)', [1, 'storage', other]);
    const read = memory.read(1);
    expect(read.latestKnown.some(e => e.component === 'qq')).toBe(true);
    expect(read.latestKnown.some(e => e.component === 'storage')).toBe(false);
    expect(JSON.stringify(read)).not.toContain('999');
    expect(read.recentEvents.some(e => e.id === other)).toBe(false);
    memory.observe(1, { code: 'storage_full', source: 'host', details: { freeGiB: 0 } });
    expect(memory.read(2).latestKnown.find(e => e.component === 'storage')!.freeGiB).toBe(999);
    expect(memory.read(1).latestKnown.find(e => e.component === 'storage')!.freeGiB).toBe(0);
    expect(() => memory.read(0)).toThrow();
  });

  test('历史观察不能覆盖新状态，过了预计重试时间也不能自动记录恢复', () => {
    const { db, memory } = fixture();
    setSystemTime(new Date('2026-11-03T03:00:00Z'));
    memory.observe(1, { code: 'model_rate_limited', source: 'agent', details: { retryAt: '2026-11-03T04:01:00Z' } });
    setSystemTime(new Date('2026-11-03T05:00:00Z'));
    expect(memory.read(1).latestKnown[0]!.freshness).toBe('historical');
    expect(memory.read(1).latestKnown[0]!.status).toBe('limited');
    memory.observe(1, { code: 'model_responded', source: 'host' });
    expect(memory.observe(1, { code: 'model_rate_limited', source: 'operator' }, '2026-11-03T03:08:58Z')).toBeNull();
    expect(memory.read(1).latestKnown[0]!.summary).toContain('一次生成');
    expect(db.query('SELECT COUNT(*) n FROM chat_runtime_events').get()).toEqual({ n: 2 });
  });

  test('重新创建记录器保留历史，不改长期记忆，不产生外发副作用', () => {
    const { db, memory } = fixture();
    db.exec("CREATE TABLE chat_memories(id INTEGER PRIMARY KEY,content TEXT); INSERT INTO chat_memories VALUES(1,'永久记忆')");
    const before = JSON.stringify(db.query('SELECT * FROM chat_memories').all());
    memory.observe(1, { code: 'delivery_failed', source: 'host' });
    const again = new RuntimeMemory(db);
    expect(again.read(1).latestKnown[0]!.component).toBe('delivery');
    expect(JSON.stringify(db.query('SELECT * FROM chat_memories').all())).toBe(before);
    expect(again.read(1, 10000).recentEvents.length).toBe(1);
    expect(memory.context(1)).toContain('不要求播报');
  });

  test('损坏的可选记录读取失败时，只提供未知，不把错误原文塞回上下文', () => {
    const { db, memory } = fixture();
    db.exec('DROP TABLE chat_runtime_state');
    expect(memory.context(1)).toBe(JSON.stringify({ referenceOnly: true, observationUnavailable: true }));
    expect(memory.observe(1, { code: 'model_responded', source: 'host' })).toBeNull();
  });

  test('更早运行经历可按游标分页，不漏不重，也不进入其他群', () => {
    const { memory } = fixture();
    const expected: number[] = [];
    for (let i = 0; i < 12; i++) {
      expected.push(memory.observe(1, { code: i % 2 ? 'model_responded' : 'model_rate_limited', source: 'host' })!);
      memory.observe(2, { code: i % 2 ? 'storage_full' : 'storage_maintained', source: 'host' });
    }
    const seen: number[] = [];
    let before: number | undefined;
    do {
      const page = memory.read(1, 3, before);
      seen.push(...page.recentEvents.map(e => e.id));
      before = page.nextBeforeEventId ?? undefined;
    } while (before !== undefined);
    expect(seen).toEqual(expected.reverse());
    expect(new Set(seen).size).toBe(seen.length);
    expect(() => memory.read(1, 8, -1)).toThrow();
  });
});

function chatFixture() {
  const { db, memory: operational } = fixture();
  const store = new ChatStore(db);
  store.getGroup(1);
  store.updateGroup(1, { enabled: true });
  const sends: unknown[] = [], reviews: ReplyReviewInput[] = [];
  const client = { prompt: async () => 'end_turn', cancel: () => {}, alive: true } as any;
  const napcat = { sendGroupMessage: async (...args: unknown[]) => { sends.push(args); return 7001; } };
  const runtime = new ChatAgentRuntime(1, {
    store, runtimeMemory: operational, memory: new ChatMemory(store, null), persona: new ChatPersona(store),
    config: { ...loadChatConfig(1), replyReview: true, typingDelay: false, turnTimeoutMs: 2000 },
    media: {} as ChatMedia, guard: new EgressGuard(store, { maxPerMinute: 100, maxPerTurn: 6 }),
    napcat: napcat as unknown as NapCatActionClient,
    codex: null, selfId: () => 999, botName: () => '合成测试bot',
    ensureSession: async () => ({ client, sessionId: 'test-session', isNew: true }),
    resetSession: () => {}, applyThinking: async () => 'medium', availableThinking: () => ['medium'], isPaused: () => false,
    reviewReply: async (input) => { reviews.push(input); return { approved: true, feedback: '' }; },
  });
  runtimes.push(runtime);
  store.insertMessage({ groupId: 1, messageId: '1001', userId: 101, senderName: '合成用户', content: '@你 为什么刚才没回', segments: [], isSelf: false });
  return { operational, store, runtime, client, sends, reviews, napcat };
}

describe('运行参考进入真实聊天处理路径，外发仍由模型选择', () => {
  test('记录故障不会唤醒或外发；模型可以读取参考后选择安静，结束不制造交付成功', async () => {
    const f = chatFixture();
    f.operational.observe(1, { code: 'model_rate_limited', source: 'agent' });
    expect(f.runtime.isRunning).toBe(false);
    expect(f.sends).toHaveLength(0);
    let prompt = '';
    f.client.prompt = async (_id: string, blocks: Array<{ text?: string }>) => {
      prompt = blocks.map(b => b.text ?? '').join('\n');
      const tool = f.runtime.tools.find(t => t.name === 'read_runtime_status')!;
      const result = await tool.handler({ limit: 4 }, { runtime: f.runtime });
      expect(JSON.stringify(result)).toContain('额度或速率限制');
      return 'end_turn';
    };
    await (f.runtime as any).runTurn({ type: 'mention', detail: '合成唤醒' });
    expect(prompt).toContain('自身运行参考');
    expect(prompt).toContain('不要求播报');
    expect(f.sends).toHaveLength(0);
    expect(f.operational.read(1).latestKnown.some(e => e.component === 'delivery')).toBe(false);
    expect(f.operational.read(1).latestKnown.find(e => e.component === 'model')!.status).toBe('observed');
  });

  test('模型可自行简述影响，独立复核也看到相同参考，只有真实回执才记录交付', async () => {
    const f = chatFixture();
    f.operational.observe(1, { code: 'model_rate_limited', source: 'agent' });
    f.operational.observe(2, { code: 'storage_full', source: 'host', details: { freeGiB: 999 } });
    f.client.prompt = async () => {
      await f.runtime.sendMessage({ text: '之前有一次模型调用受限，没能把回复发出来。' });
      return 'end_turn';
    };
    await (f.runtime as any).runTurn({ type: 'mention', detail: '合成询问' });
    expect(f.sends).toHaveLength(1);
    expect(f.reviews).toHaveLength(1);
    expect(f.reviews[0]!.runtimeContext).toContain('额度或速率限制');
    expect(f.reviews[0]!.runtimeContext).not.toContain('999');
    expect(f.reviews[0]!.initialContext).toContain('自身运行参考');
    expect(f.operational.read(1).latestKnown.find(e => e.component === 'delivery')!.summary).toContain('发送接口成功回执');
  });

  test('模型调用失败仍不记录送达，原始异常不写入运行记忆，@保持未读', async () => {
    const f = chatFixture();
    f.client.prompt = async () => { throw new Error('token=sk-private HTTP 429 user private content'); };
    await (f.runtime as any).runTurn({ type: 'mention', detail: '合成故障' });
    expect(f.sends).toHaveLength(0);
    expect(f.store.getGroup(1).lastSeenMessageRowId).toBe(0);
    const record = f.operational.context(1);
    expect(record).toContain('额度或速率限制');
    expect(record).not.toContain('sk-private');
    expect(record).not.toContain('user private content');
    expect(f.operational.read(1).latestKnown.some(e => e.component === 'delivery')).toBe(false);
  });

  test('模型选择外发但QQ接口失败时只记失败，不误记成功或泄露异常', async () => {
    const f = chatFixture();
    f.napcat.sendGroupMessage = async () => { throw new Error('secret transport endpoint unavailable'); };
    f.client.prompt = async () => { await f.runtime.sendMessage({ text: '合成回答' }); return 'end_turn'; };
    await (f.runtime as any).runTurn({ type: 'mention', detail: '合成发送故障' });
    expect(f.sends).toHaveLength(0);
    expect(f.operational.read(1).latestKnown.find(e => e.component === 'delivery')!.status).toBe('unavailable');
    expect(f.operational.context(1)).not.toContain('secret');
    expect(f.store.getGroup(1).lastSeenMessageRowId).toBe(0);
  });
});

describe('代理诊断归一化', () => {
  const quota = '2026-11-03T03:08:58Z ERROR affogato::agent::control_loop: Inference(RateLimited(message=Reached free model rate limit. Your limit will reset in 51 minutes (at 04:01 UTC).)) https://private.invalid/?key=secret C:\\private\\bot.db';

  test('模型额度原因保留，原始日志和标题权限警告不进入参考', () => {
    const event = runtimeDiagnostic(quota, new Date('2026-11-03T03:08:58Z'))!;
    expect(event).toEqual({ code: 'model_rate_limited', source: 'agent', details: { retryAt: '2026-11-03T04:01:00.000Z' } });
    expect(runtimeDiagnostic('WARN agent_ext::title: Title generation failed: PermissionDenied(secret)')).toBeUndefined();
    expect(runtimeDiagnostic('群友说：Reached free model rate limit')).toBeUndefined();
    expect(runtimeFailure(new Error('private token=secret No space left on device'))).toEqual({ code: 'storage_full', source: 'host' });
    expect(runtimeFailure(new Error('secret unknown exception'))).toEqual({ code: 'turn_failed', source: 'host' });
  });

  test('维护摘要只保留计数，原生数据库损坏与普通维护分开', () => {
    expect(runtimeDiagnostic('INFO sandbox maintenance: {"sessions":"DatabaseError","cache":{"files":3},"logs":{"files":2},"raw":"secret"}'))
      .toEqual({ code: 'engine_state_unhealthy', source: 'sandbox', details: { cleanedFiles: 5 } });
    expect(runtimeDiagnostic('INFO sandbox maintenance: {"checkpoint":"ok","cache":{"files":0}}'))
      .toEqual({ code: 'storage_maintained', source: 'sandbox', details: { cleanedFiles: 0 } });
  });

  test('stderr跨块及无换行EOF仍完整提取，旧进程和故障观察器不会污染新轮次', async () => {
    setSystemTime(new Date('2026-11-03T03:08:58Z'));
    const events: RuntimeDiagnostic[] = [];
    const client = new AcpClient({ command: ['unused'], onPermission: () => ({ allow: false, reason: 'test' }),
      onDiagnostic: event => { events.push(event); }, redactLog: () => 'sanitized diagnostic test' });
    const proc = { stderr: (async function* () { yield new TextEncoder().encode(quota.slice(0, 91)); yield new TextEncoder().encode(quota.slice(91)); })() } as unknown as AcpProcess;
    await (client as any).readStderr(proc, 0);
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain('secret');
    const old = { stderr: (async function* () { yield new TextEncoder().encode(quota + '\n'); })() } as unknown as AcpProcess;
    await (client as any).readStderr(old, -1);
    expect(events).toHaveLength(1);
    const failing = new AcpClient({ command: ['unused'], onPermission: () => ({ allow: false, reason: 'test' }),
      onDiagnostic: () => { throw new Error('observer failure'); }, redactLog: () => 'sanitized diagnostic test' });
    const stream = { stderr: (async function* () { yield new TextEncoder().encode(quota + '\n'); })() } as unknown as AcpProcess;
    await expect((failing as any).readStderr(stream, 0)).resolves.toBeUndefined();
  });
});
