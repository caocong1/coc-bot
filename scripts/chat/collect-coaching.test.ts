import { afterEach, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { basename, dirname, join, resolve } from 'path';
import { COACHING_LIMITS, collectCoaching, parseCoachingArgs } from './collect-coaching';

const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });
const at = (minute: number) => new Date(Date.UTC(2026, 10, 5, 2, minute)).toISOString();
const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

function fixture(optionalTables = true) {
  const dir = mkdtempSync(join(tmpdir(), 'coc-coaching-'));
  cleanup.push(() => {
    const target = resolve(dir);
    if (dirname(target) !== resolve(tmpdir()) || !basename(target).startsWith('coc-coaching-')) throw new Error('Refusing unsafe test cleanup');
    rmSync(target, { recursive: true, force: true });
  });
  const path = join(dir, 'fixture.db'), db = new Database(path);
  cleanup.push(() => db.close());
  db.exec(`CREATE TABLE chat_messages (id INTEGER PRIMARY KEY,group_id INTEGER,message_id TEXT,user_id INTEGER,
    sender_name TEXT,content TEXT,segments_json TEXT,is_self INTEGER,recalled INTEGER,created_at TEXT);
    CREATE INDEX messages_group ON chat_messages(group_id,id);
    CREATE INDEX messages_id ON chat_messages(group_id,message_id);`);
  if (optionalTables) db.exec(`CREATE TABLE chat_members (group_id INTEGER,user_id INTEGER,is_bot INTEGER);
    CREATE TABLE chat_media (ref TEXT,group_id INTEGER);
    CREATE TABLE chat_stickers (id TEXT,source_group_id INTEGER);
    CREATE TABLE chat_turns (id INTEGER PRIMARY KEY,group_id INTEGER,started_at TEXT,ended_at TEXT,
      stop_reason TEXT,sent_count INTEGER,tool_calls INTEGER,error TEXT);`);
  // No profile, memory, raw media URL or inner_text columns exist in this fixture.
  let sequence = 0;
  const add = (group: number, messageId: string | null, text: string,
    opts: { self?: boolean; user?: number; minute?: number; recalled?: boolean; segments?: unknown[] } = {}) => {
    const id = ++sequence;
    db.run('INSERT INTO chat_messages VALUES(?,?,?,?,?,?,?,?,?,?)',
      [id, group, messageId, opts.user ?? (opts.self ? 999 : 101), `成员${opts.user ?? 101}`, text,
        JSON.stringify(opts.segments ?? []), opts.self ? 1 : 0, opts.recalled ? 1 : 0, at(opts.minute ?? 0)]);
    return id;
  };
  let run = 0;
  const collect = (extra: Partial<Parameters<typeof collectCoaching>[0]> = {}) => {
    const result = collectCoaching({ groups: [1], since: at(0), until: at(10), limit: 30,
      out: join(dir, `batch-${++run}`), databasePath: path, ...extra });
    const index = JSON.parse(readFileSync(join(result.out, 'learner.json'), 'utf8'));
    const learners = index.cases.map((item: { file: string }) => JSON.parse(readFileSync(join(result.out, item.file), 'utf8')));
    const outcomes = JSON.parse(readFileSync(join(result.out, 'outcomes.json'), 'utf8'));
    return { ...result, index, learners, outcomes };
  };
  return { dir, path, db, add, collect };
}

test('只读不建表、不联网；明确群号隔离，未知bot身份不伪称已验证', () => {
  const f = fixture(false);
  f.add(1, '10', '本群原话'); f.add(2, '20', '别群机密');
  const before = sha(f.path);
  const forbiddenFetch = Object.assign(async (_input: Parameters<typeof fetch>[0], _init?: Parameters<typeof fetch>[1]) => {
    throw new Error('采集不能联网');
  }, { preconnect: globalThis.fetch.preconnect });
  const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(forbiddenFetch);
  cleanup.push(() => fetchSpy.mockRestore());
  const result = f.collect();
  expect(sha(f.path)).toBe(before);
  expect(f.db.query("SELECT name FROM sqlite_master WHERE type='table'").all()).toEqual([{ name: 'chat_messages' }]);
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(result.learners).toHaveLength(1);
  expect(JSON.stringify(result)).not.toContain('别群机密');
  expect(result.manifest.sampling.humanIdentityVerified).toBe(false);
  expect(result.manifest.sampling.knownBotExclusionAvailable).toBe(false);
});

test('作答前资料与事后原答物理分开，正文URL及segments临时地址不导出', () => {
  const f = fixture();
  f.add(1, '1', '早先背景', { minute: -1 });
  const anchor = f.add(1, '2', '看这个 [图片 img-local] https://qq.example/img?rkey=PRIVATE_TOKEN', {
    segments: [{ type: 'image', data: { url: 'https://qq.example/RAW_SEGMENT_SECRET' } }],
  });
  f.db.run('INSERT INTO chat_media VALUES (?,?)', ['img-local', 1]);
  f.add(1, '3', '之后的bot错误原答', { self: true, minute: 1 });
  f.add(1, '4', '之后的真人纠正', { minute: 2 });
  const result = f.collect();
  const learner = result.learners.find((item: any) => item.anchor.rowId === anchor);
  expect(JSON.stringify(learner)).not.toContain('之后的');
  expect(JSON.stringify(learner)).not.toContain('PRIVATE_TOKEN');
  expect(JSON.stringify(learner)).not.toContain('RAW_SEGMENT_SECRET');
  expect(learner.anchor.urlsOmitted).toBe(1);
  expect(learner.media).toEqual([{ ref: 'img-local', registration: 'registered_in_this_group_at_collection', pixels: 'not_loaded' }]);
  expect(JSON.stringify(result.index)).not.toContain('之后的');
  expect(result.index.caseIsolationRequired).toBe(true);
  expect(JSON.stringify(result.outcomes)).toContain('之后的bot错误原答');
  expect(result.outcomes.cases.find((item: any) => item.anchorRowId === anchor).association).toBe('temporal_only');
  expect(result.manifest.limitations.join('\n')).toContain('重叠上下文不能分到训练与评测两侧');
});

test('引用只取同群且先于引用者的精确原话，缺引用和转发缺口明确保留', () => {
  const f = fixture();
  f.add(1, '100', '可核对的旧原话', { minute: -1 });
  f.add(2, '800', '跨群秘密', { minute: -1 });
  for (let i = 0; i <= COACHING_LIMITS.previousMessages; i++) f.add(1, String(200 + i), '中间的历史原话', { minute: -1 });
  f.add(1, '101', '引用三条 [图片 img-foreign]', { segments: [
    { type: 'reply', data: { id: '100' } }, { type: 'reply', data: { id: '800' } },
    { type: 'node', data: { id: '900' } },
    { type: 'forward', data: { id: 'https://temp.example/FORWARD_SECRET' } },
  ] });
  f.add(1, '900', '还未发生的原答', { self: true, minute: 1 });
  f.db.run('INSERT INTO chat_media VALUES (?,?)', ['img-foreign', 2]);
  const result = f.collect(), learner = result.learners[0];
  expect(JSON.stringify(learner)).toContain('可核对的旧原话');
  expect(learner.quotedHistory.map((message: any) => message.messageId)).toContain('100');
  expect(JSON.stringify(learner)).not.toContain('跨群秘密');
  expect(JSON.stringify(learner)).not.toContain('还未发生的原答');
  expect(JSON.stringify(learner)).not.toContain('FORWARD_SECRET');
  expect(learner.references.filter((link: any) => link.status === 'missing_or_not_prior_in_this_group')).toHaveLength(2);
  expect(learner.references.some((link: any) => link.status === 'opaque_forward_id_not_fetched')).toBe(true);
  expect(learner.media[0].registration).toBe('unregistered_or_out_of_scope');
  expect(result.manifest.status).toBe('partial');
});

test('无外发只记原因未知，错误独立；正常、错误与其他群轮次不能推导主动沉默', () => {
  const f = fixture();
  const anchor = f.add(1, '1', '分享一件事');
  f.db.run('INSERT INTO chat_turns VALUES(1,1,?,?,?,0,0,NULL)', [at(0), at(1), 'end_turn']);
  f.db.run('INSERT INTO chat_turns VALUES(2,1,?,?,?,0,1,?)', [at(2), at(3), 'error', '独立错误']);
  f.db.run('INSERT INTO chat_turns VALUES(3,2,?,?,?,1,1,?)', [at(2), at(3), 'error', '别群错误机密']);
  const result = f.collect(), outcome = result.outcomes.cases.find((item: any) => item.anchorRowId === anchor);
  expect(outcome.delivery).toBe('no_delivery_reason_unknown');
  expect(outcome.turns).toHaveLength(2);
  expect(outcome.turns[0].hasError).toBe(false);
  expect(outcome.turns[1].hasError).toBe(true);
  expect(outcome.turns[1].errorDetailsOmitted).toBe(true);
  expect(JSON.stringify(outcome)).not.toContain('独立错误');
  expect(outcome.turns.every((turn: any) => turn.association === 'temporal_only')).toBe(true);
  expect(JSON.stringify(outcome)).not.toContain('silent');
  expect(JSON.stringify(outcome)).not.toContain('别群错误机密');
});

test('仅观察1秒的无回复不算完整时间窗，时间成熟与条数截断分别记录', () => {
  const f = fixture(false);
  f.add(1, '1', '刚发出的人类消息');
  const oneSecond = new Date(Date.parse(at(0)) + 1_000).toISOString();
  const early = f.collect({ until: oneSecond }).outcomes.cases[0];
  expect(early.delivery).toBe('no_delivery_reason_unknown');
  expect(early.observationUntil).toBe(oneSecond);
  expect(early.expectedWindowEnd).toBe(at(15));
  expect(early.observationWindowComplete).toBe(false);
  expect(early.followupReason).toBe('observation_window_incomplete_recollect_after_end');
  expect(early.partialReasons).toContain('observation_time_window_incomplete');
  const mature = f.collect({ until: at(15) }).outcomes.cases[0];
  expect(mature.observationWindowComplete).toBe(true);
  expect(mature.laterTruncated).toBe(false);
  expect(mature.delivery).toBe('no_delivery_reason_unknown');
  for (let i = 0; i <= COACHING_LIMITS.laterMessages; i++) f.add(1, String(100 + i), '后续bot消息', { self: true, minute: 1 });
  const bounded = f.collect({ until: at(15) }).outcomes.cases[0];
  expect(bounded.observationWindowComplete).toBe(true);
  expect(bounded.laterTruncated).toBe(true);
  expect(bounded.partialReasons).toContain('later_context_window_truncated');
});

test('锚点样本固定且不依赖bot有无发送，排除已知bot、撤回和无消息号通知', () => {
  const f = fixture();
  for (let i = 1; i <= 20; i++) f.add(1, String(i), `消息${i}`);
  f.db.run('INSERT INTO chat_members VALUES (1,202,1)');
  f.add(1, '50', '已知其他bot', { user: 202 });
  f.add(1, '51', '撤回的内容', { recalled: true });
  f.add(1, null, '戳一戳通知');
  const first = f.collect({ limit: 5 });
  f.add(1, '60', '新增bot回复', { self: true, minute: 1 });
  const second = f.collect({ limit: 5 });
  expect(first.learners.map((item: any) => item.anchor.rowId)).toEqual(second.learners.map((item: any) => item.anchor.rowId));
  expect(second.manifest.groupReports[0].inspectedCandidates).toBe(20);
  expect(JSON.stringify(second.learners.map((item: any) => item.anchor))).not.toContain('已知其他bot');
});

test('预算截断显式partial：旧上下文、长正文、候选池都不伪称完整', () => {
  const f = fixture(false);
  f.db.transaction(() => {
    for (let i = 0; i < COACHING_LIMITS.previousMessages + 1; i++) f.add(1, String(i + 1), '早先原话', { minute: -1 });
    for (let i = 0; i <= COACHING_LIMITS.candidatesPerGroup; i++) f.add(1, String(i + 100), '甲'.repeat(i === 0 ? 9000 : 1));
  })();
  const result = f.collect({ limit: 1 });
  expect(result.manifest.status).toBe('partial');
  expect(result.manifest.partialReasons).toContain('candidate_scan_truncated');
  expect(result.manifest.groupReports[0].candidateCountAtLeast).toBe(COACHING_LIMITS.candidatesPerGroup + 1);
  if (!result.manifest.exportedCases) expect(result.manifest.partialReasons).toContain('transaction_time_budget_exhausted');
  const long = fixture(false);
  for (let i = 0; i <= COACHING_LIMITS.previousMessages; i++) long.add(1, String(i + 100), '旧原话', { minute: -1 });
  long.add(1, '1', '甲'.repeat(9000));
  const one = long.collect();
  expect(one.learners[0].anchor.textTruncated).toBe(true);
  expect(one.learners[0].anchor.text.length).toBe(COACHING_LIMITS.textCharacters);
  expect(one.manifest.partialCases[0].reasons).toContain('source_text_truncated');
  expect(one.manifest.partialCases[0].reasons).toContain('prior_context_window_truncated');
}, 60_000);

test('参数边界、新目录防覆盖及缺失数据库不创建文件', () => {
  const f = fixture(false);
  expect(() => parseCoachingArgs(['--since=' + at(0)])).toThrow('必须提供');
  expect(() => parseCoachingArgs(['--groups=1', '--since=' + at(0), '--groups=2'])).toThrow('重复');
  expect(() => f.collect({ groups: [] })).toThrow('明确指定');
  expect(() => f.collect({ since: '2026-11-05T02:00:00' })).toThrow('带时区');
  expect(() => f.collect({ since: '2026-02-30T02:00:00Z' })).toThrow('日期无效');
  expect(() => f.collect({ limit: 31 })).toThrow('1–30');
  const first = f.collect();
  expect(() => f.collect({ out: first.out })).toThrow('拒绝覆盖');
  const missing = join(f.dir, 'not-created.db');
  expect(() => f.collect({ databasePath: missing })).toThrow();
  expect(existsSync(missing)).toBe(false);
  expect(readdirSync(first.out).sort()).toEqual(['learner.json', 'manifest.json', 'outcomes.json']);
});
