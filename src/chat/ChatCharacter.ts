/** 运营者维护的账号角色；按实际 QQ 号隔离，不从昵称、群消息或记忆推断。 */
import { readFileSync } from 'fs';
import { join } from 'path';

export function readAccountCharacter(dataDir: string, accountId: number | undefined): string | null {
  if (!Number.isSafeInteger(accountId) || !accountId || accountId < 1) return null;
  const path = join(dataDir, 'characters.json');
  let raw: string;
  try { raw = readFileSync(path, 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  if (Buffer.byteLength(raw, 'utf8') > 65536) throw new Error('账号角色配置超过64KiB');
  const entries: unknown = JSON.parse(raw);
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) throw new Error('账号角色配置必须是QQ号到角色描述的对象');
  for (const [key, value] of Object.entries(entries)) {
    const id = Number(key);
    if (!Number.isSafeInteger(id) || id < 1 || String(id) !== key || typeof value !== 'string' || [...value].length > 1000) {
      throw new Error('账号角色配置的QQ号或角色描述无效（描述最多1000字）');
    }
  }
  const character = (entries as Record<string, string>)[String(accountId)];
  return character?.trim() || null;
}
