/**
 * 群聊行为由 Markdown 提示词维护；这里只负责加载，不识别消息意图或裁剪回答。
 * 每次组装时重新读取，修改文件后新会话即可使用，不依赖外部 agent 的 skill 自动发现。
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { createHash } from 'crypto';

const PROMPT_FILES = {
  core: 'core.md',
  self: 'self.md',
  guidelines: 'guidelines.md',
  bootstrap: 'bootstrap.md',
  participation: 'skills/participation/SKILL.md',
  conversation: 'skills/conversation/SKILL.md',
  delivery: 'skills/delivery/SKILL.md',
  tasks: 'skills/tasks/SKILL.md',
  runtime: 'skills/runtime/SKILL.md',
  research: 'skills/research/SKILL.md',
  vision: 'skills/vision/SKILL.md',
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

export const CHAT_PROMPT_CONTRACT = 'chat-layered-v1';
export const CHAT_BOOTSTRAP_MAX_BYTES = 12 * 1024;
export const CHAT_GUIDANCE_MAX_BYTES = 8 * 1024;
export const CHAT_REVIEW_MAX_BYTES = 12 * 1024;
export const CHAT_TURN_MAX_BYTES = 2 * 1024;

export function normalizePromptText(text: string): string { return text.replace(/\r\n?/g, '\n').trim(); }
export function promptSha256(text: string): string { return createHash('sha256').update(text).digest('hex'); }

/** Infrastructure budget only: never summarize, trim a rule's tail, or classify conversation. */
export function assertPromptBudget(label: string, text: string, limit: number): string {
  const bytes = Buffer.byteLength(text, 'utf8');
  if (!text.trim()) throw new Error(`${label}不能为空`);
  if (bytes > limit) throw new Error(`${label}超过UTF-8预算：${bytes}/${limit} bytes。请精简或拆分管理员规则；不会静默截断。`);
  return text;
}

export function readChatPrompt(name: keyof typeof PROMPT_FILES): string {
  const path = join(import.meta.dir, 'prompts', PROMPT_FILES[name]);
  const text = normalizePromptText(readFileSync(path, 'utf8'));
  return assertPromptBudget(`群聊提示词 ${name}`, text,
    name === 'turn' ? CHAT_TURN_MAX_BYTES : name === 'replyReview' ? CHAT_REVIEW_MAX_BYTES : CHAT_GUIDANCE_MAX_BYTES);
}

const GUIDANCE = {
  conversation: { prompt: 'conversation', description: '语境、多人接话、角色与反馈' },
  participation: { prompt: 'participation', description: '插话、个人偏好、观察与真人复读' },
  research: { prompt: 'research', description: '查资料与完成事情：事实核验、忠实写作' },
  vision: { prompt: 'vision', description: '画面、出处、梗意、AI图辅助鉴别与视频转写' },
  memory: { prompt: 'memory', description: '本群历史、记忆与成员来源' },
  growth: { prompt: 'growth', description: '有依据的心得、情绪与核心连续性' },
  delivery: { prompt: 'delivery', description: '文字、表情、图片与音频交付' },
  tasks: { prompt: 'tasks', description: '执行委托、后台接续、文件与发布' },
  reasoning: { prompt: 'reasoning', description: '思考投入与外援选择' },
  runtime: { prompt: 'runtime', description: '自身运行参考的来源和范围' },
} as const;
export type ChatGuidanceModule = keyof typeof GUIDANCE;

/** All paths are fixed host sources. No caller-supplied paths, text or group IDs. */
export function chatGuidanceCatalog() {
  const modules = Object.entries(GUIDANCE).map(([id, entry]) => {
    const text = readChatPrompt(entry.prompt);
    return { id: id as ChatGuidanceModule, description: entry.description, sha256: promptSha256(text), bytes: Buffer.byteLength(text), text };
  });
  const revision = promptSha256(JSON.stringify(modules.map(({ text: _text, ...metadata }) => metadata)));
  return { contract: CHAT_PROMPT_CONTRACT, revision, modules };
}

export function chatGuidanceIndex(): string {
  const catalog = chatGuidanceCatalog();
  return `# 按需细则\n\n规则合同 ${catalog.contract}；模块版本 ${catalog.revision}\n`
    + '已有常驻边界直接遵守；需要细则时调用 read_chat_guidance(module)，由你按任务选择，不每轮全读。\n'
    + catalog.modules.map(({ id, description }) => `- ${id}：${description}`).join('\n');
}

export function readChatGuidance(module: unknown) {
  if (typeof module !== 'string' || !Object.hasOwn(GUIDANCE, module)) throw new Error('未知的群聊细则模块；请使用常驻目录中的固定名称');
  const catalog = chatGuidanceCatalog();
  const selected = catalog.modules.find((entry) => entry.id === module)!;
  return { source: 'host_chat_guidance' as const, contract: catalog.contract, revision: catalog.revision, ...selected };
}
