import { afterEach, expect, test } from 'bun:test';
import { createHash } from 'crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { loadTaskSkills } from '../../src/chat/harness/TaskSkillCatalog';
const directories: string[] = [];
afterEach(() => { for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'coc-task-skills-')); directories.push(root);
  const file = join(root, 'fixture', '1.0.0', 'SKILL.md'); mkdirSync(join(root, 'fixture', '1.0.0'), { recursive: true });
  const text = 'approved\nmethod\n'; writeFileSync(file, text);
  const row = { id: 'fixture', version: '1.0.0', description: 'approved fixture', sha256: createHash('sha256').update(text).digest('hex') };
  const manifest = (skills = [row]) => writeFileSync(join(root, 'catalog.json'), JSON.stringify({ skills })); manifest();
  return { root, file, row, manifest };
}
test('运营者目录只加载声明的版本和内容，LF/CRLF 检出保持同一版本', () => {
  const f = fixture(); expect(loadTaskSkills(f.root)[0].text).toBe('approved\nmethod\n');
  writeFileSync(f.file, 'approved\r\nmethod\r\n'); expect(loadTaskSkills(f.root)[0].sha256).toBe(f.row.sha256);
  mkdirSync(join(f.root, 'unapproved')); writeFileSync(join(f.root, 'unapproved', 'SKILL.md'), 'not loaded');
  expect(loadTaskSkills(f.root)).toHaveLength(1);
});
test('修改内容、穿越路径、重复标识和超限目录不能加载', () => {
  const f = fixture(); writeFileSync(f.file, 'changed'); expect(() => loadTaskSkills(f.root)).toThrow('校验失败');
  f.manifest([{ ...f.row, id: '../escape' }]); expect(() => loadTaskSkills(f.root)).toThrow('字段无效');
  f.manifest([f.row, f.row]); expect(() => loadTaskSkills(f.root)).toThrow();
  f.manifest(Array(17).fill(f.row)); expect(() => loadTaskSkills(f.root)).toThrow('目录无效');
});
test('仓库的实际已审核目录能校验并提供稳定版本，不导入个人目录', () => {
  const skills = loadTaskSkills(); expect(skills.map((s) => s.id)).toEqual(['browser', 'static-web', 'verify-files']);
  for (const skill of skills) { expect(skill.version).toBe('1.0.0'); expect(createHash('sha256').update(skill.text).digest('hex')).toBe(skill.sha256); }
});
