/**
 * 聊天模式持久化层（SQLite，bun:sqlite 原生，无 ORM）
 *
 * - chat_messages：原始群聊日志，永久保留，FTS5 全文索引（应用层 CJK 二元组分词，见 TextTokens）
 * - chat_members：成员档案（AI 维护的活文档 + 好感度）
 * - chat_memories：长期记忆（类型化事实，带来源、重要度、访问统计；过时记忆只作废不删除）
 * - chat_persona_versions：人设版本历史（可回滚）
 * - chat_groups：每群开关、ACP 会话、情绪
 * - chat_stickers / chat_media / chat_schedules / chat_turns
 */

import type { Database } from 'bun:sqlite';
import {
  BASELINE_MOOD,
  isThinkingLevel,
  type ChatGroupState,
  type ChatInteraction,
  type ChatInteractionReceipt,
  type ChatMediaRecord,
  type ChatMemberRecord,
  type ChatMemoryRecord,
  type ChatMessageRecord,
  type ChatScheduleRecord,
  type ChatStickerRecord,
  type ChatWorkNoteRecord,
  type MemoryKind,
  type MoodState,
  type PersonaVersion,
} from './ChatTypes';
import { ftsDocument, ftsQuery, likeFallbackTerms } from './TextTokens';
import type { ChatDeliveryReceipt, SentChatMessage } from './ChatReplyReview';
import type { AudioReplyDraft } from './ChatAudioTypes';

export interface ChatReplyRecovery {
  id: number; groupId: number; turnId: number; updatedAt: string;
  draft: string; replyTo?: string; initialContext: string; toolEvidence: string[]; sentMessages: SentChatMessage[];
  audio?: AudioReplyDraft;
  image?: string;
}

const now = () => new Date().toISOString();

export function migrateChatSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS chat_groups (
      group_id INTEGER PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 0,
      group_name TEXT NOT NULL DEFAULT '',
      session_id TEXT,
      session_started_at TEXT,
      session_turns INTEGER NOT NULL DEFAULT 0,
      attention_json TEXT NOT NULL DEFAULT '{}',
      mood_json TEXT NOT NULL DEFAULT '{}',
      next_thinking_level TEXT,
      last_seen_row_id INTEGER NOT NULL DEFAULT 0,
      last_turn_at TEXT,
      last_spoke_at TEXT,
      last_sleep_at TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS chat_session_prompts (
      group_id INTEGER PRIMARY KEY,
      session_id TEXT NOT NULL,
      contract TEXT NOT NULL,
      rules_sha256 TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS chat_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL,
      message_id TEXT,
      user_id INTEGER NOT NULL,
      sender_name TEXT NOT NULL,
      content TEXT NOT NULL,
      segments_json TEXT NOT NULL DEFAULT '[]',
      is_self INTEGER NOT NULL DEFAULT 0,
      recalled INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_chat_messages_group ON chat_messages(group_id, id);
    CREATE INDEX IF NOT EXISTS idx_chat_messages_msgid ON chat_messages(group_id, message_id);
    CREATE INDEX IF NOT EXISTS idx_chat_messages_user ON chat_messages(group_id, user_id, id);

    -- FTS 列存应用层分好的词（rowid = chat_messages.id），由代码维护
    CREATE VIRTUAL TABLE IF NOT EXISTS chat_messages_fts USING fts5(tok);

    CREATE TABLE IF NOT EXISTS chat_members (
      group_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      nickname TEXT NOT NULL DEFAULT '',
      card TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL DEFAULT '',
      msg_count INTEGER NOT NULL DEFAULT 0,
      first_seen_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      is_bot INTEGER NOT NULL DEFAULT 0,
      affinity INTEGER NOT NULL DEFAULT 0,
      profile TEXT NOT NULL DEFAULT '',
      profile_updated_at TEXT,
      PRIMARY KEY (group_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS chat_memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL,
      kind TEXT NOT NULL,
      subject_user_id INTEGER,
      content TEXT NOT NULL,
      importance INTEGER NOT NULL DEFAULT 5,
      tags TEXT NOT NULL DEFAULT '',
      source_message_ids TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_accessed_at TEXT,
      access_count INTEGER NOT NULL DEFAULT 0,
      superseded_by INTEGER,
      invalid_at TEXT,
      embedding BLOB,
      embedding_key TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_chat_memories_group ON chat_memories(group_id, invalid_at);
    CREATE INDEX IF NOT EXISTS idx_chat_memories_subject ON chat_memories(group_id, subject_user_id);

    CREATE VIRTUAL TABLE IF NOT EXISTS chat_memories_fts USING fts5(tok);

    CREATE TABLE IF NOT EXISTS chat_persona_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope TEXT NOT NULL,
      content TEXT NOT NULL,
      author TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_chat_persona_scope ON chat_persona_versions(scope, id);

    CREATE TABLE IF NOT EXISTS chat_stickers (
      id TEXT PRIMARY KEY,
      file_path TEXT NOT NULL,
      description TEXT NOT NULL,
      tags TEXT NOT NULL DEFAULT '',
      source_group_id INTEGER,
      source_user_id INTEGER,
      use_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS chat_stickers_fts USING fts5(tok);

    CREATE TABLE IF NOT EXISTS chat_media (
      ref TEXT PRIMARY KEY,
      group_id INTEGER NOT NULL,
      message_id TEXT,
      url TEXT NOT NULL DEFAULT '',
      file TEXT NOT NULL DEFAULT '',
      is_sticker INTEGER NOT NULL DEFAULT 0,
      summary TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS chat_schedules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL,
      due_at TEXT NOT NULL,
      note TEXT NOT NULL,
      created_at TEXT NOT NULL,
      done_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_chat_schedules_due ON chat_schedules(done_at, due_at);

    CREATE TABLE IF NOT EXISTS chat_work_notes (
      group_id INTEGER NOT NULL,
      revision INTEGER NOT NULL,
      content TEXT NOT NULL,
      source_message_ids TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL,
      PRIMARY KEY (group_id, revision)
    );

    CREATE TABLE IF NOT EXISTS chat_turns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL,
      trigger TEXT NOT NULL,
      thinking_level TEXT NOT NULL,
      started_at TEXT NOT NULL,
      ended_at TEXT,
      stop_reason TEXT,
      sent_count INTEGER NOT NULL DEFAULT 0,
      tool_calls INTEGER NOT NULL DEFAULT 0,
      inner_text TEXT NOT NULL DEFAULT '',
      error TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_chat_turns_group ON chat_turns(group_id, id);

    -- 成功回执在发送工具返回前同步写入，不能依赖异步聊天观察或整轮正常结束。
    CREATE TABLE IF NOT EXISTS chat_delivery_receipts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL,
      turn_id INTEGER NOT NULL,
      message_id INTEGER NOT NULL,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (group_id, message_id)
    );
    CREATE INDEX IF NOT EXISTS idx_chat_delivery_receipts_group ON chat_delivery_receipts(group_id, id);

    CREATE TABLE IF NOT EXISTS chat_interaction_receipts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL,
      turn_id INTEGER NOT NULL,
      actor_user_id INTEGER,
      target_user_id INTEGER NOT NULL,
      target_message_id TEXT,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_chat_interaction_group ON chat_interaction_receipts(group_id, id);
    CREATE INDEX IF NOT EXISTS idx_chat_interaction_message ON chat_interaction_receipts(group_id, target_message_id, id);
    CREATE INDEX IF NOT EXISTS idx_chat_interaction_user ON chat_interaction_receipts(group_id, target_user_id, id);

    CREATE TABLE IF NOT EXISTS chat_reply_recoveries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL,
      turn_id INTEGER NOT NULL,
      payload_json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      resolved_at TEXT,
      resolution TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_chat_reply_recovery_group ON chat_reply_recoveries(group_id, resolved_at, id);
  `);
  const memoryColumns = db.query<{ name: string }, []>('PRAGMA table_info(chat_memories)').all();
  if (!memoryColumns.some((column) => column.name === 'embedding_key')) {
    db.exec('ALTER TABLE chat_memories ADD COLUMN embedding_key TEXT');
  }
}

/* ─── row mappers ─── */

interface GroupRow {
  group_id: number; enabled: number; group_name: string; session_id: string | null;
  session_started_at: string | null; session_turns: number; attention_json: string; mood_json: string;
  next_thinking_level: string | null; last_seen_row_id: number; last_turn_at: string | null;
  last_spoke_at: string | null; last_sleep_at: string | null; updated_at: string;
}

interface MessageRow {
  id: number; group_id: number; message_id: string | null; user_id: number; sender_name: string;
  content: string; is_self: number; recalled: number; created_at: string;
}

interface MemberRow {
  group_id: number; user_id: number; nickname: string; card: string; role: string; msg_count: number;
  first_seen_at: string; last_seen_at: string; is_bot: number; affinity: number; profile: string;
  profile_updated_at: string | null;
}

interface MemoryRow {
  id: number; group_id: number; kind: string; subject_user_id: number | null; content: string;
  importance: number; tags: string; source_message_ids: string; created_at: string; updated_at: string;
  last_accessed_at: string | null; access_count: number; superseded_by: number | null; invalid_at: string | null;
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try { return { ...fallback, ...JSON.parse(raw) } as T; } catch { return fallback; }
}

function toGroup(row: GroupRow): ChatGroupState {
  return {
    groupId: row.group_id,
    enabled: row.enabled === 1,
    groupName: row.group_name,
    sessionId: row.session_id,
    sessionStartedAt: row.session_started_at,
    sessionTurns: row.session_turns,
    mood: parseJson<MoodState>(row.mood_json, BASELINE_MOOD),
    nextThinkingLevel: isThinkingLevel(row.next_thinking_level) ? row.next_thinking_level : null,
    lastSeenMessageRowId: row.last_seen_row_id,
    lastTurnAt: row.last_turn_at,
    lastSpokeAt: row.last_spoke_at,
    lastSleepAt: row.last_sleep_at,
    updatedAt: row.updated_at,
  };
}

function toMessage(row: MessageRow): ChatMessageRecord {
  return {
    id: row.id,
    groupId: row.group_id,
    messageId: row.message_id,
    userId: row.user_id,
    senderName: row.sender_name,
    content: row.content,
    isSelf: row.is_self === 1,
    recalled: row.recalled === 1,
    createdAt: row.created_at,
  };
}

function toMember(row: MemberRow): ChatMemberRecord {
  return {
    groupId: row.group_id,
    userId: row.user_id,
    nickname: row.nickname,
    card: row.card,
    role: row.role,
    msgCount: row.msg_count,
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
    isBot: row.is_bot === 1,
    affinity: row.affinity,
    profile: row.profile,
    profileUpdatedAt: row.profile_updated_at,
  };
}

function toMemory(row: MemoryRow): ChatMemoryRecord {
  return {
    id: row.id,
    groupId: row.group_id,
    kind: row.kind as MemoryKind,
    subjectUserId: row.subject_user_id,
    content: row.content,
    importance: row.importance,
    tags: row.tags,
    sourceMessageIds: row.source_message_ids,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastAccessedAt: row.last_accessed_at,
    accessCount: row.access_count,
    supersededBy: row.superseded_by,
    invalidAt: row.invalid_at,
  };
}

/* ─── store ─── */

export class ChatStore {
  constructor(readonly db: Database) {
    migrateChatSchema(db);
  }

  getWorkNote(groupId: number): ChatWorkNoteRecord {
    const row = this.db.query<{
      revision: number; content: string; source_message_ids: string; updated_at: string;
    }, [number]>('SELECT * FROM chat_work_notes WHERE group_id = ? ORDER BY revision DESC LIMIT 1').get(groupId);
    return { groupId, revision: row?.revision ?? 0, content: row?.content ?? '',
      sourceMessageIds: row?.source_message_ids ?? '', updatedAt: row?.updated_at ?? null };
  }

  workNoteSources(note: ChatWorkNoteRecord): ChatMessageRecord[] {
    return note.sourceMessageIds.split(',').filter(Boolean).slice(0, 4)
      .map((id) => this.findMessage(note.groupId, id)).filter((m): m is ChatMessageRecord => m !== null);
  }

  /** 完整替换当前便笺，保留历史版本；旧修订号不覆盖较新的进展。 */
  replaceWorkNote(groupId: number, expectedRevision: number, content: string, sourceIds: string[]): ChatWorkNoteRecord | null {
    return this.db.transaction(() => {
      const current = this.getWorkNote(groupId);
      if (current.revision !== expectedRevision) return null;
      this.db.run('INSERT INTO chat_work_notes (group_id, revision, content, source_message_ids, updated_at) VALUES (?, ?, ?, ?, ?)',
        [groupId, current.revision + 1, content, sourceIds.join(','), now()]);
      return this.getWorkNote(groupId);
    })();
  }

  /* ── groups ── */

  sessionPromptBinding(groupId: number): { sessionId: string; contract: string; rulesSha256: string } | null {
    return this.db.query<{ sessionId: string; contract: string; rulesSha256: string }, [number]>(
      'SELECT session_id AS sessionId, contract, rules_sha256 AS rulesSha256 FROM chat_session_prompts WHERE group_id=?',
    ).get(groupId);
  }

  bindSessionPrompt(groupId: number, sessionId: string, contract: string, rulesSha256: string): void {
    this.db.run('INSERT OR REPLACE INTO chat_session_prompts(group_id,session_id,contract,rules_sha256) VALUES(?,?,?,?)',
      [groupId, sessionId, contract, rulesSha256]);
  }

  clearSessionPromptBinding(groupId: number): void { this.db.run('DELETE FROM chat_session_prompts WHERE group_id=?', [groupId]); }

  getGroup(groupId: number): ChatGroupState {
    const row = this.db.query<GroupRow, [number]>('SELECT * FROM chat_groups WHERE group_id = ?').get(groupId);
    if (row) return toGroup(row);
    this.db.run('INSERT OR IGNORE INTO chat_groups (group_id, updated_at) VALUES (?, ?)', [groupId, now()]);
    return toGroup(this.db.query<GroupRow, [number]>('SELECT * FROM chat_groups WHERE group_id = ?').get(groupId)!);
  }

  listEnabledGroups(): ChatGroupState[] {
    return this.db.query<GroupRow, []>('SELECT * FROM chat_groups WHERE enabled = 1').all().map(toGroup);
  }

  updateGroup(groupId: number, patch: Partial<Omit<ChatGroupState, 'groupId' | 'updatedAt'>>): ChatGroupState {
    this.getGroup(groupId);
    const columns: Record<string, unknown> = {};
    if (patch.enabled !== undefined) columns.enabled = patch.enabled ? 1 : 0;
    if (patch.groupName !== undefined) columns.group_name = patch.groupName;
    if (patch.sessionId !== undefined) columns.session_id = patch.sessionId;
    if (patch.sessionStartedAt !== undefined) columns.session_started_at = patch.sessionStartedAt;
    if (patch.sessionTurns !== undefined) columns.session_turns = patch.sessionTurns;
    if (patch.mood !== undefined) columns.mood_json = JSON.stringify(patch.mood);
    if (patch.nextThinkingLevel !== undefined) columns.next_thinking_level = patch.nextThinkingLevel;
    if (patch.lastSeenMessageRowId !== undefined) columns.last_seen_row_id = patch.lastSeenMessageRowId;
    if (patch.lastTurnAt !== undefined) columns.last_turn_at = patch.lastTurnAt;
    if (patch.lastSpokeAt !== undefined) columns.last_spoke_at = patch.lastSpokeAt;
    if (patch.lastSleepAt !== undefined) columns.last_sleep_at = patch.lastSleepAt;
    const keys = Object.keys(columns);
    if (keys.length > 0) {
      const assignments = keys.map((k) => `${k} = ?`).join(', ');
      this.db.run(
        `UPDATE chat_groups SET ${assignments}, updated_at = ? WHERE group_id = ?`,
        [...keys.map((k) => columns[k] as string | number | null), now(), groupId],
      );
    }
    return this.getGroup(groupId);
  }

  /* ── messages ── */

  insertMessage(input: {
    groupId: number;
    messageId: string | null;
    userId: number;
    senderName: string;
    content: string;
    segments: unknown[];
    isSelf: boolean;
    createdAt?: string;
  }): ChatMessageRecord {
    if (input.messageId) {
      const existing = this.findMessage(input.groupId, input.messageId);
      if (existing) return existing;
    }
    const result = this.db.run(
      `INSERT INTO chat_messages (group_id, message_id, user_id, sender_name, content, segments_json, is_self, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.groupId, input.messageId, input.userId, input.senderName, input.content,
        JSON.stringify(input.segments), input.isSelf ? 1 : 0, input.createdAt ?? now(),
      ],
    );
    const rowId = Number(result.lastInsertRowid);
    this.db.run('INSERT INTO chat_messages_fts(rowid, tok) VALUES (?, ?)', [rowId, ftsDocument(`${input.senderName} ${input.content}`)]);
    return this.getMessageByRowId(rowId)!;
  }

  getMessageByRowId(id: number): ChatMessageRecord | null {
    const row = this.db.query<MessageRow, [number]>('SELECT * FROM chat_messages WHERE id = ?').get(id);
    return row ? toMessage(row) : null;
  }

  findMessage(groupId: number, messageId: string): ChatMessageRecord | null {
    const row = this.db.query<MessageRow, [number, string]>(
      'SELECT * FROM chat_messages WHERE group_id = ? AND message_id = ? ORDER BY id DESC LIMIT 1',
    ).get(groupId, messageId);
    return row ? toMessage(row) : null;
  }

  getSegments(rowId: number): unknown[] {
    const row = this.db.query<{ segments_json: string }, [number]>('SELECT segments_json FROM chat_messages WHERE id = ?').get(rowId);
    try { return row ? JSON.parse(row.segments_json) : []; } catch { return []; }
  }

  markRecalled(groupId: number, messageId: string): void {
    this.db.run('UPDATE chat_messages SET recalled = 1 WHERE group_id = ? AND message_id = ?', [groupId, messageId]);
  }

  /** 游标之后最新的 limit 条，仅作为近期窗口，不代表中间记录均已展示。 */
  getLatestAfter(groupId: number, afterRowId: number, limit: number): ChatMessageRecord[] {
    return this.db.query<MessageRow, [number, number, number]>(
      'SELECT * FROM chat_messages WHERE group_id = ? AND id > ? ORDER BY id DESC LIMIT ?',
    ).all(groupId, afterRowId, limit).map(toMessage).reverse();
  }

  /** 按未读顺序分批，不能因上下文窗口有限而跳过尚未展示的请求。 */
  getNextAfter(groupId: number, afterRowId: number, limit: number): ChatMessageRecord[] {
    return this.db.query<MessageRow, [number, number, number]>(
      'SELECT * FROM chat_messages WHERE group_id = ? AND id > ? ORDER BY id LIMIT ?',
    ).all(groupId, afterRowId, limit).map(toMessage);
  }

  latestDirectMentionAfter(groupId: number, afterRowId: number, selfId: number): ChatMessageRecord | null {
    const row = this.db.query<MessageRow, [number, number, string]>(`
      SELECT * FROM chat_messages
      WHERE group_id = ? AND id > ? AND is_self = 0 AND recalled = 0
        AND EXISTS (
          SELECT 1 FROM json_each(CASE WHEN json_valid(segments_json) THEN segments_json ELSE '[]' END) AS segment
          WHERE CASE WHEN segment.type = 'object' THEN
            json_extract(segment.value, '$.type') = 'at' AND CAST(json_extract(segment.value, '$.data.qq') AS TEXT) = ?
          END
        )
      ORDER BY id DESC LIMIT 1
    `).get(groupId, afterRowId, String(selfId));
    return row ? toMessage(row) : null;
  }

  hasOthersBetween(groupId: number, afterRowId: number, beforeRowId: number): boolean {
    return this.db.query<{ id: number }, [number, number, number]>(
      'SELECT id FROM chat_messages WHERE group_id = ? AND id > ? AND id < ? AND is_self = 0 LIMIT 1',
    ).get(groupId, afterRowId, beforeRowId) !== null;
  }

  countAfter(groupId: number, afterRowId: number, excludeSelf: boolean): number {
    return this.db.query<{ c: number }, [number, number]>(
      `SELECT COUNT(*) AS c FROM chat_messages WHERE group_id = ? AND id > ?${excludeSelf ? ' AND is_self = 0' : ''}`,
    ).get(groupId, afterRowId)?.c ?? 0;
  }

  getRecentMessages(groupId: number, limit: number, beforeRowId?: number): ChatMessageRecord[] {
    const rows = beforeRowId
      ? this.db.query<MessageRow, [number, number, number]>(
        'SELECT * FROM chat_messages WHERE group_id = ? AND id < ? ORDER BY id DESC LIMIT ?',
      ).all(groupId, beforeRowId, limit)
      : this.db.query<MessageRow, [number, number]>(
        'SELECT * FROM chat_messages WHERE group_id = ? ORDER BY id DESC LIMIT ?',
      ).all(groupId, limit);
    return rows.map(toMessage).reverse();
  }

  latestMessageRowId(groupId: number): number {
    const row = this.db.query<{ id: number | null }, [number]>('SELECT MAX(id) AS id FROM chat_messages WHERE group_id = ?').get(groupId);
    return row?.id ?? 0;
  }

  /** 原话及前后邻接消息，不用关键词匹配来猜来源。 */
  messageContext(groupId: number, messageId: string, radius = 5): ChatMessageRecord[] {
    const anchor = this.findMessage(groupId, messageId);
    if (!anchor) return [];
    const after = this.db.query<MessageRow, [number, number, number]>(
      'SELECT * FROM chat_messages WHERE group_id = ? AND id > ? ORDER BY id LIMIT ?',
    ).all(groupId, anchor.id, radius).map(toMessage);
    return [...this.getRecentMessages(groupId, radius, anchor.id), anchor, ...after];
  }

  /** 全文检索聊天记录（可按人、时间过滤），结果按时间正序 */
  searchMessages(groupId: number, opts: {
    query?: string;
    userId?: number;
    sinceIso?: string;
    untilIso?: string;
    beforeRowId?: number;
    limit?: number;
  }): ChatMessageRecord[] {
    const limit = Math.min(Math.max(opts.limit ?? 20, 1), 100);
    const where: string[] = ['m.group_id = ?'];
    const params: Array<string | number> = [groupId];
    if (opts.userId) { where.push('m.user_id = ?'); params.push(opts.userId); }
    if (opts.sinceIso) { where.push('m.created_at >= ?'); params.push(opts.sinceIso); }
    if (opts.untilIso) { where.push('m.created_at <= ?'); params.push(opts.untilIso); }
    if (opts.beforeRowId !== undefined) { where.push('m.id < ?'); params.push(opts.beforeRowId); }

    const query = opts.query?.trim();
    if (!query) {
      const rows = this.db.query<MessageRow, Array<string | number>>(
        `SELECT m.* FROM chat_messages m WHERE ${where.join(' AND ')} ORDER BY m.id DESC LIMIT ?`,
      ).all(...params, limit);
      return rows.map(toMessage).reverse();
    }

    const match = ftsQuery(query);
    const shortTerms = likeFallbackTerms(query);
    const results = new Map<number, ChatMessageRecord>();
    if (match) {
      const rows = this.db.query<MessageRow, Array<string | number>>(
        `SELECT m.* FROM chat_messages_fts f JOIN chat_messages m ON m.id = f.rowid
         WHERE chat_messages_fts MATCH ? AND ${where.join(' AND ')}
         ORDER BY bm25(chat_messages_fts) LIMIT ?`,
      ).all(match, ...params, limit);
      for (const row of rows) results.set(row.id, toMessage(row));
    }
    if (results.size < limit && shortTerms.length > 0) {
      const likeClause = shortTerms.map(() => 'm.content LIKE ?').join(' OR ');
      const rows = this.db.query<MessageRow, Array<string | number>>(
        `SELECT m.* FROM chat_messages m WHERE ${where.join(' AND ')} AND (${likeClause}) ORDER BY m.id DESC LIMIT ?`,
      ).all(...params, ...shortTerms.map((t) => `%${t}%`), limit - results.size);
      for (const row of rows) results.set(row.id, toMessage(row));
    }
    return [...results.values()].sort((a, b) => a.id - b.id);
  }

  countMessagesSince(groupId: number, sinceIso: string): Array<{ userId: number; senderName: string; count: number; isSelf: boolean }> {
    return this.db.query<{ user_id: number; sender_name: string; c: number; is_self: number }, [number, string]>(
      `SELECT user_id, MAX(sender_name) AS sender_name, COUNT(*) AS c, MAX(is_self) AS is_self
       FROM chat_messages WHERE group_id = ? AND created_at >= ? GROUP BY user_id ORDER BY c DESC`,
    ).all(groupId, sinceIso).map((r) => ({ userId: r.user_id, senderName: r.sender_name, count: r.c, isSelf: r.is_self === 1 }));
  }

  countSelfMessagesSince(groupId: number, sinceIso: string): number {
    const row = this.db.query<{ c: number }, [number, string]>(
      'SELECT COUNT(*) AS c FROM chat_messages WHERE group_id = ? AND is_self = 1 AND created_at >= ?',
    ).get(groupId, sinceIso);
    return row?.c ?? 0;
  }

  /* ── members ── */

  touchMember(groupId: number, userId: number, info: { nickname?: string; card?: string; role?: string }, countMessage: boolean): void {
    const ts = now();
    this.db.run(
      `INSERT INTO chat_members (group_id, user_id, nickname, card, role, msg_count, first_seen_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(group_id, user_id) DO UPDATE SET
         nickname = CASE WHEN excluded.nickname != '' THEN excluded.nickname ELSE chat_members.nickname END,
         card = CASE WHEN excluded.card != '' THEN excluded.card ELSE chat_members.card END,
         role = CASE WHEN excluded.role != '' THEN excluded.role ELSE chat_members.role END,
         msg_count = chat_members.msg_count + excluded.msg_count,
         last_seen_at = excluded.last_seen_at`,
      [groupId, userId, info.nickname ?? '', info.card ?? '', info.role ?? '', countMessage ? 1 : 0, ts, ts],
    );
  }

  getMember(groupId: number, userId: number): ChatMemberRecord | null {
    const row = this.db.query<MemberRow, [number, number]>(
      'SELECT * FROM chat_members WHERE group_id = ? AND user_id = ?',
    ).get(groupId, userId);
    return row ? toMember(row) : null;
  }

  listMembers(groupId: number, opts: { query?: string; limit?: number } = {}): ChatMemberRecord[] {
    const limit = Math.min(Math.max(opts.limit ?? 30, 1), 200);
    if (opts.query?.trim()) {
      const q = `%${opts.query.trim()}%`;
      return this.db.query<MemberRow, [number, string, string, string, string, number]>(
        `SELECT * FROM chat_members WHERE group_id = ? AND (nickname LIKE ? OR card LIKE ? OR profile LIKE ? OR CAST(user_id AS TEXT) LIKE ?)
         ORDER BY last_seen_at DESC LIMIT ?`,
      ).all(groupId, q, q, q, q, limit).map(toMember);
    }
    return this.db.query<MemberRow, [number, number]>(
      'SELECT * FROM chat_members WHERE group_id = ? ORDER BY last_seen_at DESC LIMIT ?',
    ).all(groupId, limit).map(toMember);
  }

  updateMember(groupId: number, userId: number, patch: { profile?: string; affinity?: number; isBot?: boolean }): ChatMemberRecord | null {
    this.touchMember(groupId, userId, {}, false);
    if (patch.profile !== undefined) {
      this.db.run(
        'UPDATE chat_members SET profile = ?, profile_updated_at = ? WHERE group_id = ? AND user_id = ?',
        [patch.profile, now(), groupId, userId],
      );
    }
    if (patch.affinity !== undefined) {
      const clamped = Math.max(-100, Math.min(100, Math.round(patch.affinity)));
      this.db.run('UPDATE chat_members SET affinity = ? WHERE group_id = ? AND user_id = ?', [clamped, groupId, userId]);
    }
    if (patch.isBot !== undefined) {
      this.db.run('UPDATE chat_members SET is_bot = ? WHERE group_id = ? AND user_id = ?', [patch.isBot ? 1 : 0, groupId, userId]);
    }
    return this.getMember(groupId, userId);
  }

  /** 群里被标记为 bot 的成员 */
  listBotMemberIds(groupId: number): Set<number> {
    return new Set(this.db.query<{ user_id: number }, [number]>(
      'SELECT user_id FROM chat_members WHERE group_id = ? AND is_bot = 1',
    ).all(groupId).map((r) => r.user_id));
  }

  /* ── memories ── */

  addMemory(input: {
    groupId: number;
    kind: MemoryKind;
    subjectUserId?: number | null;
    content: string;
    importance?: number;
    tags?: string;
    sourceMessageIds?: string;
  }): ChatMemoryRecord {
    const ts = now();
    const importance = Math.max(1, Math.min(10, Math.round(input.importance ?? 5)));
    const result = this.db.run(
      `INSERT INTO chat_memories (group_id, kind, subject_user_id, content, importance, tags, source_message_ids, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.groupId, input.kind, input.subjectUserId ?? null, input.content, importance,
        input.tags ?? '', input.sourceMessageIds ?? '', ts, ts,
      ],
    );
    const id = Number(result.lastInsertRowid);
    this.indexMemory(id, input.content, input.tags ?? '');
    return this.getMemory(id)!;
  }

  private indexMemory(id: number, content: string, tags: string): void {
    this.db.run('DELETE FROM chat_memories_fts WHERE rowid = ?', [id]);
    this.db.run('INSERT INTO chat_memories_fts(rowid, tok) VALUES (?, ?)', [id, ftsDocument(`${content} ${tags}`)]);
  }

  getMemory(id: number): ChatMemoryRecord | null {
    const row = this.db.query<MemoryRow, [number]>(
      'SELECT id, group_id, kind, subject_user_id, content, importance, tags, source_message_ids, created_at, updated_at, last_accessed_at, access_count, superseded_by, invalid_at FROM chat_memories WHERE id = ?',
    ).get(id);
    return row ? toMemory(row) : null;
  }

  updateMemory(id: number, patch: { content?: string; importance?: number; tags?: string }): ChatMemoryRecord | null {
    const current = this.getMemory(id);
    if (!current) return null;
    this.db.run(
      'UPDATE chat_memories SET content = ?, importance = ?, tags = ?, updated_at = ?, embedding = CASE WHEN ? THEN NULL ELSE embedding END WHERE id = ?',
      [
        patch.content ?? current.content,
        Math.max(1, Math.min(10, Math.round(patch.importance ?? current.importance))),
        patch.tags ?? current.tags,
        now(),
        (patch.content !== undefined && patch.content !== current.content) ||
          (patch.tags !== undefined && patch.tags !== current.tags) ? 1 : 0,
        id,
      ],
    );
    this.indexMemory(id, patch.content ?? current.content, patch.tags ?? current.tags);
    return this.getMemory(id);
  }

  /** 作废记忆（不物理删除，保留可追溯性） */
  invalidateMemory(id: number, supersededBy: number | null): void {
    this.db.run('UPDATE chat_memories SET invalid_at = ?, superseded_by = ? WHERE id = ?', [now(), supersededBy, id]);
  }

  /** 物理删除某人的全部记忆（隐私请求） */
  deleteMemoriesAbout(groupId: number, userId: number): number {
    this.db.run(
      'DELETE FROM chat_memories_fts WHERE rowid IN (SELECT id FROM chat_memories WHERE group_id = ? AND subject_user_id = ?)',
      [groupId, userId],
    );
    const res = this.db.run('DELETE FROM chat_memories WHERE group_id = ? AND subject_user_id = ?', [groupId, userId]);
    this.db.run(
      "UPDATE chat_members SET profile = '', profile_updated_at = NULL, affinity = 0 WHERE group_id = ? AND user_id = ?",
      [groupId, userId],
    );
    return res.changes;
  }

  touchMemories(ids: number[]): void {
    if (ids.length === 0) return;
    const ts = now();
    const stmt = this.db.prepare('UPDATE chat_memories SET last_accessed_at = ?, access_count = access_count + 1 WHERE id = ?');
    for (const id of ids) stmt.run(ts, id);
  }

  setMemoryEmbedding(record: ChatMemoryRecord, vector: Float32Array, key: string): boolean {
    // 异步计算期间若记忆已被改写、作废或删除，不让旧结果覆盖新内容。
    return this.db.run(
      'UPDATE chat_memories SET embedding = ?, embedding_key = ? WHERE id = ? AND content = ? AND tags = ? AND invalid_at IS NULL',
      [new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength), key, record.id, record.content, record.tags],
    ).changes > 0;
  }

  /** 仅加载当前群、当前模型、仍然有效的向量；不依赖 id 游标缓存。 */
  loadEmbeddings(groupId: number, key: string): Array<{ id: number; vector: Float32Array }> {
    const rows = this.db.query<{ id: number; embedding: Uint8Array }, [number, string]>(
      'SELECT id, embedding FROM chat_memories WHERE group_id = ? AND embedding_key = ? AND embedding IS NOT NULL AND invalid_at IS NULL',
    ).all(groupId, key);
    return rows.map((r) => {
      const bytes = new Uint8Array(r.embedding);
      return { id: r.id, vector: new Float32Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 4)) };
    });
  }

  memoriesMissingEmbedding(groupId: number, key: string, limit: number): ChatMemoryRecord[] {
    return this.db.query<MemoryRow, [number, string, number]>(
      `SELECT id, group_id, kind, subject_user_id, content, importance, tags, source_message_ids, created_at, updated_at,
              last_accessed_at, access_count, superseded_by, invalid_at
       FROM chat_memories WHERE group_id = ? AND (embedding IS NULL OR embedding_key IS NULL OR embedding_key != ?) AND invalid_at IS NULL ORDER BY id DESC LIMIT ?`,
    ).all(groupId, key, limit).map(toMemory);
  }

  /** 关键词召回候选（CJK 二元组 FTS5 + LIKE），返回 id → 名次 */
  lexicalMemoryCandidates(groupId: number, query: string, limit: number): Map<number, number> {
    const ranks = new Map<number, number>();
    const match = ftsQuery(query);
    const shortTerms = likeFallbackTerms(query);
    if (match) {
      const rows = this.db.query<{ id: number }, [string, number, number]>(
        `SELECT m.id FROM chat_memories_fts f JOIN chat_memories m ON m.id = f.rowid
         WHERE chat_memories_fts MATCH ? AND m.group_id = ? AND m.invalid_at IS NULL
         ORDER BY bm25(chat_memories_fts) LIMIT ?`,
      ).all(match, groupId, limit);
      rows.forEach((r, i) => ranks.set(r.id, i));
    }
    if (shortTerms.length > 0 && ranks.size < limit) {
      const likeClause = shortTerms.map(() => '(content LIKE ? OR tags LIKE ?)').join(' OR ');
      const rows = this.db.query<{ id: number }, Array<string | number>>(
        `SELECT id FROM chat_memories WHERE group_id = ? AND invalid_at IS NULL AND (${likeClause}) ORDER BY importance DESC, id DESC LIMIT ?`,
      ).all(groupId, ...shortTerms.flatMap((t) => [`%${t}%`, `%${t}%`]), limit);
      for (const r of rows) if (!ranks.has(r.id)) ranks.set(r.id, ranks.size);
    }
    return ranks;
  }

  getMemoriesByIds(ids: number[]): ChatMemoryRecord[] {
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => '?').join(',');
    return this.db.query<MemoryRow, number[]>(
      `SELECT id, group_id, kind, subject_user_id, content, importance, tags, source_message_ids, created_at, updated_at,
              last_accessed_at, access_count, superseded_by, invalid_at
       FROM chat_memories WHERE id IN (${placeholders})`,
    ).all(...ids).map(toMemory);
  }

  listMemories(groupId: number, opts: { subjectUserId?: number; kind?: MemoryKind; limit?: number; includeInvalid?: boolean } = {}): ChatMemoryRecord[] {
    const where = ['group_id = ?'];
    const params: Array<string | number> = [groupId];
    if (opts.subjectUserId !== undefined) { where.push('subject_user_id = ?'); params.push(opts.subjectUserId); }
    if (opts.kind) { where.push('kind = ?'); params.push(opts.kind); }
    if (!opts.includeInvalid) where.push('invalid_at IS NULL');
    return this.db.query<MemoryRow, Array<string | number>>(
      `SELECT id, group_id, kind, subject_user_id, content, importance, tags, source_message_ids, created_at, updated_at,
              last_accessed_at, access_count, superseded_by, invalid_at
       FROM chat_memories WHERE ${where.join(' AND ')} ORDER BY importance DESC, id DESC LIMIT ?`,
    ).all(...params, Math.min(Math.max(opts.limit ?? 20, 1), 200)).map(toMemory);
  }

  countMemories(groupId: number): number {
    return this.db.query<{ c: number }, [number]>(
      'SELECT COUNT(*) AS c FROM chat_memories WHERE group_id = ? AND invalid_at IS NULL',
    ).get(groupId)?.c ?? 0;
  }

  /* ── persona ── */

  getPersona(scope: string): PersonaVersion | null {
    const row = this.db.query<{ id: number; scope: string; content: string; author: string; reason: string; created_at: string }, [string]>(
      'SELECT * FROM chat_persona_versions WHERE scope = ? ORDER BY id DESC LIMIT 1',
    ).get(scope);
    return row ? { id: row.id, scope: row.scope, content: row.content, author: row.author as PersonaVersion['author'], reason: row.reason, createdAt: row.created_at } : null;
  }

  addPersonaVersion(scope: string, content: string, author: PersonaVersion['author'], reason: string): PersonaVersion {
    this.db.run(
      'INSERT INTO chat_persona_versions (scope, content, author, reason, created_at) VALUES (?, ?, ?, ?, ?)',
      [scope, content, author, reason, now()],
    );
    return this.getPersona(scope)!;
  }

  listPersonaVersions(scope: string, limit = 10): PersonaVersion[] {
    return this.db.query<{ id: number; scope: string; content: string; author: string; reason: string; created_at: string }, [string, number]>(
      'SELECT * FROM chat_persona_versions WHERE scope = ? ORDER BY id DESC LIMIT ?',
    ).all(scope, limit).map((row) => ({ id: row.id, scope: row.scope, content: row.content, author: row.author as PersonaVersion['author'], reason: row.reason, createdAt: row.created_at }));
  }

  getPersonaVersion(id: number): PersonaVersion | null {
    const row = this.db.query<{ id: number; scope: string; content: string; author: string; reason: string; created_at: string }, [number]>(
      'SELECT * FROM chat_persona_versions WHERE id = ?',
    ).get(id);
    return row ? { id: row.id, scope: row.scope, content: row.content, author: row.author as PersonaVersion['author'], reason: row.reason, createdAt: row.created_at } : null;
  }

  /* ── stickers ── */

  addSticker(input: Omit<ChatStickerRecord, 'useCount' | 'createdAt'>): ChatStickerRecord {
    this.db.run(
      `INSERT INTO chat_stickers (id, file_path, description, tags, source_group_id, source_user_id, use_count, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
      [input.id, input.filePath, input.description, input.tags, input.sourceGroupId, input.sourceUserId, now()],
    );
    const rowId = this.db.query<{ rowid: number }, [string]>('SELECT rowid FROM chat_stickers WHERE id = ?').get(input.id)!.rowid;
    this.db.run('INSERT INTO chat_stickers_fts(rowid, tok) VALUES (?, ?)', [rowId, ftsDocument(`${input.description} ${input.tags}`)]);
    return this.getSticker(input.id)!;
  }

  getSticker(id: string): ChatStickerRecord | null {
    const row = this.db.query<{ id: string; file_path: string; description: string; tags: string; source_group_id: number | null; source_user_id: number | null; use_count: number; created_at: string }, [string]>(
      'SELECT * FROM chat_stickers WHERE id = ?',
    ).get(id);
    return row ? {
      id: row.id, filePath: row.file_path, description: row.description, tags: row.tags,
      sourceGroupId: row.source_group_id, sourceUserId: row.source_user_id, useCount: row.use_count, createdAt: row.created_at,
    } : null;
  }

  searchStickers(query: string, limit = 8): ChatStickerRecord[] {
    const ids = new Set<string>();
    const match = ftsQuery(query);
    const shortTerms = likeFallbackTerms(query);
    if (match) {
      const rows = this.db.query<{ id: string }, [string, number]>(
        `SELECT s.id FROM chat_stickers_fts f JOIN chat_stickers s ON s.rowid = f.rowid
         WHERE chat_stickers_fts MATCH ? ORDER BY bm25(chat_stickers_fts) LIMIT ?`,
      ).all(match, limit);
      rows.forEach((r) => ids.add(r.id));
    }
    if (ids.size < limit && shortTerms.length > 0) {
      const likeClause = shortTerms.map(() => '(description LIKE ? OR tags LIKE ?)').join(' OR ');
      const rows = this.db.query<{ id: string }, Array<string | number>>(
        `SELECT id FROM chat_stickers WHERE ${likeClause} ORDER BY use_count DESC LIMIT ?`,
      ).all(...shortTerms.flatMap((t) => [`%${t}%`, `%${t}%`]), limit);
      rows.forEach((r) => ids.add(r.id));
    }
    if (!query.trim()) {
      const rows = this.db.query<{ id: string }, [number]>('SELECT id FROM chat_stickers ORDER BY use_count DESC, created_at DESC LIMIT ?').all(limit);
      rows.forEach((r) => ids.add(r.id));
    }
    return [...ids].slice(0, limit).map((id) => this.getSticker(id)).filter((s): s is ChatStickerRecord => s !== null);
  }

  countStickers(): number {
    return this.db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM chat_stickers').get()?.c ?? 0;
  }

  incStickerUse(id: string): void {
    this.db.run('UPDATE chat_stickers SET use_count = use_count + 1 WHERE id = ?', [id]);
  }

  deleteSticker(id: string): boolean {
    this.db.run('DELETE FROM chat_stickers_fts WHERE rowid IN (SELECT rowid FROM chat_stickers WHERE id = ?)', [id]);
    return this.db.run('DELETE FROM chat_stickers WHERE id = ?', [id]).changes > 0;
  }

  /* ── media ── */

  addMedia(input: Omit<ChatMediaRecord, 'createdAt'>): void {
    this.db.run(
      `INSERT INTO chat_media (ref, group_id, message_id, url, file, is_sticker, summary, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(ref) DO UPDATE SET url = excluded.url
       WHERE chat_media.group_id = excluded.group_id AND chat_media.file = excluded.file AND excluded.url != ''`,
      [input.ref, input.groupId, input.messageId, input.url, input.file, input.isSticker ? 1 : 0, input.summary, now()],
    );
  }

  getMedia(ref: string): ChatMediaRecord | null {
    const row = this.db.query<{ ref: string; group_id: number; message_id: string | null; url: string; file: string; is_sticker: number; summary: string; created_at: string }, [string]>(
      'SELECT * FROM chat_media WHERE ref = ?',
    ).get(ref);
    return row ? {
      ref: row.ref, groupId: row.group_id, messageId: row.message_id, url: row.url, file: row.file,
      isSticker: row.is_sticker === 1, summary: row.summary, createdAt: row.created_at,
    } : null;
  }

  /* ── schedules ── */

  addSchedule(groupId: number, dueAt: string, note: string): ChatScheduleRecord {
    const res = this.db.run(
      'INSERT INTO chat_schedules (group_id, due_at, note, created_at) VALUES (?, ?, ?, ?)',
      [groupId, dueAt, note, now()],
    );
    return { id: Number(res.lastInsertRowid), groupId, dueAt, note, createdAt: now(), doneAt: null };
  }

  dueSchedules(groupId: number, nowIso: string): ChatScheduleRecord[] {
    return this.db.query<{ id: number; group_id: number; due_at: string; note: string; created_at: string; done_at: string | null }, [number, string]>(
      'SELECT * FROM chat_schedules WHERE group_id = ? AND done_at IS NULL AND due_at <= ? ORDER BY due_at ASC LIMIT 5',
    ).all(groupId, nowIso).map((r) => ({ id: r.id, groupId: r.group_id, dueAt: r.due_at, note: r.note, createdAt: r.created_at, doneAt: r.done_at }));
  }

  pendingSchedules(groupId: number): ChatScheduleRecord[] {
    return this.db.query<{ id: number; group_id: number; due_at: string; note: string; created_at: string; done_at: string | null }, [number]>(
      'SELECT * FROM chat_schedules WHERE group_id = ? AND done_at IS NULL ORDER BY due_at ASC LIMIT 20',
    ).all(groupId).map((r) => ({ id: r.id, groupId: r.group_id, dueAt: r.due_at, note: r.note, createdAt: r.created_at, doneAt: r.done_at }));
  }

  completeSchedule(id: number): void {
    this.db.run('UPDATE chat_schedules SET done_at = ? WHERE id = ?', [now(), id]);
  }

  cancelSchedule(groupId: number, id: number): boolean {
    return this.db.run('UPDATE chat_schedules SET done_at = ? WHERE id = ? AND group_id = ? AND done_at IS NULL', [now(), id, groupId]).changes > 0;
  }

  /* ── turns (trace) ── */

  pendingReplyRecoveries(groupId: number, limit = 6): ChatReplyRecovery[] {
    return this.db.query<{ id: number; turn_id: number; payload_json: string; updated_at: string }, [number, number]>(
      'SELECT id,turn_id,payload_json,updated_at FROM chat_reply_recoveries WHERE group_id=? AND resolved_at IS NULL ORDER BY id LIMIT ?',
    ).all(groupId, limit).map((row) => ({ ...JSON.parse(row.payload_json), id: row.id, groupId, turnId: row.turn_id, updatedAt: row.updated_at }));
  }

  hasPendingReplyRecovery(groupId: number, id?: number): boolean {
    return !!this.db.query<{ id: number }, [number, number | null, number | null]>(
      'SELECT id FROM chat_reply_recoveries WHERE group_id=? AND resolved_at IS NULL AND (? IS NULL OR id=?) LIMIT 1',
    ).get(groupId, id ?? null, id ?? null);
  }

  saveReplyRecovery(input: Omit<ChatReplyRecovery, 'id' | 'updatedAt'>, id?: number): number {
    const { groupId, turnId, ...payload } = input;
    if (id !== undefined) {
      const updated = this.db.run('UPDATE chat_reply_recoveries SET turn_id=?,payload_json=?,updated_at=? WHERE group_id=? AND id=? AND resolved_at IS NULL',
        [turnId, JSON.stringify(payload), now(), groupId, id]);
      if (!updated.changes) throw new Error('待恢复的回复不存在或已处理');
      return id;
    }
    const result = this.db.run('INSERT INTO chat_reply_recoveries(group_id,turn_id,payload_json,updated_at) VALUES(?,?,?,?)',
      [groupId, turnId, JSON.stringify(payload), now()]);
    return Number(result.lastInsertRowid);
  }

  resolveReplyRecovery(groupId: number, id: number, resolution: string): boolean {
    return this.db.run('UPDATE chat_reply_recoveries SET resolved_at=?,resolution=? WHERE group_id=? AND id=? AND resolved_at IS NULL',
      [now(), resolution, groupId, id]).changes > 0;
  }

  recordDeliveryReceipt(groupId: number, turnId: number, message: SentChatMessage): void {
    if (!Number.isSafeInteger(message.messageId) || message.messageId === 0) throw new Error('成功交付回执需要有效的QQ消息号');
    this.db.run(
      `INSERT INTO chat_delivery_receipts (group_id, turn_id, message_id, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?) ON CONFLICT(group_id, message_id) DO NOTHING`,
      [groupId, turnId, message.messageId, JSON.stringify(message), now()],
    );
  }

  recentDeliveryReceipts(groupId: number, limit = 12): ChatDeliveryReceipt[] {
    return this.db.query<{ turn_id: number; payload_json: string; created_at: string }, [number, number]>(
      'SELECT turn_id, payload_json, created_at FROM chat_delivery_receipts WHERE group_id = ? ORDER BY id DESC LIMIT ?',
    ).all(groupId, limit).reverse().map((row) => ({ turnId: row.turn_id, sentAt: row.created_at, message: JSON.parse(row.payload_json) }));
  }

  recordInteractionReceipt(groupId: number, turnId: number, actorUserId: number | null, action: ChatInteraction): ChatInteractionReceipt {
    const performedAt = now();
    const result = this.db.run(
      `INSERT INTO chat_interaction_receipts
       (group_id, turn_id, actor_user_id, target_user_id, target_message_id, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [groupId, turnId, actorUserId, action.targetUserId, action.kind === 'react' ? action.messageId : null, JSON.stringify(action), performedAt],
    );
    return { id: Number(result.lastInsertRowid), groupId, turnId, actorUserId, action, performedAt };
  }

  recentInteractionReceipts(groupId: number, opts: { messageId?: string; userId?: number; beforeId?: number; limit?: number } = {}): ChatInteractionReceipt[] {
    const clauses = ['group_id = ?'];
    const params: Array<string | number> = [groupId];
    if (opts.messageId !== undefined) { clauses.push('target_message_id = ?'); params.push(opts.messageId); }
    if (opts.userId !== undefined) { clauses.push('target_user_id = ?'); params.push(opts.userId); }
    if (opts.beforeId !== undefined) { clauses.push('id < ?'); params.push(opts.beforeId); }
    params.push(Math.min(Math.max(Math.floor(opts.limit ?? 12), 1), 30));
    return this.db.query<{ id: number; group_id: number; turn_id: number; actor_user_id: number | null; payload_json: string; created_at: string }, Array<string | number>>(
      `SELECT id, group_id, turn_id, actor_user_id, payload_json, created_at FROM chat_interaction_receipts
       WHERE ${clauses.join(' AND ')} ORDER BY id DESC LIMIT ?`,
    ).all(...params).reverse().map((row) => ({ id: row.id, groupId: row.group_id, turnId: row.turn_id,
      actorUserId: row.actor_user_id, performedAt: row.created_at, action: JSON.parse(row.payload_json) }));
  }

  startTurn(groupId: number, trigger: string, thinkingLevel: string): number {
    const res = this.db.run(
      'INSERT INTO chat_turns (group_id, trigger, thinking_level, started_at) VALUES (?, ?, ?, ?)',
      [groupId, trigger, thinkingLevel, now()],
    );
    return Number(res.lastInsertRowid);
  }

  endTurn(id: number, result: { stopReason: string; sentCount: number; toolCalls: number; innerText: string; error?: string; thinkingLevel: string }): void {
    this.db.run(
      `UPDATE chat_turns SET ended_at = ?, stop_reason = ?, sent_count = ?, tool_calls = ?, inner_text = ?, error = ?, thinking_level = ?
       WHERE id = ?`,
      [now(), result.stopReason, result.sentCount, result.toolCalls, result.innerText.slice(0, 4000), result.error ?? null, result.thinkingLevel, id],
    );
  }

  recentTurns(groupId: number, limit = 5): Array<{ trigger: string; thinkingLevel: string; stopReason: string | null; sentCount: number; startedAt: string; error: string | null }> {
    return this.db.query<{ trigger: string; thinking_level: string; stop_reason: string | null; sent_count: number; started_at: string; error: string | null }, [number, number]>(
      'SELECT trigger, thinking_level, stop_reason, sent_count, started_at, error FROM chat_turns WHERE group_id = ? ORDER BY id DESC LIMIT ?',
    ).all(groupId, limit).map((r) => ({ trigger: r.trigger, thinkingLevel: r.thinking_level, stopReason: r.stop_reason, sentCount: r.sent_count, startedAt: r.started_at, error: r.error }));
  }
}
