/**
 * 入站消息渲染：OneBot 消息段 → 模型可读文本
 *
 * 渲染格式（模型在每轮 prompt 里看到的样子）：
 *   [回复 #123 小明:「原消息前 30 字」] @你 哈哈哈 [表情:doge] [表情包 img-1a2b3c4d] [图片 img-5e6f7a8b]
 * 图片会登记到 chat_media，模型可用 view_image / save_sticker 按 ref 引用。
 */

import { createHash } from 'crypto';
import type { NapCatActionClient } from '../adapters/napcat/NapCatActionClient';
import type { ChatStore } from './ChatStore';
import { faceName, learnFace } from './QQFaces';
import type { ChatAudioStore } from './ChatAudioStore';
import { audioDraft, audioHistory } from './ChatAudioTypes';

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

interface RenderContext {
  groupId: number;
  messageId: string | null;
  images: RenderedImage[];
  forwardIds: Set<string>;
  forwardObjects: Set<object>;
  forwardCache: Map<string, Promise<unknown>>;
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

/** 视频按群和原消息隔离，保留下载地址，旧记录也可按原消息段补登记。 */
export function registerVideo(store: ChatStore, groupId: number, messageId: string | null, data: Record<string, unknown>): string {
  const file = String(data.file ?? '');
  const url = String(data.url ?? '');
  const ref = `vid-${createHash('sha1').update(`${groupId}:${messageId ?? ''}:${file || url}`).digest('hex').slice(0, 12)}`;
  store.addMedia({ ref, groupId, messageId, url, file, isSticker: false, summary: '视频' });
  return ref;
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isNode(value: unknown): value is OneBotSegmentLike & Record<string, unknown> {
  return isRecord(value) && value.type === 'node' && isRecord(value.data);
}

function isForwardMessage(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && value.type === undefined
    && ('message' in value || 'content' in value || 'messages' in value || 'sender' in value);
}

function messageContent(value: Record<string, unknown>): unknown {
  if (isNode(value)) {
    const data = value.data;
    // NapCat 的 node 同时可能有 content 和 message；空 content 不能遮住实际 message。
    if (Array.isArray(data.content) && data.content.length === 0 && data.message !== undefined) return data.message;
    return data.content ?? data.message ?? data.messages ?? [];
  }
  return value.message ?? value.content ?? value.messages ?? [];
}

export class MessageRenderer {
  constructor(
    private readonly store: ChatStore,
    private readonly getSelfId: () => number | undefined,
    private readonly napcat?: Pick<NapCatActionClient, 'callAction'>,
    private readonly audioStore?: ChatAudioStore,
  ) {}

  memberName(groupId: number, userId: number, fallback?: string): string {
    const member = this.store.getMember(groupId, userId);
    return member?.card || member?.nickname || fallback || String(userId);
  }

  private imageRef(groupId: number, key: string): string {
    const ref = mediaRefFor(key);
    const existing = this.store.getMedia(ref);
    // 同一图片/表情可能出现在多个群；保留已有引用，其他群另用稳定引用，避免被群隔离检查误丢。
    return existing && existing.groupId !== groupId ? mediaRefFor(`${groupId}:${key}`) : ref;
  }

  async render(groupId: number, messageId: string | null, rawMessage: unknown): Promise<RenderedMessage> {
    return this.renderSegments({
      groupId, messageId, images: [], forwardIds: new Set(), forwardObjects: new Set(), forwardCache: new Map(),
    }, toSegments(rawMessage));
  }

  private async renderSegments(context: RenderContext, segments: OneBotSegmentLike[]): Promise<RenderedMessage> {
    const selfId = this.getSelfId();
    const parts: string[] = [];
    const plain: string[] = [];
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
          else parts.push(`@${this.memberName(context.groupId, Number(qq), typeof d.name === 'string' ? d.name : undefined)}(${qq})`);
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
          const ref = this.imageRef(context.groupId, url || `${d.emoji_package_id}:${d.emoji_id}`);
          this.store.addMedia({ ref, groupId: context.groupId, messageId: context.messageId, url, file: '', isSticker: true, summary });
          if (url) context.images.push({ ref, url, isSticker: true });
          parts.push(`[表情包 ${ref}${summary ? `:${summary}` : ''}]`);
          break;
        }
        case 'image': {
          const url = String(d.url ?? '');
          const file = String(d.file ?? '');
          const summary = String(d.summary ?? '');
          // 自定义表情 sub_type=1；商城表情入站时也是 image 段，但带 emoji_id/emoji_package_id
          const isSticker = Number(d.sub_type) === 1 || summary.includes('动画表情') || d.emoji_id !== undefined || d.emoji_package_id !== undefined;
          const ref = this.imageRef(context.groupId, file || url);
          this.store.addMedia({ ref, groupId: context.groupId, messageId: context.messageId, url, file, isSticker, summary });
          if (url) context.images.push({ ref, url, isSticker });
          const label = summary.replace(/^\[|\]$/g, '');
          parts.push(isSticker ? `[表情包 ${ref}${label && label !== '动画表情' ? `:${label}` : ''}]` : `[图片 ${ref}]`);
          break;
        }
        case 'reply': {
          const id = String(d.id ?? '');
          replyToMessageId = id || null;
          const quoted = id ? this.store.findMessage(context.groupId, id) : null;
          if (quoted) {
            if (quoted.isSelf) repliesToSelf = true;
            replyPrefix = `[回复 #${id} ${quoted.isSelf ? '你' : quoted.senderName}:「${truncate(quoted.content, 30)}」] `;
            for (const video of toSegments(this.store.getSegments(quoted.id)).filter((s) => s.type === 'video')) {
              const ref = registerVideo(this.store, context.groupId, id, video.data);
              replyPrefix += `[引用视频 ${ref}] `;
            }
            const forward = this.store.getSegments(quoted.id).find((seg): seg is OneBotSegmentLike => isRecord(seg) && seg.type === 'forward' && isRecord(seg.data));
            if (forward) {
              const expanded = await this.renderForward({ ...context, messageId: id }, forward.data);
              // 旧记录若已经展开过，而转发现已过期，保留已有完整文本而不是退化成读取失败。
              replyPrefix += expanded.includes('读取失败') && quoted.content.includes('[合并转发开始]')
                ? `\n${quoted.content}\n`
                : `\n${expanded}\n`;
            }
          } else {
            replyPrefix = `[回复 #${id}] `;
          }
          break;
        }
        case 'record': {
          const audio = this.audioStore?.get(context.groupId, String(d.file ?? ''), true);
          parts.push(audio ? audioHistory(audioDraft(audio, 'voice')) : '[语音]');
          break;
        }
        case 'video': parts.push(`[视频 ${registerVideo(this.store, context.groupId, context.messageId, d)}]`); break;
        case 'file': {
          const audio = this.audioStore?.get(context.groupId, String(d.file ?? ''), true);
          parts.push(audio ? audioHistory(audioDraft(audio, 'file')) : `[文件:${String(d.name ?? d.file ?? '')}]`);
          break;
        }
        case 'json': parts.push(`[卡片:${parseCardTitle(d.data) || '分享'}]`); break;
        case 'forward': parts.push(await this.renderForward(context, d)); break;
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
      images: context.images,
      mentionsSelf,
      repliesToSelf,
      replyToMessageId,
    };
  }

  /** 展开直接转发及引用转发；按转发 ID 和对象引用检测循环，不限制嵌套层数。 */
  private async renderForward(context: RenderContext, data: Record<string, unknown>): Promise<string> {
    const id = String(data.id ?? '');
    if (id && context.forwardIds.has(id)) return '[嵌套合并转发：循环引用]';
    let content = data.content ?? data.messages;
    if (content === undefined && id && this.napcat) {
      try {
        const result = await this.fetchForward(context, id);
        content = isRecord(result) ? result.messages ?? result.message ?? result.content : result;
      } catch (error) {
        console.warn(`[Chat:${context.groupId}] 读取合并转发 ${id} 失败:`, error instanceof Error ? error.message : error);
        return '[合并转发的聊天记录：读取失败]';
      }
    }
    if (content === undefined || content === null) return '[合并转发的聊天记录]';

    const nestedContext = { ...context, forwardIds: new Set(context.forwardIds) };
    if (id) nestedContext.forwardIds.add(id);
    try {
      const rendered = await this.renderForwardContent(nestedContext, content);
      return rendered ? `[合并转发开始]\n${rendered}\n[合并转发结束]` : '[合并转发的聊天记录]';
    } catch (error) {
      console.warn(`[Chat:${context.groupId}] 展开合并转发 ${id || '(inline)'} 失败:`, error instanceof Error ? error.message : error);
      return '[合并转发的聊天记录：读取失败]';
    }
  }

  private async fetchForward(context: RenderContext, id: string): Promise<unknown> {
    if (!this.napcat) throw new Error('未配置 NapCat 转发读取接口');
    let pending = context.forwardCache.get(id);
    if (!pending) {
      pending = this.napcat.callAction<unknown>('get_forward_msg', { id });
      context.forwardCache.set(id, pending);
    }
    return pending;
  }

  private async renderForwardContent(context: RenderContext, content: unknown): Promise<string> {
    if (typeof content === 'string') return (await this.renderSegments(context, toSegments(content))).content;
    if (!content || typeof content !== 'object') return '';
    if (context.forwardObjects.has(content)) return '[嵌套合并转发：循环引用]';
    context.forwardObjects.add(content);
    try {
      if (Array.isArray(content)) {
        if (content.length === 0) return '';
        if (content.some((item) => isForwardMessage(item) || isNode(item))) {
          const lines: string[] = [];
          for (const item of content) {
            if (isForwardMessage(item) || isNode(item)) lines.push(await this.renderForwardMessage(context, item));
            else if (isRecord(item) && typeof item.type === 'string') lines.push((await this.renderSegments(context, [item as unknown as OneBotSegmentLike])).content);
          }
          return lines.filter(Boolean).join('\n');
        }
        return (await this.renderSegments(context, content as OneBotSegmentLike[])).content;
      }
      if (isForwardMessage(content) || isNode(content)) return this.renderForwardMessage(context, content);
      if (isRecord(content) && typeof content.type === 'string') return (await this.renderSegments(context, [content as unknown as OneBotSegmentLike])).content;
      return '';
    } finally {
      context.forwardObjects.delete(content);
    }
  }

  private async renderForwardMessage(context: RenderContext, value: Record<string, unknown>): Promise<string> {
    const data = isNode(value) ? value.data : value;
    const sender = isRecord(value.sender) ? value.sender : undefined;
    const userId = value.user_id ?? data.user_id ?? data.uin ?? sender?.user_id;
    const fallback = sender?.card ?? sender?.nickname ?? data.nickname ?? data.name;
    const name = userId !== undefined
      ? this.memberName(context.groupId, Number(userId), typeof fallback === 'string' ? fallback : undefined)
      : String(fallback ?? '未知成员');
    const content = await this.renderForwardContent(context, messageContent(value));
    return `${name}${userId !== undefined ? `(${String(userId)})` : ''}: ${content || '[空消息]'}`;
  }
}
