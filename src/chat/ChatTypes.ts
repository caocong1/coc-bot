/**
 * 聊天模式（自由聊天 agent）共享类型
 */

/** 思考档位。实际可用档位由 agent 的 thought_level 配置项决定（SWE-2 只有 medium/high/max），不可用的档位就近映射。 */
export type ThinkingLevel = 'low' | 'medium' | 'high' | 'max';

export const THINKING_LEVELS: ThinkingLevel[] = ['low', 'medium', 'high', 'max'];

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === 'string' && (THINKING_LEVELS as string[]).includes(value);
}

/** 一条入库的群消息（已渲染成模型可读文本） */
export interface ChatMessageRecord {
  id: number;
  groupId: number;
  messageId: string | null;
  userId: number;
  senderName: string;
  content: string;
  isSelf: boolean;
  recalled: boolean;
  createdAt: string;
}

/** 宿主实际执行成功的QQ互动，不包含模型自述、候选操作或他人的回应。 */
export type ChatInteraction =
  | { kind: 'react'; messageId: string; targetUserId: number; targetName: string; emojiId: number; emojiName: string | null }
  | { kind: 'poke'; targetUserId: number; targetName: string };

export interface ChatInteractionReceipt {
  id: number;
  groupId: number;
  turnId: number;
  actorUserId: number | null;
  performedAt: string;
  /** 证明本账号做过此操作，不证明回应顺序、他人名单或目标消息内容属实。 */
  action: ChatInteraction;
}

export interface ChatMemberRecord {
  groupId: number;
  userId: number;
  nickname: string;
  card: string;
  role: string;
  msgCount: number;
  firstSeenAt: string;
  lastSeenAt: string;
  isBot: boolean;
  /** -100..100，由 AI 维护 */
  affinity: number;
  /** 成员档案（AI 维护的活文档） */
  profile: string;
  profileUpdatedAt: string | null;
}

export type MemoryKind =
  | 'fact'          // 关于某人/某事的事实
  | 'preference'    // 有适用范围的个人偏好、雷点；不是规则或身份设定
  | 'event'         // 发生过的事（情节记忆）
  | 'lore'          // 群梗、群规、群内共识
  | 'relationship'  // 成员之间的关系
  | 'self'          // 关于自己（经历、想法、承诺）
  | 'reflection';   // 反思结论

export const MEMORY_KINDS: MemoryKind[] = ['fact', 'preference', 'event', 'lore', 'relationship', 'self', 'reflection'];

export interface ChatMemoryRecord {
  id: number;
  groupId: number;
  kind: MemoryKind;
  subjectUserId: number | null;
  content: string;
  importance: number;
  tags: string;
  sourceMessageIds: string;
  createdAt: string;
  updatedAt: string;
  lastAccessedAt: string | null;
  accessCount: number;
  supersededBy: number | null;
  invalidAt: string | null;
}

export interface ScoredMemory extends ChatMemoryRecord {
  score: number;
}

/** 情绪：模型上次记录的数值、原因和时间；读取时不自动衰减 */
export interface MoodState {
  /** -1（低落/烦躁）.. 1（开心） */
  valence: number;
  /** 0（平静/困）.. 1（兴奋） */
  arousal: number;
  label: string;
  cause: string;
  updatedAt: string | null;
}

export const BASELINE_MOOD: MoodState = {
  valence: 0.2,
  arousal: 0.4,
  label: '平静',
  cause: '',
  updatedAt: null,
};

export interface ChatGroupState {
  groupId: number;
  enabled: boolean;
  groupName: string;
  sessionId: string | null;
  sessionStartedAt: string | null;
  sessionTurns: number;
  mood: MoodState;
  /** AI 为下一轮预设的思考档位（用一次即清除） */
  nextThinkingLevel: ThinkingLevel | null;
  lastSeenMessageRowId: number;
  lastTurnAt: string | null;
  lastSpokeAt: string | null;
  lastSleepAt: string | null;
  updatedAt: string;
}

export interface ChatStickerRecord {
  id: string;
  filePath: string;
  description: string;
  tags: string;
  sourceGroupId: number | null;
  sourceUserId: number | null;
  useCount: number;
  createdAt: string;
}

/** 群里出现过的图片或视频（img-/gen- 供图片工具，vid- 供 view_video；不接受任意本机文件路径） */
export interface ChatMediaRecord {
  ref: string;
  groupId: number;
  messageId: string | null;
  url: string;
  file: string;
  isSticker: boolean;
  summary: string;
  createdAt: string;
}

export interface ChatScheduleRecord {
  id: number;
  groupId: number;
  dueAt: string;
  note: string;
  createdAt: string;
  doneAt: string | null;
}

/** 临时委托的接续资料，独立于长期记忆及人格；修订号用于避免覆盖并发更新。 */
export interface ChatWorkNoteRecord {
  groupId: number;
  revision: number;
  content: string;
  sourceMessageIds: string;
  updatedAt: string | null;
}

export interface PersonaVersion {
  id: number;
  scope: string;
  content: string;
  author: 'admin' | 'self' | 'default';
  reason: string;
  createdAt: string;
}

/** 唤醒原因（写进每轮 prompt，供 AI 判断） */
export type TurnTrigger =
  | { type: 'mention'; detail: string }
  | { type: 'messages'; detail: string }
  | { type: 'schedule'; detail: string; scheduleId: number }
  | { type: 'poke'; detail: string }
  | { type: 'join'; detail: string }
  | { type: 'task'; detail: string }
  | { type: 'sleep'; detail: string };
