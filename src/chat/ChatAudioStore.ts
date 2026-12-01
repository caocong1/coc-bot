import type { Database } from 'bun:sqlite';
import type { ChatAudioRecord } from './ChatAudioTypes';

/** 音频元数据独立于图片 chat_media；群归属和生成用量均持久化。 */
export class ChatAudioStore {
  constructor(private readonly db: Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS chat_audio (
        ref TEXT PRIMARY KEY, group_id INTEGER NOT NULL, cache_key TEXT NOT NULL,
        expires_at INTEGER NOT NULL, payload_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_chat_audio_cache ON chat_audio(group_id,cache_key,expires_at);
      CREATE INDEX IF NOT EXISTS idx_chat_audio_expiry ON chat_audio(expires_at);
      CREATE TABLE IF NOT EXISTS chat_audio_usage (
        group_id INTEGER NOT NULL, day TEXT NOT NULL, characters INTEGER NOT NULL,
        PRIMARY KEY(group_id,day)
      );
    `);
  }

  get(groupId: number, ref: string, includeExpired = false): ChatAudioRecord | null {
    const row = this.db.query<{ payload_json: string }, [number, string, number]>(
      'SELECT payload_json FROM chat_audio WHERE group_id=? AND ref=? AND expires_at>?',
    ).get(groupId, ref, includeExpired ? 0 : Date.now());
    return row ? JSON.parse(row.payload_json) : null;
  }

  cached(groupId: number, key: string): ChatAudioRecord | null {
    const row = this.db.query<{ payload_json: string }, [number, string, number]>(
      'SELECT payload_json FROM chat_audio WHERE group_id=? AND cache_key=? AND expires_at>? ORDER BY expires_at DESC LIMIT 1',
    ).get(groupId, key, Date.now());
    return row ? JSON.parse(row.payload_json) : null;
  }

  put(audio: ChatAudioRecord): void {
    this.db.run('INSERT INTO chat_audio(ref,group_id,cache_key,expires_at,payload_json) VALUES(?,?,?,?,?)',
      [audio.ref, audio.groupId, audio.cacheKey, audio.expiresAt, JSON.stringify(audio)]);
  }

  /** 在生成前原子预留；失败也已消耗本地计算或供应商资源，不自动退还预算。 */
  reserveCharacters(groupId: number, characters: number, limit: number): boolean {
    if (characters > limit) return false;
    const day = new Date().toISOString().slice(0, 10);
    return this.db.run(`INSERT INTO chat_audio_usage(group_id,day,characters) VALUES(?,?,?)
      ON CONFLICT(group_id,day) DO UPDATE SET characters=characters+excluded.characters
      WHERE characters+excluded.characters<=?`, [groupId, day, characters, limit]).changes > 0;
  }

  expired(): ChatAudioRecord[] {
    return this.db.query<{ payload_json: string }, [number]>(
      'SELECT payload_json FROM chat_audio WHERE expires_at<=? LIMIT 200',
    ).all(Date.now()).map((row) => JSON.parse(row.payload_json));
  }

  remove(ref: string): void { this.db.run('DELETE FROM chat_audio WHERE ref=?', [ref]); }
}
