/**
 * 群聊行为由 Markdown 提示词维护；这里只负责加载，不识别消息意图或裁剪回答。
 * 每次组装时重新读取，修改文件后新会话即可使用，不依赖外部 agent 的 skill 自动发现。
 */
import { readFileSync } from 'fs';
import { join } from 'path';

const PROMPT_FILES = {
  core: 'core.md',
  self: 'self.md',
  guidelines: 'guidelines.md',
  participation: 'skills/participation/SKILL.md',
  conversation: 'skills/conversation/SKILL.md',
  research: 'skills/research/SKILL.md',
  reasoning: 'skills/reasoning/SKILL.md',
  codexConsult: 'codex-consult.md',
  taskWorker: 'task-worker.md',
  replyReview: 'skills/reply-review/SKILL.md',
  replyBasis: 'skills/reply-basis/SKILL.md',
  memory: 'skills/memory/SKILL.md',
  memoryQuery: 'memory-query.md',
  growth: 'skills/growth/SKILL.md',
  turn: 'turn.md',
  sleep: 'sleep.md',
} as const;

export function readChatPrompt(name: keyof typeof PROMPT_FILES): string {
  const path = join(import.meta.dir, 'prompts', PROMPT_FILES[name]);
  const text = readFileSync(path, 'utf8').trim();
  if (!text) throw new Error(`群聊提示词不能为空：${path}`);
  return text;
}
