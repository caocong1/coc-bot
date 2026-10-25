import { afterEach, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync, readFileSync } from 'fs';
import { randomUUID } from 'crypto';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { CodexClient, type CodexConfig, type CodexBridge, type CodexBridgeJob } from '../../src/chat/CodexClient';

const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });

function fixture(legacy = false, bridge?: CodexBridge) {
  const directory = mkdtempSync(join(tmpdir(), 'coc-bot-codex-'));
  const db = new Database(':memory:');
  cleanup.push(() => {
    db.close();
    if (!resolve(directory).startsWith(resolve(tmpdir(), 'coc-bot-codex-'))) throw new Error('unexpected test directory');
    rmSync(directory, { recursive: true, force: true });
  });
  if (legacy) {
    db.exec('CREATE TABLE chat_codex_calls (id INTEGER PRIMARY KEY, group_id INTEGER NOT NULL, kind TEXT NOT NULL, ok INTEGER NOT NULL, ms INTEGER NOT NULL, created_at TEXT NOT NULL)');
    db.run('INSERT INTO chat_codex_calls VALUES (1, 1, ?, 1, 10, ?)', ['think', new Date().toISOString()]);
  }
  const config: CodexConfig = { bin: 'codex-stub', model: 'gpt-test', proxy: null, dailyLimit: 2,
    workDir: join(directory, 'work'), outputDir: join(directory, 'output') };
  return { db, config, client: new CodexClient(db, config, bridge) };
}

function stubCli(failure = false) {
  const commands: string[][] = [];
  const stub = spyOn(Bun, 'spawn').mockImplementation(((command: string[]) => {
    commands.push(command);
    const events = [
      { type: 'thread.started', thread_id: 'synthetic-thread' },
      ...(failure ? [{ type: 'turn.failed', error: { message: 'synthetic failure' } }]
        : [{ type: 'item.completed', item: { type: 'agent_message', text: '分析结果' } }]),
    ];
    return { stdout: new Blob([events.map((e) => JSON.stringify(e)).join('\n')]).stream(),
      stderr: new Blob(['']).stream(), exited: Promise.resolve(0), signalCode: null, kill: () => {} };
  }) as typeof Bun.spawn);
  cleanup.push(() => stub.mockRestore());
  return commands;
}

test('旧 Codex 额度记录迁移保留，重复初始化不重置计数或猜测历史模型', () => {
  const { db, config, client } = fixture(true);
  expect(client.usedToday()).toBe(1);
  new CodexClient(db, config);
  expect(client.remainingToday()).toBe(1);
  expect(db.query('SELECT model, effort FROM chat_codex_calls').get()).toEqual({ model: null, effort: null });
});

test('真实调用路径记录配置模型与 effort，额度耗尽前不再启动 CLI', async () => {
  const { db, client } = fixture();
  const commands = stubCli();
  expect(await client.think(1, '局部算法', 'medium')).toBe('分析结果');
  await client.think(2, '复杂设计', 'high');
  await expect(client.think(1, '第三次', 'medium')).rejects.toThrow('额度已用完');
  expect(commands).toHaveLength(2);
  expect(db.query('SELECT group_id, model, effort, ok FROM chat_codex_calls ORDER BY id').all()).toEqual([
    { group_id: 1, model: 'gpt-test', effort: 'medium', ok: 1 },
    { group_id: 2, model: 'gpt-test', effort: 'high', ok: 1 },
  ]);
  expect(commands[0]).toContain('shell_tool');
  expect(commands[0]).toContain('unified_exec');
  expect(JSON.parse(commands[0].at(-1)!.split('\n').at(-1)!)).toEqual({ question: '局部算法' });
});

test('失败外援仍消耗一次额度并记录档位；非法档位不启动 CLI', async () => {
  const { db, client } = fixture();
  const commands = stubCli(true);
  await expect(client.think(1, '问题', 'xhigh')).rejects.toThrow('synthetic failure');
  await expect(client.think(1, '问题', 'max' as 'high')).rejects.toThrow('不支持');
  expect(client.usedToday()).toBe(1);
  expect(commands).toHaveLength(1);
  expect(db.query('SELECT effort, ok FROM chat_codex_calls').get()).toEqual({ effort: 'xhigh', ok: 0 });
});

test('用户 Broker 外援保留主服务串行额度和实际模型档位，不启动本机 CLI', async () => {
  const jobs: CodexBridgeJob[] = [];
  const f = fixture(false, { available: async () => true, run: async (job) => { jobs.push(job); return { threadId: randomUUID(), messages: ['独立分析'] }; } });
  const commands = stubCli();
  expect(await f.client.think(1, '第一题', 'medium')).toBe('独立分析');
  await f.client.think(2, '第二题', 'high');
  await expect(f.client.think(3, '第三题', 'high')).rejects.toThrow('额度已用完');
  expect(commands).toHaveLength(0); expect(jobs.map(({ model, effort }) => ({ model, effort }))).toEqual([
    { model: 'gpt-test', effort: 'medium' }, { model: 'gpt-test', effort: 'high' }]);
  expect(f.client.usedToday()).toBe(2); expect(jobs[0]).not.toHaveProperty('command');
});

test('Broker 故障/空回答仍记失败，不能自动回退宿主身份', async () => {
  let empty = false;
  const f = fixture(false, { available: async () => true, run: async () => {
    if (!empty) throw new Error('broker disconnected'); return { threadId: randomUUID(), messages: [] };
  } }); const commands = stubCli();
  await expect(f.client.think(1, '问题', 'xhigh')).rejects.toThrow('broker disconnected'); empty = true;
  await expect(f.client.think(1, '问题', 'medium')).rejects.toThrow('没有给出回答');
  expect(commands).toHaveLength(0); expect(f.db.query('SELECT ok FROM chat_codex_calls').all()).toEqual([{ ok: 0 }, { ok: 0 }]);
});

test('Broker 图片交付真实字节到自有目录，拒绝结果路径穿越', async () => {
  const bytes = Buffer.from('synthetic-image'); let traversal = false;
  const f = fixture(false, { available: async () => true, run: async () => ({ threadId: traversal ? '../../outside' : randomUUID(), messages: [], image: bytes }) });
  const path = await f.client.image(1, '合成图片'); expect(path.startsWith(f.config.outputDir)).toBe(true); expect(readFileSync(path)).toEqual(bytes);
  traversal = true; await expect(f.client.image(1, '第二张')).rejects.toThrow('标识无效');
});

test('原生只读咨询不继承 bot 环境凭据', async () => {
  const f = fixture(); const original = process.env.ADMIN_SECRET; process.env.ADMIN_SECRET = 'synthetic-private-secret';
  let inherited: Record<string, unknown> | undefined;
  const stub = spyOn(Bun, 'spawn').mockImplementation(((command: string[], options: { env: Record<string, unknown> }) => {
    inherited = options.env;
    return { stdout: new Blob([JSON.stringify({ type: 'thread.started', thread_id: 'test' }) + '\n' + JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '分析' } })]).stream(), stderr: new Blob(['']).stream(), exited: Promise.resolve(0), kill() {} };
  }) as typeof Bun.spawn);
  cleanup.push(() => { stub.mockRestore(); if (original === undefined) delete process.env.ADMIN_SECRET; else process.env.ADMIN_SECRET = original; });
  await f.client.think(1, '问题', 'medium'); expect(inherited).not.toHaveProperty('ADMIN_SECRET'); expect(inherited).not.toHaveProperty('WINDSURF_API_KEY');
});
