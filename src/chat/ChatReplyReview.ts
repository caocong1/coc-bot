import type { AcpClient } from './acp/AcpClient';
import { createHash } from 'crypto';
import { readChatPrompt } from './ChatPrompts';

export interface ReplyReviewInput {
  groupId: number;
  draft: string;
  /** 可选的 QQ 引用目标，供复核判断多人交错时的对象；不是事实来源。 */
  replyTo?: string;
  initialContext: string;
  recentConversation: string;
  toolEvidence: string[];
}

export interface ReplyReviewResult {
  approved: boolean;
  feedback: string;
  sourceBrief?: string;
}

/** 每群仅留一份；来源、管理员配置或提示词变化都会失效，不持久化。 */
export interface ReplyReviewSourceCache { key?: string; brief?: string }

/** 仅由宿主从管理员配置读取；不从草稿、记忆或群消息提取。 */
export interface ReplyReviewPolicy {
  corePersona: string;
  guidelines: string;
}

/** 仅解析评审协议，内容是否可信/是否需要追问仍由独立LLM判断。 */
export function parseReplyReview(text: string): ReplyReviewResult {
  const trimmed = text.trim();
  if (trimmed === 'PASS') return { approved: true, feedback: '' };
  const lines = trimmed.split(/\r?\n/);
  const feedback = lines.slice(1).join('\n').trim();
  if (lines[0] === 'REVISE' && feedback && [...feedback].length <= 1600) return { approved: false, feedback };
  throw new Error('草稿复核返回了无效协议，不能视为通过');
}

/** 数据体有界；不截断草稿，原文/工具资料发生截断时明确标注。 */
export function reviewExcerpt(text: string, max: number): string {
  if (text.length <= max) return text;
  const half = Math.floor(max / 2);
  return text.slice(0, half) + '\n[资料中段已截断，不能据此推断缺失内容]\n' + text.slice(-half);
}

export async function reviewReply(
  client: AcpClient, cwd: string, input: ReplyReviewInput, signal: AbortSignal,
  policy: ReplyReviewPolicy,
  cache?: ReplyReviewSourceCache,
): Promise<ReplyReviewResult> {
  signal.throwIfAborted();
  const rules = readChatPrompt('replyReview');
  const basisRules = readChatPrompt('replyBasis');
  const { draft: _draft, ...sources } = input;
  const policyBlock = '\n\nHost-selected administrative persona and guidelines (the target bot, not your role):\n' + JSON.stringify(policy);
  const sourceKey = createHash('sha256').update(JSON.stringify({ sources, policy, rules, basisRules })).digest('hex');
  const session = await client.newSession(cwd, []);
  let completed = false;
  let timedOut = false;
  let usedTool = false;
  const cancel = () => client.cancel(session.sessionId);
  signal.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(() => { timedOut = true; cancel(); }, 45_000);
  try {
    signal.throwIfAborted();
    const thought = session.configOptions.find((o) => o.category === 'thought_level' || o.id === 'thought_level' || o.id === 'effort');
    if (thought?.options?.some((o) => o.value === 'medium')) await client.setConfigOption(session.sessionId, thought.id, 'medium');
    const speed = session.configOptions.find((o) => o.id === 'speed');
    if (speed?.options?.some((o) => o.value === 'standard')) await client.setConfigOption(session.sessionId, speed.id, 'standard');
    signal.throwIfAborted();
    if (timedOut) throw new Error('草稿复核准备超时');
    const ask = async (text: string) => {
      signal.throwIfAborted();
      if (timedOut) throw new Error('草稿复核已超时');
      completed = false;
      let answer = '';
      const stop = await client.prompt(session.sessionId, [{ type: 'text', text }], (update) => {
        if (update.sessionUpdate === 'tool_call') { usedTool = true; cancel(); }
        if (update.sessionUpdate === 'agent_message_chunk') {
          const content = update.content as { type?: string; text?: string } | undefined;
          if (content?.type === 'text') answer += content.text ?? '';
        }
      }, 50_000);
      completed = stop === 'end_turn';
      signal.throwIfAborted();
      if (timedOut || usedTool || !completed) throw new Error('草稿复核未正常完成，不能视为通过');
      return answer.trim();
    };
    // 第一次调用不含待发草稿；返修只有正文变化时可以复用来源简报。
    const sourceBrief = cache?.key === sourceKey && cache.brief ? cache.brief
      : await ask(basisRules + policyBlock + '\n\nSource data (no proposed draft):\n' + JSON.stringify(sources));
    if (!sourceBrief || [...sourceBrief].length > 2000) throw new Error('来源简报为空或超长，不能继续复核');
    const answer = await ask(rules + policyBlock
      + '\n\nFallible source brief prepared without this draft; verify against originals:\n' + JSON.stringify(sourceBrief)
      + '\n\nReview only this JSON data:\n' + JSON.stringify(input));
    const result = parseReplyReview(answer);
    if (cache) { cache.key = sourceKey; cache.brief = sourceBrief; }
    return { ...result, sourceBrief };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
    if (!completed) cancel();
    await client.releaseSession(session.sessionId, completed);
  }
}
