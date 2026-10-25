import { readFileSync, lstatSync, realpathSync } from 'fs';
import { resolve, join } from 'path';
import { createHash } from 'crypto';
export interface TaskSkill { id: string; version: string; description: string; sha256: string; text: string }
export function loadTaskSkills(root = resolve(import.meta.dir, '../task-skills')): TaskSkill[] {
  const manifest = JSON.parse(readFileSync(join(root, 'catalog.json'), 'utf8')) as { skills: Array<Omit<TaskSkill, 'text'>> };
  if (!Array.isArray(manifest.skills) || manifest.skills.length > 16) throw new Error('任务扩展目录无效');
  const seen = new Set<string>();
  return manifest.skills.map((row) => {
    if (!/^[a-z][a-z0-9-]{0,39}$/.test(row.id) || !/^\d+\.\d+\.\d+$/.test(row.version) || seen.has(row.id)
      || typeof row.description !== 'string' || row.description.length > 500 || !/^[0-9a-f]{64}$/.test(row.sha256)) throw new Error('任务扩展清单字段无效');
    seen.add(row.id);
    const file = join(root, row.id, row.version, 'SKILL.md');
    if (lstatSync(file).isSymbolicLink() || !realpathSync(file).startsWith(realpathSync(root) + (process.platform === 'win32' ? '\\' : '/'))) throw new Error('扩展文件越界');
    const bytes = readFileSync(file);
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).replaceAll('\r\n', '\n');
    if (bytes.length > 32_000 || createHash('sha256').update(text).digest('hex') !== row.sha256) throw new Error(`任务扩展 ${row.id} 的版本内容校验失败`);
    return { ...row, text };
  });
}
