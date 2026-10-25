/**
 * 图片与表情包
 *
 * - 群里出现过的图片登记为 img-xxxxxxxx（chat_media），可查看、可收藏为表情包
 * - 收藏的表情包落盘到 data/chat/stickers/，id 为 stk-xxxxxxxx
 * - 生成的图片登记为 gen-xxxxxxxx
 * QQ 图片 URL 会过期，收藏时立即下载到本地。
 */

import { createHash, randomBytes } from 'crypto';
import { mkdirSync, writeFileSync } from 'fs';
import { join, resolve } from 'path';
import type { ChatStore } from './ChatStore';
import { ToolInputError } from './mcp/McpHttpServer';
import { assertPublicUrl } from './acp/PermissionPolicy';

const MAX_DOWNLOAD_BYTES = 8 * 1024 * 1024;
const MAX_INLINE_BYTES = 1_500_000;

export interface DownloadedImage {
  data: Uint8Array;
  mimeType: string;
  ext: string;
}

function sniffMime(data: Uint8Array): { mimeType: string; ext: string } | null {
  if (data.length < 12) return null;
  if (data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return { mimeType: 'image/png', ext: 'png' };
  if (data[0] === 0xff && data[1] === 0xd8) return { mimeType: 'image/jpeg', ext: 'jpg' };
  if (data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46) return { mimeType: 'image/gif', ext: 'gif' };
  if (data[0] === 0x52 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x46 && data[8] === 0x57 && data[9] === 0x45 && data[10] === 0x42 && data[11] === 0x50) {
    return { mimeType: 'image/webp', ext: 'webp' };
  }
  return null;
}

export async function downloadImage(url: string, maxBytes = MAX_DOWNLOAD_BYTES): Promise<DownloadedImage> {
  if (!/^https?:\/\//i.test(url)) throw new Error('只支持 http(s) 图片地址');
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000), headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`下载失败 HTTP ${res.status}（QQ 图片链接可能已过期）`);
  const declared = Number(res.headers.get('content-length') ?? 0);
  if (declared > maxBytes) throw new Error(`图片太大（${Math.round(declared / 1024)}KB）`);
  const data = new Uint8Array(await res.arrayBuffer());
  if (data.byteLength > maxBytes) throw new Error(`图片太大（${Math.round(data.byteLength / 1024)}KB）`);
  const sniffed = sniffMime(data);
  if (!sniffed) throw new Error('不是可识别的图片格式');
  return { data, ...sniffed };
}

export function toFileUri(absPath: string): string {
  return `file:///${absPath.replace(/\\/g, '/').replace(/^\//, '')}`;
}

export interface OutboundImage {
  file: string;
  isSticker: boolean;
  stickerId?: string;
}

export class ChatMedia {
  readonly stickerDir: string;

  constructor(private readonly store: ChatStore, dataDir: string) {
    this.stickerDir = resolve(join(dataDir, 'stickers'));
    mkdirSync(this.stickerDir, { recursive: true });
  }

  /** 给模型看图：返回 base64（超过大小上限则报错） */
  async loadForModel(ref: string): Promise<DownloadedImage> {
    const url = this.resolveUrl(ref);
    if (url.startsWith('file:///')) {
      const path = url.slice('file:///'.length);
      const data = new Uint8Array(await Bun.file(/^[a-zA-Z]:/.test(path) ? path : `/${path}`).arrayBuffer());
      const sniffed = sniffMime(data);
      if (!sniffed) throw new Error('不是可识别的图片格式');
      return { data, ...sniffed };
    }
    return downloadImage(url, MAX_INLINE_BYTES);
  }

  /** 把群里出现过的图片收藏为表情包 */
  async saveSticker(input: { ref: string; description: string; tags: string; groupId: number; userId: number | null }): Promise<string> {
    const media = this.store.getMedia(input.ref);
    if (!media) throw new ToolInputError(`找不到图片 ${input.ref}`);
    if (!media.url) throw new ToolInputError(`${input.ref} 没有可下载的地址`);
    const image = await downloadImage(media.url);
    const id = `stk-${createHash('sha1').update(image.data).digest('hex').slice(0, 8)}`;
    if (this.store.getSticker(id)) return id;
    const filePath = join(this.stickerDir, `${id}.${image.ext}`);
    writeFileSync(filePath, image.data);
    this.store.addSticker({
      id,
      filePath,
      description: input.description.slice(0, 200),
      tags: input.tags.slice(0, 200),
      sourceGroupId: input.groupId,
      sourceUserId: input.userId,
    });
    return id;
  }

  registerGenerated(groupId: number, url: string, prompt: string): string {
    const ref = `gen-${randomBytes(4).toString('hex')}`;
    this.store.addMedia({ ref, groupId, messageId: null, url, file: '', isSticker: false, summary: prompt.slice(0, 200) });
    return ref;
  }

  /** 解析 send_message 的 image 参数（网址必须是公网 https：NapCat 会自己去下载它） */
  async resolveForSend(image: string): Promise<OutboundImage> {
    const value = image.trim();
    if (value.startsWith('stk-')) {
      const sticker = this.store.getSticker(value);
      if (!sticker) throw new ToolInputError(`没有这个表情包 ${value}，先用 search_stickers 找`);
      return { file: toFileUri(sticker.filePath), isSticker: true, stickerId: sticker.id };
    }
    if (value.startsWith('img-') || value.startsWith('gen-')) {
      const media = this.store.getMedia(value);
      if (!media?.url) throw new ToolInputError(`找不到图片 ${value}`);
      return { file: media.url, isSticker: media.isSticker };
    }
    if (/^https?:\/\//i.test(value)) {
      try {
        await assertPublicUrl(value);
      } catch (err) {
        throw new ToolInputError(`图片地址不可用：${err instanceof Error ? err.message : err}`);
      }
      return { file: value, isSticker: false };
    }
    throw new ToolInputError('image 必须是 https 图片地址、img-xxx、gen-xxx 或 stk-xxx');
  }

  private resolveUrl(ref: string): string {
    if (ref.startsWith('stk-')) {
      const sticker = this.store.getSticker(ref);
      if (!sticker) throw new ToolInputError(`没有这个表情包 ${ref}`);
      return toFileUri(sticker.filePath);
    }
    // 只接受登记过的引用；任意网址交给 agent 自己的联网工具（受 devin 的网络规则约束），bot 不代为抓取
    if (!/^(img|gen)-[0-9a-f]{6,}$/.test(ref)) throw new ToolInputError('image_ref 必须是 img-xxx / gen-xxx / stk-xxx');
    const media = this.store.getMedia(ref);
    if (!media?.url) throw new ToolInputError(`找不到图片 ${ref}`);
    return media.url;
  }
}
