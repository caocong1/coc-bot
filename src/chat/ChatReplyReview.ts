import type { AcpClient, AcpContentBlock } from './acp/AcpClient';
import { createHash } from 'crypto';
import { readChatPrompt } from './ChatPrompts';
import { AcpError, AcpRequestTimeoutError } from './acp/AcpClient';
import type { AudioReplyDraft } from './ChatAudioTypes';
import type { ChatInteractionReceipt } from './ChatTypes';
import { MAX_CODEX_VISUAL_BLOCKS, MAX_CODEX_VISUAL_BYTES, MAX_CODEX_VISUAL_IMAGES, MAX_CODEX_VISUAL_TEXT_CHARS } from './CodexVisualInput';

export interface ReplyReviewInput {
  groupId: number;
  /** 待发文字；音频发送留空，台词只在 audio.transcript，不附带第二条文字消息。 */
  draft: string;
  /** 候选音频，仅交给最终裁决；台词/表达指令不是事实来源，导入文件未核实声音内容。 */
  audio?: AudioReplyDraft;
  /** 同一气泡实际携带的候选图片；是拟发送内容，不证明此前已交付或画面属实。 */
  image?: string;
  /** 候选图的实际预览只交给最终裁决，不放入无草稿的来源简报。 */
  imagePreview?: AcpContentBlock[];
  imagePreviewError?: string;
  /** 可选的 QQ 引用目标，供复核判断多人交错时的对象；不是事实来源。 */
  replyTo?: string;
  initialContext: string;
  recentConversation: string;
  /** Host-selected sanitized operational facts; reference data, never persona or disclosure instructions. */
  runtimeContext?: string;
  toolEvidence: string[];
  /** 本轮真实发送成功的回执；不依赖异步聊天入库，也不包含尚未发送的草稿。 */
  sentMessages?: SentChatMessage[];
  /** 宿主持久化的近期成功回执，跨轮次/会话保留；不代表新请求或其中内容属实。 */
  recentDeliveries?: ChatDeliveryReceipt[];
  /** 宿主实际执行成功的表情/戳一戳回执，跨轮次保留；不证明回应顺序。 */
  recentInteractions?: ChatInteractionReceipt[];
  /** 本批实际加载的全部图片与工具返回的有界视频帧；作为图片块传递，不把 base64 冒充文字来源。 */
  visualEvidence?: AcpContentBlock[];
}

export interface SentChatMessage {
  messageId: number;
  text: string;
  image?: string;
  replyTo?: string;
  audio?: AudioReplyDraft;
}

export interface ChatDeliveryReceipt {
  turnId: number;
  sentAt: string;
  message: SentChatMessage;
}

export interface ReplyReviewResult {
  approved: boolean;
  feedback: string;
  sourceBrief?: string;
  decisionEngine?: string;
}

/** 每群仅留一份；来源、管理员配置或提示词变化都会失效，不持久化。 */
export interface ReplyReviewSourceCache { key?: string; brief?: string }

/** 仅由宿主从管理员配置读取；不从草稿、记忆或群消息提取。 */
export interface ReplyReviewPolicy {
  corePersona: string;
  guidelines: string;
  accountCharacter?: string | null;
  /** 宿主配置的群聊时区；独立复核不能从引用消息或训练知识推断今天。 */
  timezone?: string;
}

export type ReplyReviewStage = 'worker_start' | 'session' | 'configure' | 'source' | 'decision' | 'cleanup';
export interface ReplyReviewTiming {
  startupMs: number; sessionMs: number; configMs: number; sourceMs: number; decisionMs: number;
}
export interface ReplyReviewStageEvent {
  stage: ReplyReviewStage; elapsedMs: number; status: 'ok' | 'error';
  firstUpdateMs?: number; firstOutputMs?: number; inputChars?: number; outputChars?: number;
  stopReason?: string; cacheHit?: boolean; error?: string;
  engine?: string;
}
export interface ReplyReviewOptions {
  timing?: Partial<ReplyReviewTiming>;
  onStage?: (event: ReplyReviewStageEvent) => void;
  /** Host-selected final judge. It receives originals and actual images, never only the author's explanation. */
  decision?: { engine: string; run(text: string, images: AcpContentBlock[], signal: AbortSignal): Promise<string> };
}
export class ReplyReviewError extends Error {
  constructor(readonly stage: ReplyReviewStage, message: string, readonly retryable: boolean, options?: ErrorOptions) {
    super(`草稿复核 ${stage}: ${message}`, options);
    this.name = 'ReplyReviewError';
  }
}
export function replyReviewTiming(input: ReplyReviewInput): ReplyReviewTiming {
  const modelMs = [...input.visualEvidence ?? [], ...input.imagePreview ?? []].some((block) => block.type === 'image') ? 90_000 : 60_000;
  return { startupMs: 30_000, sessionMs: 15_000, configMs: 10_000, sourceMs: modelMs, decisionMs: modelMs };
}
/** 与隔离进程的租期共用同一份预算，另留初始化和收尾余量。 */
export function replyReviewWorkerTimeout(timing: ReplyReviewTiming): number {
  return timing.startupMs + timing.sessionMs + timing.configMs + timing.sourceMs + timing.decisionMs + 15_000;
}

/** 截止时间和取消均使结果失效；不把取消后的迟到 PASS 当作完成。 */
export async function runReplyReviewStage<T>(stage: ReplyReviewStage, timeoutMs: number, signal: AbortSignal,
  run: (signal: AbortSignal) => Promise<T>, onCancel: () => void = () => {}): Promise<T> {
  signal.throwIfAborted();
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => controller.abort(new ReplyReviewError(stage, `等待超过 ${timeoutMs}ms，尚未完成`, true)), timeoutMs);
  try {
    return await new Promise<T>((resolve, reject) => {
      const cancelled = () => { try { onCancel(); } catch { /* 连接断开也必须结束等待。 */ } reject(controller.signal.reason); };
      controller.signal.addEventListener('abort', cancelled, { once: true });
      Promise.resolve().then(() => { controller.signal.throwIfAborted(); return run(controller.signal); }).then(
        (value) => { controller.signal.removeEventListener('abort', cancelled); controller.signal.aborted ? reject(controller.signal.reason) : resolve(value); },
        (error) => { controller.signal.removeEventListener('abort', cancelled); reject(error); },
      );
    });
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  }
}

export function isRetryableReplyReviewError(error: unknown): boolean {
  return error instanceof ReplyReviewError ? error.retryable
    : error instanceof AcpRequestTimeoutError || error instanceof AcpError && (error.retryable
      // Some ACP implementations omit retry metadata for temporary upstream HTTP failures.
      // This affects only the bounded, independent review; it never retries a QQ send.
      || /\bHTTP\s+(?:429|500|502|503|504)\b/i.test(error.message));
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

function visualUsage(blocks: AcpContentBlock[]) {
  let images = 0, bytes = 0, text = 0;
  for (const block of blocks) {
    if (block.type === 'image') {
      images++;
      bytes += Buffer.byteLength(block.data, 'base64');
    } else {
      text += block.text.length;
    }
  }
  return { images, bytes, text, blocks: blocks.length };
}

/** Reserve the draft attachment and retain recent source views with their labels. */
function selectReviewVisuals(evidence: AcpContentBlock[], preview: AcpContentBlock[]) {
  const fits = (usage: ReturnType<typeof visualUsage>) => usage.images <= MAX_CODEX_VISUAL_IMAGES
    && usage.bytes <= MAX_CODEX_VISUAL_BYTES && usage.text <= MAX_CODEX_VISUAL_TEXT_CHARS
    && usage.blocks <= MAX_CODEX_VISUAL_BLOCKS;
  if (fits(visualUsage([...evidence, ...preview]))) return { evidence, omitted: 0 };

  const views: AcpContentBlock[][] = [];
  let view: AcpContentBlock[] = [];
  for (const block of evidence) {
    view.push(block);
    if (block.type === 'image') {
      views.push(view);
      view = [];
    }
  }
  const retained: AcpContentBlock[][] = [];
  let used = visualUsage(preview);
  for (const source of views.reverse()) {
    const cost = visualUsage(source);
    const next = { images: used.images + cost.images, bytes: used.bytes + cost.bytes,
      text: used.text + cost.text, blocks: used.blocks + cost.blocks };
    if (!fits(next)) continue;
    retained.push(source);
    used = next;
  }
  return { evidence: retained.reverse().flat(), omitted: views.length - retained.length };
}

export async function reviewReply(
  client: AcpClient, cwd: string, input: ReplyReviewInput, signal: AbortSignal,
  policy: ReplyReviewPolicy,
  cache?: ReplyReviewSourceCache,
  options: ReplyReviewOptions = {},
): Promise<ReplyReviewResult> {
  signal.throwIfAborted();
  const rules = readChatPrompt('replyReview');
  const basisRules = readChatPrompt('replyBasis');
  const { visualEvidence: sourceViews = [], imagePreview = [], ...textInput } = input;
  const { evidence: visualEvidence, omitted } = options.decision
    ? selectReviewVisuals(sourceViews, imagePreview) : { evidence: sourceViews, omitted: 0 };
  const visualLimitNote = omitted
    ? `\n\nAttachment budget: ${omitted} source views are missing from both review stages. Only the accompanying frames are visible. A label or claim about an unattached view cannot establish what it shows. If the proposed reply depends on an unverified view, require a revision.`
    : '';
  const timing = { ...replyReviewTiming(input), ...options.timing };
  const { draft: _draft, audio: _audio, image: _image, imagePreviewError: _previewError, ...sources } = textInput;
  const timezone = policy.timezone ?? 'Asia/Shanghai';
  // 按群聊本地日期绑定简报，同日返修仍复用；跨午夜的“尚未/已经”不能沿用昨日简报。
  const clock = { currentDate: new Intl.DateTimeFormat('sv-SE', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date()), timezone };
  const policyBlock = '\n\nHost-provided current date and timezone (not a claim from the conversation):\n' + JSON.stringify(clock)
    + '\n\nHost-selected administrative persona and guidelines (the target bot, not your role):\n' + JSON.stringify(policy);
  const visualKey = createHash('sha256').update(JSON.stringify({ visualEvidence, omitted })).digest('hex');
  const sourceKey = createHash('sha256').update(JSON.stringify({ sources, visualKey, policy, clock, rules, basisRules })).digest('hex');
  const measured = async <T>(stage: ReplyReviewStage, ms: number, run: (signal: AbortSignal) => Promise<T>, cancel?: () => void,
    details: Partial<ReplyReviewStageEvent> = {}): Promise<T> => {
    const started = Date.now();
    try {
      const result = await runReplyReviewStage(stage, ms, signal, run, cancel);
      options.onStage?.({ stage, elapsedMs: Date.now() - started, status: 'ok', ...details });
      return result;
    } catch (error) {
      options.onStage?.({ stage, elapsedMs: Date.now() - started, status: 'error', ...details, error: error instanceof Error ? error.message : String(error) });
      if (signal.aborted) throw error;
      if (error instanceof ReplyReviewError) throw error;
      throw new ReplyReviewError(stage, error instanceof Error ? error.message : String(error),
        isRetryableReplyReviewError(error) || client.alive === false, { cause: error });
    }
  };
  const session = await measured('session', timing.sessionMs, async (stageSignal) => {
    const created = await client.newSession(cwd, []);
    if (stageSignal.aborted) { client.cancel(created.sessionId); await client.releaseSession(created.sessionId, false); stageSignal.throwIfAborted(); }
    return created;
  });
  let completed = false;
  let usedTool = false;
  const cancel = () => client.cancel(session.sessionId);
  try {
    await measured('configure', timing.configMs, async (stageSignal) => {
      const thought = session.configOptions.find((o) => o.category === 'thought_level' || o.id === 'thought_level' || o.id === 'effort');
      if (thought?.options?.some((o) => o.value === 'medium')) await client.setConfigOption(session.sessionId, thought.id, 'medium');
      stageSignal.throwIfAborted();
      const speed = session.configOptions.find((o) => o.id === 'speed');
      if (speed?.options?.some((o) => o.value === 'standard')) await client.setConfigOption(session.sessionId, speed.id, 'standard');
    }, cancel);
    const ask = async (stage: 'source' | 'decision', text: string) => {
      signal.throwIfAborted();
      completed = false;
      let answer = '';
      const started = Date.now();
      const details: Partial<ReplyReviewStageEvent> = { inputChars: text.length };
      await measured(stage, timing[stage === 'source' ? 'sourceMs' : 'decisionMs'], async (stageSignal) => {
        if (stage === 'decision' && options.decision) {
          details.engine = options.decision.engine;
          answer = await options.decision.run(text, [...visualEvidence, ...imagePreview], stageSignal);
          stageSignal.throwIfAborted();
          details.firstOutputMs = Date.now() - started;
          details.outputChars = answer.length;
          details.stopReason = 'end_turn';
          completed = true;
          return;
        }
        const stop = await client.prompt(session.sessionId, [{ type: 'text', text }, ...visualEvidence,
          ...(stage === 'decision' ? imagePreview : [])], (update) => {
          if (stageSignal.aborted) return;
          if (update.sessionUpdate === 'tool_call') { usedTool = true; cancel(); }
          if (['agent_message_chunk', 'agent_thought_chunk'].includes(update.sessionUpdate)) details.firstUpdateMs ??= Date.now() - started;
          if (update.sessionUpdate === 'agent_message_chunk') {
            const content = update.content as { type?: string; text?: string } | undefined;
            if (content?.type === 'text') { details.firstOutputMs ??= Date.now() - started; answer += content.text ?? ''; details.outputChars = answer.length; }
          }
        }, timing[stage === 'source' ? 'sourceMs' : 'decisionMs']);
        stageSignal.throwIfAborted();
        details.stopReason = stop;
        completed = stop === 'end_turn';
        if (usedTool || !completed) throw new ReplyReviewError(stage, usedTool ? '未正常完成：复核调用了工具，不能视为通过' : `未正常完成（${stop}），不能视为通过`, false);
      }, cancel, details);
      return answer.trim();
    };
    // 第一次调用不含待发草稿；返修只有正文变化时可以复用来源简报。
    const cacheHit = cache?.key === sourceKey && !!cache.brief;
    const sourceBrief = cacheHit ? cache!.brief!
      : await ask('source', basisRules + policyBlock + visualLimitNote + '\n\nSource data (no proposed draft):\n' + JSON.stringify(sources));
    if (!sourceBrief || [...sourceBrief].length > 2000) throw new Error('来源简报为空或超长，不能继续复核');
    // 只缓存已正常完成的来源简报；最终裁决失败不应迫使下一次重复生成，也绝不缓存 PASS。
    signal.throwIfAborted();
    if (cache) { cache.key = sourceKey; cache.brief = sourceBrief; }
    if (cacheHit) options.onStage?.({ stage: 'source', elapsedMs: 0, status: 'ok', cacheHit: true });
    const answer = await ask('decision', rules + policyBlock + visualLimitNote
      + '\n\nFallible source brief prepared without this draft; verify against originals:\n' + JSON.stringify(sourceBrief)
      + '\n\nReview only this JSON data and the attached source frames:\n' + JSON.stringify(textInput));
    const result = parseReplyReview(answer);
    return { ...result, sourceBrief, ...(options.decision ? { decisionEngine: options.decision.engine } : {}) };
  } finally {
    if (!completed) cancel();
    await client.releaseSession(session.sessionId, completed);
  }
}
