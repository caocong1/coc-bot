/**
 * Offline coaching excerpts. Reads existing SQLite rows only; never starts the bot,
 * loads images, calls a model, or writes memories. Each learner file is a separate
 * case: loading multiple cases together can leak later answers through overlap.
 */
import { Database } from 'bun:sqlite';
import { createHash } from 'crypto';
import { existsSync, mkdirSync, writeFileSync } from 'fs';
import { dirname, join, resolve } from 'path';

export const COACHING_LIMITS = {
  groups: 8, anchorsPerGroup: 30, candidatesPerGroup: 10_000,
  previousMessages: 24, laterMessages: 24, laterMinutes: 15, turnsPerCase: 16,
  referencesPerCase: 12, referenceDepth: 4, segmentNodes: 512,
  textCharacters: 8_000, segmentCharacters: 64_000,
  transactionMs: 8_000, compactCaseBytes: 8 * 1024 * 1024,
} as const;
const SEED = 'coc-chat-coaching-v1';
const hash = (text: string) => createHash('sha256').update(text).digest('hex');

export interface CoachingOptions {
  groups: number[];
  since: string;
  until?: string;
  limit?: number;
  out?: string;
  /** Programmatic injection for isolated tests; CLI uses DATABASE_PATH. */
  databasePath?: string;
}

interface MessageRow {
  id: number; message_id: string | null; user_id: number; sender_name: string;
  sender_name_length: number;
  content: string; content_length: number; segments_json: string; segments_length: number;
  is_self: number; recalled: number; created_at: string;
}
interface Anchor { id: number; message_id: string; created_at: string }
interface TurnRow {
  id: number; started_at: string; ended_at: string | null; stop_reason: string | null;
  sent_count: number; tool_calls: number; has_error: number;
}
interface Link { kind: 'reply' | 'forward_message' | 'forward_container'; id: string }
const FIELDS = `id, message_id, user_id, substr(sender_name,1,200) AS sender_name, length(sender_name) AS sender_name_length,
  substr(content,1,${COACHING_LIMITS.textCharacters}) AS content, length(content) AS content_length,
  substr(segments_json,1,${COACHING_LIMITS.segmentCharacters}) AS segments_json,
  length(segments_json) AS segments_length, is_self, recalled, created_at`;

function iso(value: string, name: string): string {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
    || !Number.isFinite(Date.parse(value))) throw new Error(`${name} 必须是带时区的 ISO 时间`);
  const [year, month, day] = value.slice(0, 10).split('-').map(Number);
  if (month < 1 || month > 12 || day < 1 || day > new Date(Date.UTC(year, month, 0)).getUTCDate()) {
    throw new Error(`${name} 日期无效`);
  }
  return new Date(value).toISOString();
}

function redact(text: string): { text: string; urlsOmitted: number } {
  let urlsOmitted = 0;
  return { text: text.replace(/\b(?:https?:\/\/|file:\/\/\/|data:)[^\s<>"'「」【】\])]+/gi,
    () => { urlsOmitted++; return '[链接已省略]'; }), urlsOmitted };
}

function publicMessage(row: MessageRow) {
  const content = redact(row.recalled ? '[已撤回，采集时不导出正文]' : row.content);
  return {
    rowId: row.id, messageId: row.message_id, userId: row.user_id,
    senderName: redact(row.sender_name).text, sourceTime: row.created_at,
    senderNameTruncated: row.sender_name_length > 200,
    self: row.is_self === 1, recalledAtCollection: row.recalled === 1,
    text: content.text, urlsOmitted: content.urlsOmitted,
    textTruncated: !row.recalled && row.content_length > COACHING_LIMITS.textCharacters,
    sourceTextCharacters: row.content_length,
  };
}

function linksIn(row: MessageRow): { links: Link[]; incomplete: boolean; inlineForward: boolean } {
  if (row.recalled) return { links: [], incomplete: false, inlineForward: false };
  if (row.segments_length > COACHING_LIMITS.segmentCharacters) return { links: [], incomplete: true, inlineForward: false };
  let root: unknown;
  try { root = JSON.parse(row.segments_json); } catch { return { links: [], incomplete: true, inlineForward: false }; }
  const links: Link[] = [], seen = new Set<string>();
  let visited = 0, incomplete = false, inlineForward = false;
  const add = (kind: Link['kind'], value: unknown) => {
    if (typeof value !== 'string' && typeof value !== 'number') return;
    const id = String(value);
    if (!id || id.length > 128 || (kind !== 'forward_container' && !/^-?\d+$/.test(id))) return;
    const key = `${kind}:${id}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (links.length >= COACHING_LIMITS.referencesPerCase) { incomplete = true; return; }
    links.push({ kind, id });
  };
  const walk = (value: unknown, depth: number) => {
    if (value === null || typeof value !== 'object') return;
    if (++visited > COACHING_LIMITS.segmentNodes || depth > 12) { incomplete = true; return; }
    if (Array.isArray(value)) { for (const item of value) { if (visited > COACHING_LIMITS.segmentNodes) break; walk(item, depth + 1); } return; }
    const object = value as Record<string, unknown>;
    const data = object.data && typeof object.data === 'object' ? object.data as Record<string, unknown> : object;
    if (object.type === 'reply') add('reply', data.id);
    if (object.type === 'node') {
      add('forward_message', data.message_id ?? data.id);
      if (data.content !== undefined || data.message !== undefined || data.messages !== undefined) inlineForward = true;
    }
    if (object.type === 'forward') add('forward_container', data.id);
    if (!object.type && object.message_id !== undefined && (object.message !== undefined || object.content !== undefined)) add('forward_message', object.message_id);
    for (const key of ['content', 'message', 'messages']) if (data[key] !== undefined) walk(data[key], depth + 1);
  };
  walk(root, 0);
  return { links, incomplete, inlineForward };
}

export function collectCoaching(options: CoachingOptions) {
  const groups = [...new Set(options.groups)];
  if (!groups.length || groups.length > COACHING_LIMITS.groups || groups.some(id => !Number.isSafeInteger(id) || id <= 0)) {
    throw new Error(`必须明确指定 1–${COACHING_LIMITS.groups} 个有效群号，不能默认所有群`);
  }
  const since = iso(options.since, 'since'), until = iso(options.until ?? new Date().toISOString(), 'until');
  if (since > until) throw new Error('since 不能晚于 until');
  const limit = options.limit ?? 12;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > COACHING_LIMITS.anchorsPerGroup) throw new Error('limit 必须为 1–30');
  const databasePath = resolve(options.databasePath ?? process.env.DATABASE_PATH ?? 'data/storage/coc-bot.db');
  const out = resolve(options.out ?? join('data/chat/coaching/batches', new Date().toISOString().replace(/[:.]/g, '-')));
  if (existsSync(out)) throw new Error(`输出目录已存在，拒绝覆盖：${out}`);
  const db = new Database(databasePath, { readonly: true, create: false, strict: true });
  let capture;
  try {
    capture = db.transaction(() => {
      const started = Date.now(), capturedAt = new Date().toISOString();
      const tables = new Set(db.query<{ name: string }, []>(`SELECT name FROM sqlite_master WHERE type='table'
        AND name IN ('chat_messages','chat_members','chat_turns','chat_media','chat_stickers')`).all().map(row => row.name));
      if (!tables.has('chat_messages')) throw new Error('数据库没有 chat_messages；只读采集不会创建或迁移表');
      const groupReports: Array<Record<string, unknown>> = [];
      const cases: Array<{ id: string; learner: unknown; outcome: unknown; reasons: string[] }> = [];
      const globalReasons = new Set<string>();
      let caseBytes = 0, stopped = false;
      const expired = () => Date.now() - started >= COACHING_LIMITS.transactionMs;
      const byRow = db.query<MessageRow, [number, number]>(`SELECT ${FIELDS} FROM chat_messages WHERE group_id=? AND id=?`);
      const priorReference = db.query<MessageRow, [number, string, number]>(`SELECT ${FIELDS} FROM chat_messages
        WHERE group_id=? AND message_id=? AND id<? ORDER BY id DESC LIMIT 1`);

      for (const groupId of groups) {
        if (stopped || expired()) {
          stopped = true; globalReasons.add('collection_budget_exhausted');
          groupReports.push({ groupId, status: 'not_processed_budget' }); continue;
        }
        const maxRowId = db.query<{ id: number | null }, [number]>('SELECT MAX(id) id FROM chat_messages WHERE group_id=?').get(groupId)?.id ?? 0;
        const rows = db.query<Anchor, [number, string, string, number]>(`SELECT m.id,m.message_id,m.created_at FROM chat_messages m
          WHERE m.group_id=? AND m.is_self=0 AND m.recalled=0 AND m.user_id>0 AND m.message_id IS NOT NULL AND m.message_id!=''
          AND julianday(m.created_at)>=julianday(?) AND julianday(m.created_at)<=julianday(?)
          ${tables.has('chat_members') ? 'AND NOT EXISTS (SELECT 1 FROM chat_members b WHERE b.group_id=m.group_id AND b.user_id=m.user_id AND b.is_bot=1)' : ''}
          ORDER BY m.id LIMIT ?`).all(groupId, since, until, COACHING_LIMITS.candidatesPerGroup + 1);
        const candidateTruncated = rows.length > COACHING_LIMITS.candidatesPerGroup;
        if (candidateTruncated) globalReasons.add('candidate_scan_truncated');
        const inspected = rows.slice(0, COACHING_LIMITS.candidatesPerGroup);
        const selected = inspected.map(row => ({ row, order: hash(`${SEED}:${groupId}:${row.id}:${row.message_id}`) }))
          .sort((a, b) => a.order.localeCompare(b.order)).slice(0, limit).map(item => item.row).sort((a, b) => a.id - b.id);
        const report = { groupId, maxRowId, inspectedCandidates: inspected.length, candidateCountAtLeast: rows.length,
          candidateScanTruncated: candidateTruncated, selectedAnchors: selected.length, exportedCases: 0,
          sourceTimeRangeInspected: inspected.length ? { firstByRowId: inspected[0].created_at, lastByRowId: inspected.at(-1)!.created_at } : null };
        groupReports.push(report);
        for (const selectedAnchor of selected) {
          if (expired()) { stopped = true; globalReasons.add('transaction_time_budget_exhausted'); break; }
          const anchor = byRow.get(groupId, selectedAnchor.id)!;
          const reasons = new Set<string>();
          const prior = db.query<MessageRow, [number, number, number]>(`SELECT ${FIELDS} FROM chat_messages WHERE group_id=? AND id<? ORDER BY id DESC LIMIT ?`)
            .all(groupId, anchor.id, COACHING_LIMITS.previousMessages + 1);
          const earlierOmitted = prior.length > COACHING_LIMITS.previousMessages;
          if (earlierOmitted) reasons.add('prior_context_window_truncated');
          const before = prior.slice(0, COACHING_LIMITS.previousMessages).reverse();
          const contextRows = [...before, anchor];
          const quoted: MessageRow[] = [];
          const included = new Set(contextRows.map(row => row.id));
          const edges: Array<Record<string, unknown>> = [];
          const queue = contextRows.map(row => ({ row, depth: 0 }));
          let inlineForwardPresent = false;
          for (let index = 0; index < queue.length; index++) {
            const { row, depth } = queue[index];
            const extracted = linksIn(row);
            inlineForwardPresent ||= extracted.inlineForward;
            if (extracted.incomplete) reasons.add('source_segments_incomplete_or_budget_exceeded');
            for (const link of extracted.links) {
              if (edges.length >= COACHING_LIMITS.referencesPerCase) { reasons.add('reference_budget_exhausted'); break; }
              if (link.kind === 'forward_container') {
                edges.push({ fromRowId: row.id, kind: link.kind, idSha256: hash(link.id), status: 'opaque_forward_id_not_fetched' });
                reasons.add('forward_container_not_independently_resolved'); continue;
              }
              const found = priorReference.get(groupId, link.id, row.id);
              if (!found) {
                edges.push({ fromRowId: row.id, ...link, status: 'missing_or_not_prior_in_this_group' });
                reasons.add('reference_unavailable'); continue;
              }
              if (!included.has(found.id) && depth >= COACHING_LIMITS.referenceDepth) {
                edges.push({ fromRowId: row.id, ...link, status: 'reference_depth_budget_exhausted' });
                reasons.add('reference_depth_budget_exhausted'); continue;
              }
              edges.push({ fromRowId: row.id, ...link, status: found.recalled ? 'source_recalled_at_collection' : 'resolved_prior_in_group', rowId: found.id });
              if (!included.has(found.id)) { included.add(found.id); quoted.push(found); queue.push({ row: found, depth: depth + 1 }); }
            }
          }
          const mediaRefs = [...new Set([...contextRows, ...quoted].filter(row => !row.recalled)
            .flatMap(row => row.content.match(/\b(?:img|gen|stk|vid)-[a-zA-Z0-9_-]{1,80}\b/g) ?? []))];
          const media = mediaRefs.slice(0, 48).map(ref => {
            const registered = ref.startsWith('stk-') && tables.has('chat_stickers')
              ? db.query<{ id: string }, [string, number]>('SELECT id FROM chat_stickers WHERE id=? AND source_group_id=?').get(ref, groupId)
              : tables.has('chat_media') ? db.query<{ ref: string }, [string, number]>('SELECT ref FROM chat_media WHERE ref=? AND group_id=?').get(ref, groupId) : null;
            return { ref, registration: registered ? 'registered_in_this_group_at_collection' : 'unregistered_or_out_of_scope', pixels: 'not_loaded' };
          });
          if (mediaRefs.length > 48) reasons.add('media_reference_budget_exhausted');
          const publicRows = contextRows.map(publicMessage), publicQuoted = quoted.map(publicMessage);
          if ([...publicRows, ...publicQuoted].some(row => row.textTruncated || row.senderNameTruncated)) reasons.add('source_text_truncated');

          const expectedWindowEnd = new Date(Date.parse(anchor.created_at) + COACHING_LIMITS.laterMinutes * 60_000).toISOString();
          const observationWindowComplete = Math.min(Date.parse(until), Date.parse(capturedAt)) >= Date.parse(expectedWindowEnd);
          if (!observationWindowComplete) reasons.add('observation_time_window_incomplete');
          const end = new Date(Math.min(Date.parse(until), Date.parse(capturedAt), Date.parse(expectedWindowEnd))).toISOString();
          const after = db.query<MessageRow, [number, number, number, string, string, number]>(`SELECT ${FIELDS} FROM chat_messages
            WHERE group_id=? AND id>? AND id<=? AND julianday(created_at)>=julianday(?) AND julianday(created_at)<=julianday(?) ORDER BY id LIMIT ?`)
            .all(groupId, anchor.id, maxRowId, anchor.created_at, end, COACHING_LIMITS.laterMessages + 1);
          const laterTruncated = after.length > COACHING_LIMITS.laterMessages;
          if (laterTruncated) reasons.add('later_context_window_truncated');
          const later = after.slice(0, COACHING_LIMITS.laterMessages).map(publicMessage);
          if (later.some(row => row.textTruncated || row.senderNameTruncated)) reasons.add('later_text_truncated');
          const turns = tables.has('chat_turns') ? db.query<TurnRow, [number, string, string, number]>(`SELECT id,started_at,ended_at,substr(stop_reason,1,64) stop_reason,sent_count,tool_calls,
            CASE WHEN error IS NULL OR error='' THEN 0 ELSE 1 END has_error FROM chat_turns
            WHERE group_id=? AND julianday(started_at)<=julianday(?) AND (ended_at IS NULL OR julianday(ended_at)>=julianday(?))
            ORDER BY id LIMIT ?`).all(groupId, end, anchor.created_at, COACHING_LIMITS.turnsPerCase + 1) : [];
          if (turns.length > COACHING_LIMITS.turnsPerCase) reasons.add('associated_turns_truncated');
          const id = `case-${hash(`${groupId}:${anchor.id}:${anchor.message_id}`).slice(0, 20)}`;
          const learner = { format: 'coc-chat-coaching-learner-v1', id, groupId,
            anchor: publicRows.at(-1), contextBefore: publicRows.slice(0, -1), quotedHistory: publicQuoted,
            references: edges, inlineForwardPresent, media,
            coverage: { earlierOmitted, previousMessageLimit: COACHING_LIMITS.previousMessages,
              exactModelInput: false, recordOrder: 'sqlite_row_id', sourceTimesMayDifferFromIngestionOrder: true },
            instructions: '仅本例作答时点资料；原始图像未加载。不要读取其他案例或outcomes；缺失背景保持未知。' };
          const outcome = { id, groupId, anchorRowId: anchor.id, evaluatorBlind: false,
            association: 'temporal_only', observationUntil: end, expectedWindowEnd, observationWindowComplete,
            followupReason: observationWindowComplete ? null : 'observation_window_incomplete_recollect_after_end',
            laterMessages: later, laterTruncated,
            delivery: later.some(row => row.self && !row.recalledAtCollection)
              ? 'self_message_observed_temporally_not_proven_response' : 'no_delivery_reason_unknown',
            turns: turns.slice(0, COACHING_LIMITS.turnsPerCase).map(({ has_error, ...turn }) => ({ ...turn,
              stop_reason: turn.stop_reason === null ? null : ['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled', 'error', 'unknown'].includes(turn.stop_reason)
                ? turn.stop_reason : 'other_value_omitted',
              hasError: has_error === 1, errorDetailsOmitted: has_error === 1, association: 'temporal_only' })),
            turnsAvailable: tables.has('chat_turns'), partial: reasons.size > 0, partialReasons: [...reasons] };
          const bytes = Buffer.byteLength(JSON.stringify(learner)) + Buffer.byteLength(JSON.stringify(outcome));
          if (caseBytes + bytes > COACHING_LIMITS.compactCaseBytes) { stopped = true; globalReasons.add('compact_case_payload_budget_exhausted'); break; }
          caseBytes += bytes; cases.push({ id, learner, outcome, reasons: [...reasons] }); report.exportedCases++;
        }
      }
      return { cases, capturedAt, groupReports, caseBytes, globalReasons: [...globalReasons],
        transactionElapsedMs: Date.now() - started, knownBotExclusionAvailable: tables.has('chat_members') };
    })();
  } finally { db.close(); }

  // The snapshot is closed before writing artifacts. Exclusive creation never replaces a previous batch.
  mkdirSync(dirname(out), { recursive: true });
  mkdirSync(out);
  const files: Record<string, { sha256: string; bytes: number }> = {};
  const save = (relativePath: string, value: unknown) => {
    const file = join(out, relativePath), text = JSON.stringify(value, null, 2) + '\n';
    mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text, { flag: 'wx' });
    files[relativePath.replaceAll('\\', '/')] = { sha256: hash(text), bytes: Buffer.byteLength(text) };
  };
  for (const item of capture.cases) save(`cases/${item.id}/learner.json`, item.learner);
  save('learner.json', { format: 'coc-chat-coaching-index-v1', caseIsolationRequired: true,
    warning: '逐例使用独立上下文；较晚案例的历史可能泄露较早案例结果，不能整包交给同一代理当盲测。',
    cases: capture.cases.map(item => ({ id: item.id, file: `cases/${item.id}/learner.json` })) });
  save('outcomes.json', { format: 'coc-chat-coaching-outcomes-v1', evaluatorBlind: false,
    warning: '之后发生的消息和时间关联轮次仅供事后核对；不证明理解正确、满意或主动沉默。', cases: capture.cases.map(item => item.outcome) });
  const manifest = {
    format: 'coc-chat-coaching-batch-v1', capturedAt: capture.capturedAt, since, until, groups,
    databasePath, readOnly: true, consistentReadTransaction: true,
    status: capture.globalReasons.length || capture.cases.some(item => item.reasons.length) ? 'partial' : 'bounded_excerpts',
    partialReasons: capture.globalReasons, requestedAnchorsPerGroup: limit, exportedCases: capture.cases.length,
    partialCases: capture.cases.filter(item => item.reasons.length).map(item => ({ id: item.id, reasons: item.reasons })),
    groupReports: capture.groupReports, limits: COACHING_LIMITS, compactCaseBytes: capture.caseBytes,
    artifactBytesExcludingManifest: Object.values(files).reduce((sum, file) => sum + file.bytes, 0),
    transactionElapsedMs: capture.transactionElapsedMs,
    sampling: { seed: SEED, method: 'lowest_sha256_of_group_row_message_ids', dependsOnBotOutcomes: false,
      eligible: 'unrecalled_nonself_messages_with_QQ_message_id_excluding_current_known_bots',
      knownBotExclusionAvailable: capture.knownBotExclusionAvailable,
      humanIdentityVerified: false, overflow: 'first_candidate_rows_only_reported_as_partial' },
    limitations: [
      '聊天记录摘录，不是当时模型输入的精确重放；历史prompt、工具证据、记忆和成员档案均未恢复。',
      '源时间来自已保存消息，rowId为入库顺序；无单独入库时间，迟到或补录消息不能当作当时已被模型看到。',
      'is_bot与撤回状态为采集时记录；其他未标记bot无法识别，不从昵称、性别或语义猜测身份。',
      '引用只解析同群、先于引用者入库的消息；不请求QQ转发内容或跨群资料。图片仅核对当前注册状态，未加载像素。',
      '正文URL全部省略，原始segments、临时媒体URL、inner_text、memory及profile均不导出；省略可能影响理解。',
      '后续窗口最多15分钟/24条；observationWindowComplete只描述时间窗是否成熟，laterTruncated另描述条数截断。未成熟需在窗口结束后以更晚截止重新采集。',
      '轮次按时间关联而无消息级因果关系；无发送原因未知，仅保留有无错误，不导出原始错误详情。',
      '单例learner须独立提交。同一事件或重叠上下文不能分到训练与评测两侧；现有脚本不判断事件是否相同。',
      '候选无质量标签。人类反馈、模型解释、事实查证与个人偏好须分开保存，不以无回应或模型PASS充当真值。',
      '时间预算在查询之间检查，SQLite单次读取仍可能受数据库大小或锁等待影响。',
      '8MiB预算按案例compact JSON载荷计数，含缩进的实际文件更大；各文件实际字节数另列files。',
    ], files,
  };
  writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
  return { out, manifest };
}

export function parseCoachingArgs(args: string[]): CoachingOptions {
  const allowed = new Set(['groups', 'since', 'until', 'limit', 'out']);
  const values = new Map<string, string>();
  for (const value of args) {
    const match = /^--([^=]+)=(.+)$/.exec(value);
    if (!match || !allowed.has(match[1]) || values.has(match[1])) throw new Error(`未知、重复或空参数：${value}`);
    values.set(match[1], match[2]);
  }
  if (!values.has('groups') || !values.has('since')) throw new Error('必须提供 --groups=群号,群号 和 --since=带时区ISO时间');
  if (!/^\d+(,\d+)*$/.test(values.get('groups')!)) throw new Error('groups 必须是逗号分隔的完整群号');
  if (values.has('limit') && !/^\d+$/.test(values.get('limit')!)) throw new Error('limit 必须是整数');
  return { groups: values.get('groups')!.split(',').map(Number), since: values.get('since')!,
    until: values.get('until'), limit: values.has('limit') ? Number(values.get('limit')) : undefined, out: values.get('out') };
}

if (import.meta.main) {
  try {
    if (Bun.argv.slice(2).some(arg => arg === '--help' || arg === '-h')) {
      console.log('用法：bun run scripts/chat/collect-coaching.ts --groups=群号,群号 --since=2026-11-05T00:00:00+08:00 [--until=ISO] [--limit=12] [--out=新目录]');
      console.log('数据库：DATABASE_PATH 或 data/storage/coc-bot.db。只读、不联网；默认输出 data/chat/coaching/batches/时间戳。最多8群，每群1–30个人类候选锚点。');
    } else {
      const result = collectCoaching(parseCoachingArgs(Bun.argv.slice(2)));
      console.log(`已采集 ${result.manifest.exportedCases} 个案例（${result.manifest.status}）：${result.out}`);
      console.log('逐例读取 cases/<id>/learner.json；outcomes仅供事后教学，不能当作精确模型重放或自动正确率。');
    }
  } catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
