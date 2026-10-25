/**
 * 长期记忆：写入 + 混合检索
 *
 * 写路径：由 AI 在对话中主动选择要记什么（memory_write），睡眠整理时再合并/作废。
 *         记忆从不物理删除（除非隐私请求），过时的只标记 invalid_at，保证"记忆上不封顶"且可追溯。
 * 读路径：关键词（CJK 二元组 FTS5 + LIKE）∪ 语义（可选 embedding）∪ 当事人关联，
 *         按 相关度 + 新近度 + 重要度 打分（Generative Agents 式检索公式）。
 */

import type { ChatStore } from './ChatStore';
import type { ChatMemoryRecord, MemoryKind, ScoredMemory } from './ChatTypes';

export interface Embedder {
  /** 模型/维度/查询指令的索引标识，不同标识的向量不能混用。 */
  key: string;
  embed(texts: string[], purpose: 'document' | 'query'): Promise<number[][]>;
}

const LEXICAL_CANDIDATES = 40;
const SEMANTIC_CANDIDATES = 40;
const RECENCY_HALF_LIFE_HOURS = 24 * 30;

function normalize(vec: number[] | Float32Array): Float32Array {
  const out = new Float32Array(vec.length);
  let norm = 0;
  for (let i = 0; i < vec.length; i++) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < vec.length; i++) out[i] = vec[i] / norm;
  return out;
}

function dot(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) return 0;
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

function hoursSince(iso: string | null): number {
  if (!iso) return 24 * 365;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? Math.max(0, (Date.now() - t) / 3_600_000) : 24 * 365;
}

export class ChatMemory {
  /** 只缓存查询向量；记忆向量从 SQLite 读取，编辑/作废/迟到的后台补齐立即可见。 */
  private readonly queryCache = new Map<string, { vector: Float32Array; expiresAt: number }>();
  private embedDisabledUntil = 0;

  constructor(
    private readonly store: ChatStore,
    private readonly embedder: Embedder | null,
  ) {}

  get semanticEnabled(): boolean {
    return this.embedder !== null && Date.now() >= this.embedDisabledUntil;
  }

  write(input: {
    groupId: number;
    kind: MemoryKind;
    subjectUserId?: number | null;
    content: string;
    importance?: number;
    tags?: string;
    sourceMessageIds?: string;
    supersedes?: number[];
  }): ChatMemoryRecord {
    // 校验、写新版本和取代旧版本必须一起成功，不能先写入再悄悄忽略错误 ID。
    const record = this.store.db.transaction(() => {
      const oldIds = [...new Set(input.supersedes ?? [])];
      for (const oldId of oldIds) {
        const old = this.store.getMemory(oldId);
        if (!old || old.groupId !== input.groupId || old.invalidAt !== null) {
          throw new Error(`本群没有可取代的有效记忆 #${oldId}，请先核对`);
        }
      }
      const next = this.store.addMemory(input);
      for (const oldId of oldIds) this.store.invalidateMemory(oldId, next.id);
      return next;
    })();
    void this.embedRecords([record]);
    return record;
  }

  update(groupId: number, id: number, patch: { content?: string; importance?: number; tags?: string; sourceMessageIds?: string }): ChatMemoryRecord | null {
    const current = this.store.getMemory(id);
    if (!current || current.groupId !== groupId || current.invalidAt !== null) return null;
    // 事实或证据变化保留旧版本；新结论不能自动沿用旧原话作为证据。
    if ((patch.content !== undefined && patch.content !== current.content)
      || (patch.sourceMessageIds !== undefined && patch.sourceMessageIds !== current.sourceMessageIds)) {
      return this.write({
        groupId, kind: current.kind, subjectUserId: current.subjectUserId,
        content: patch.content ?? current.content,
        importance: patch.importance ?? current.importance,
        tags: patch.tags ?? current.tags,
        sourceMessageIds: patch.sourceMessageIds ?? '',
        supersedes: [id],
      });
    }
    const updated = this.store.updateMemory(id, patch);
    if (updated && (updated.content !== current.content || updated.tags !== current.tags)) {
      void this.embedRecords([updated]);
    }
    return updated;
  }

  invalidate(groupId: number, id: number): boolean {
    const current = this.store.getMemory(id);
    if (!current || current.groupId !== groupId || current.invalidAt !== null) return false;
    this.store.invalidateMemory(id, null);
    return true;
  }

  /**
   * 混合检索。subjectUserIds 为当前在场/被提到的人，其相关记忆获得加分并保底召回。
   */
  async search(groupId: number, query: string, opts: {
    limit?: number;
    subjectUserIds?: number[];
    kinds?: MemoryKind[];
    touch?: boolean;
    /** 自动上下文使用 false；memory_search 工具按需启用语义检索。 */
    semantic?: boolean;
  } = {}): Promise<ScoredMemory[]> {
    const limit = Math.min(Math.max(opts.limit ?? 8, 1), 50);
    const subjects = new Set(opts.subjectUserIds ?? []);
    const lexical = query.trim() ? this.store.lexicalMemoryCandidates(groupId, query, LEXICAL_CANDIDATES) : new Map<number, number>();
    const semantic = query.trim() && opts.semantic !== false ? await this.semanticCandidates(groupId, query) : new Map<number, number>();

    const candidateIds = new Set<number>([...lexical.keys(), ...semantic.keys()]);
    for (const userId of subjects) {
      for (const m of this.store.listMemories(groupId, { subjectUserId: userId, limit: 6 })) candidateIds.add(m.id);
    }

    const records = this.store.getMemoriesByIds([...candidateIds])
      .filter((m) => m.groupId === groupId)
      .filter((m) => m.invalidAt === null)
      .filter((m) => !opts.kinds || opts.kinds.includes(m.kind));

    const lexCount = Math.max(lexical.size, 1);
    const scored: ScoredMemory[] = records.filter((m) => lexical.has(m.id)
      || (semantic.get(m.id) ?? -1) > 0.25
      || (m.subjectUserId !== null && subjects.has(m.subjectUserId))).map((m) => {
      const lexRank = lexical.get(m.id);
      const lex = lexRank === undefined ? 0 : 1 - lexRank / lexCount;
      const cos = semantic.get(m.id);
      const sem = cos === undefined ? 0 : Math.max(0, (cos - 0.25) / 0.75);
      const relevance = Math.max(lex, sem) + 0.25 * Math.min(lex, sem);
      const subjectBoost = m.subjectUserId !== null && subjects.has(m.subjectUserId) ? 0.35 : 0;
      // 被召回不代表事实重新发生；避免每轮自动召回把旧印象不断刷新。
      const recency = Math.pow(0.5, hoursSince(m.updatedAt) / RECENCY_HALF_LIFE_HOURS);
      const score = relevance + subjectBoost + 0.35 * recency + 0.5 * (m.importance / 10);
      return { ...m, score };
    }).filter((m) => m.score > 0.45);

    scored.sort((a, b) => b.score - a.score);
    const top = scored.slice(0, limit);
    if (opts.touch !== false) this.store.touchMemories(top.map((m) => m.id));
    return top;
  }

  /** 后台补齐缺失的向量（每次少量，避免阻塞） */
  async backfillEmbeddings(groupId: number, batch = 20): Promise<number> {
    if (!this.semanticEnabled) return 0;
    const missing = this.store.memoriesMissingEmbedding(groupId, this.embedder!.key, batch);
    if (missing.length === 0) return 0;
    return this.embedRecords(missing);
  }

  /* ── internal ── */

  private async embedRecords(records: ChatMemoryRecord[]): Promise<number> {
    if (!this.semanticEnabled || records.length === 0) return 0;
    try {
      const vectors = await this.embedder!.embed(records.map((r) => `${r.content}${r.tags ? ` [${r.tags}]` : ''}`), 'document');
      if (vectors.length !== records.length || vectors.some((v) => !v?.length || v.some((x) => !Number.isFinite(x)))) {
        throw new Error('记忆向量响应无效，未写入索引');
      }
      let stored = 0;
      records.forEach((record, i) => {
        if (this.store.setMemoryEmbedding(record, normalize(vectors[i]), this.embedder!.key)) stored++;
      });
      return stored;
    } catch (err) {
      // embedding 不可用时退化为纯关键词检索，10 分钟后再试
      this.embedDisabledUntil = Date.now() + 10 * 60_000;
      console.warn('[ChatMemory] embedding 失败，暂时退化为关键词检索:', err instanceof Error ? err.message : err);
      return 0;
    }
  }

  private async semanticCandidates(groupId: number, query: string): Promise<Map<number, number>> {
    const result = new Map<number, number>();
    if (!this.semanticEnabled) return result;
    const vectors = this.store.loadEmbeddings(groupId, this.embedder!.key);
    // 空库、没有当前模型的向量时不调用推理服务。
    if (vectors.length === 0) return result;
    const cacheKey = `${groupId}:${query.trim()}`;
    const cached = this.queryCache.get(cacheKey);
    let queryVec: Float32Array;
    try {
      if (cached && cached.expiresAt > Date.now()) {
        queryVec = cached.vector;
        this.queryCache.delete(cacheKey);
        this.queryCache.set(cacheKey, cached);
      } else {
        const [vec] = await this.embedder!.embed([query.slice(0, 1000)], 'query');
        if (!vec?.length || vec.some((x) => !Number.isFinite(x))) throw new Error('查询向量响应无效');
        queryVec = normalize(vec);
        this.queryCache.delete(cacheKey);
        this.queryCache.set(cacheKey, { vector: queryVec, expiresAt: Date.now() + 10 * 60_000 });
        if (this.queryCache.size > 128) this.queryCache.delete(this.queryCache.keys().next().value!);
      }
    } catch (err) {
      this.embedDisabledUntil = Date.now() + 10 * 60_000;
      console.warn('[ChatMemory] query embedding 失败:', err instanceof Error ? err.message : err);
      return result;
    }

    const sims: Array<[number, number]> = [];
    for (const { id, vector } of vectors) {
      if (vector.length === queryVec.length) sims.push([id, dot(queryVec, vector)]);
    }
    sims.sort((a, b) => b[1] - a[1]);
    for (const [id, sim] of sims.slice(0, SEMANTIC_CANDIDATES)) result.set(id, sim);
    return result;
  }
}
