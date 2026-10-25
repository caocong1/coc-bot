/**
 * 入站消息渲染：OneBot 消息段 → 模型可读文本
 *
 * 渲染格式（模型在每轮 prompt 里看到的样子）：
 *   [回复 #123 小明:「原消息前 30 字」] @你 哈哈哈 [表情:doge] [表情包 img-1a2b3c4d] [图片 img-5e6f7a8b]
 * 图片会登记到 chat_media，模型可用 view_image / save_sticker 按 ref 引用。
 */

import { createHash } from 'crypto';
import type { ChatStore } from './ChatStore';
import { faceName, learnFace } from './QQFaces';

export interface OneBotSegmentLike {
  type: string;
  data: Record<string, unknown>;
}

export interface RenderedImage {
  ref: string;
  url: string;
  isSticker: boolean;
}

export interface RenderedMessage {
  content: string;
  plainText: string;
  segments: OneBotSegmentLike[];
  images: RenderedImage[];
  mentionsSelf: boolean;
  repliesToSelf: boolean;
  replyToMessageId: string | null;
}

const CQ_RE = /\[CQ:([a-zA-Z_]+)((?:,[^\]]*)?)\]/g;

function unescapeCq(value: string): string {
  return value.replace(/&#44;/g, ',').replace(/&#91;/g, '[').replace(/&#93;/g, ']').replace(/&amp;/g, '&');
}

/** 兼容字符串（CQ 码）格式的消息 */
export function toSegments(message: unknown): OneBotSegmentLike[] {
  if (Array.isArray(message)) return message as OneBotSegmentLike[];
  if (typeof message !== 'string') return [];
  const segments: OneBotSegmentLike[] = [];
  let last = 0;
  for (const match of message.matchAll(CQ_RE)) {
    if (match.index! > last) segments.push({ type: 'text', data: { text: unescapeCq(message.slice(last, match.index)) } });
    const data: Record<string, unknown> = {};
    for (const pair of (match[2] ?? '').split(',').filter(Boolean)) {
      const eq = pair.indexOf('=');
      if (eq > 0) data[pair.slice(0, eq)] = unescapeCq(pair.slice(eq + 1));
    }
    segments.push({ type: match[1], data });
    last = match.index! + match[0].length;
  }
  if (last < message.length) segments.push({ type: 'text', data: { text: unescapeCq(message.slice(last)) } });
  return segments;
}

export function mediaRefFor(key: string): string {
  return `img-${createHash('sha1').update(key).digest('hex').slice(0, 8)}`;
}

function truncate(text: string, max: number): string {
  const chars = [...text.replace(/\s+/g, ' ').trim()];
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('');
}

function parseCardTitle(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  try {
    const card = JSON.parse(raw) as Record<string, any>;
    const meta = card.meta ? Object.values(card.meta)[0] as Record<string, unknown> | undefined : undefined;
    return String(card.prompt ?? meta?.title ?? meta?.desc ?? '').slice(0, 60);
  } catch {
    return '';
  }
}

export class MessageRenderer {
  constructor(
    private readonly store: ChatStore,
    private readonly getSelfId: () => number | undefined,
  ) {}

  memberName(groupId: number, userId: number, fallback?: string): string {
    const member = this.store.getMember(groupId, userId);
    return member?.card || member?.nickname || fallback || String(userId);
  }

  render(groupId: number, messageId: string | null, rawMessage: unknown): RenderedMessage {
    const segments = toSegments(rawMessage);
    const selfId = this.getSelfId();
    const parts: string[] = [];
    const plain: string[] = [];
    const images: RenderedImage[] = [];
    let mentionsSelf = false;
    let repliesToSelf = false;
    let replyToMessageId: string | null = null;
    let replyPrefix = '';

    for (const seg of segments) {
      const d = seg.data ?? {};
      switch (seg.type) {
        case 'text': {
          const text = String(d.text ?? '');
          parts.push(text);
          plain.push(text);
          break;
        }
        case 'at': {
          const qq = String(d.qq ?? '');
          if (qq === 'all') parts.push('@全体成员');
          else if (selfId && qq === String(selfId)) { mentionsSelf = true; parts.push('@你'); }
          else parts.push(`@${this.memberName(groupId, Number(qq), typeof d.name === 'string' ? d.name : undefined)}(${qq})`);
          break;
        }
        case 'face': {
          const id = Number(d.id);
          const raw = d.raw as Record<string, unknown> | undefined;
          const text = typeof raw?.faceText === 'string' ? raw.faceText : undefined;
          learnFace(id, text);
          parts.push(`[表情:${faceName(id) ?? text?.replace(/^\//, '') ?? id}]`);
          break;
        }
        case 'mface': {
          const url = String(d.url ?? '');
          const summary = String(d.summary ?? '').replace(/^\[|\]$/g, '');
          const ref = mediaRefFor(url || `${d.emoji_package_id}:${d.emoji_id}`);
          this.store.addMedia({ ref, groupId, messageId, url, file: '', isSticker: true, summary });
          if (url) images.push({ ref, url, isSticker: true });
          parts.push(`[表情包 ${ref}${summary ? `:${summary}` : ''}]`);
          break;
        }
        case 'image': {
          const url = String(d.url ?? '');
          const file = String(d.file ?? '');
          const summary = String(d.summary ?? '');
          // 自定义表情 sub_type=1；商城表情入站时也是 image 段，但带 emoji_id/emoji_package_id
          const isSticker = Number(d.sub_type) === 1 || summary.includes('动画表情') || d.emoji_id !== undefined || d.emoji_package_id !== undefined;
          const ref = mediaRefFor(file || url);
          this.store.addMedia({ ref, groupId, messageId, url, file, isSticker, summary });
          if (url) images.push({ ref, url, isSticker });
          const label = summary.replace(/^\[|\]$/g, '');
          parts.push(isSticker ? `[表情包 ${ref}${label && label !== '动画表情' ? `:${label}` : ''}]` : `[图片 ${ref}]`);
          break;
        }
        case 'reply': {
          const id = String(d.id ?? '');
          replyToMessageId = id || null;
          const quoted = id ? this.store.findMessage(groupId, id) : null;
          if (quoted) {
            if (quoted.isSelf) repliesToSelf = true;
            replyPrefix = `[回复 #${id} ${quoted.isSelf ? '你' : quoted.senderName}:「${truncate(quoted.content, 30)}」] `;
          } else {
            replyPrefix = `[回复 #${id}] `;
          }
          break;
        }
        case 'record': parts.push('[语音]'); break;
        case 'video': parts.push('[视频]'); break;
        case 'file': parts.push(`[文件:${String(d.name ?? d.file ?? '')}]`); break;
        case 'json': parts.push(`[卡片:${parseCardTitle(d.data) || '分享'}]`); break;
        case 'forward': parts.push('[合并转发的聊天记录]'); break;
        case 'dice': parts.push(`[掷骰子:${String(d.result ?? '?')}]`); break;
        case 'rps': parts.push('[猜拳]'); break;
        case 'poke': parts.push('[戳一戳]'); break;
        case 'markdown': parts.push(String(d.content ?? '')); break;
        case 'location': parts.push(`[位置:${String(d.title ?? '')}]`); break;
        case 'music': parts.push('[音乐分享]'); break;
        case 'share': parts.push(`[链接:${String(d.title ?? d.url ?? '')}]`); break;
        case 'contact': parts.push('[名片分享]'); break;
        default: parts.push(`[${seg.type}]`);
      }
    }

    const content = (replyPrefix + parts.join('')).replace(/\n{3,}/g, '\n\n').trim();
    return {
      content: content || '[空消息]',
      plainText: plain.join('').trim(),
      segments,
      images,
      mentionsSelf,
      repliesToSelf,
      replyToMessageId,
    };
  }
}
