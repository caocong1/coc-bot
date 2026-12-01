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
import type { NapCatActionClient } from '../adapters/napcat/NapCatActionClient';
import { ChatVideo, type VideoViewInput, type VideoView } from './ChatVideo';
import type { VideoTranscriber } from './ChatTranscription';
import { MessageRenderer } from './MessageRenderer';
import { MAX_IMAGE_SOURCE_BYTES, prepareImageForModel, validateImageViewOptions, type ImageViewOptions, type PreparedImage } from './ChatImage';
import { ChatImageAuthenticity, type ImageAuthenticityResult } from './ChatImageAuthenticity';
import type { ImageAuthenticityDomain } from './ImageAuthenticityModel';

/** Sticker storage downloads keep their original-file cap; recognition uses separate source/view limits. */
export const MAX_IMAGE_BYTES = 10 * 1024 ** 2;

class ImageHttpError extends Error {
  constructor(readonly status: number) {
    super(`下载失败 HTTP ${status}（QQ 图片链接可能已过期）`);
  }
}

export interface DownloadedImage {
  data: Uint8Array;
  mimeType: string;
  ext: string;
}

export interface DownloadedWebImage extends DownloadedImage {
  /** 实际读取的最终地址；候选图片仍不自动证明与群图同源。 */
  url: string;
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

async function readImageResponse(res: Response, maxBytes: number): Promise<DownloadedImage> {
  const declared = Number(res.headers.get('content-length') ?? 0);
  if (declared > maxBytes) { await res.body?.cancel(); throw new Error(`图片太大（上限 ${maxBytes / 1024 ** 2} MiB）`); }
  if (!res.body) throw new Error('图片下载响应为空');
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new Error(`图片太大（上限 ${maxBytes / 1024 ** 2} MiB）`);
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  const data = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { data.set(chunk, offset); offset += chunk.byteLength; }
  const sniffed = sniffMime(data);
  if (!sniffed) throw new Error('不是可识别的图片格式');
  return { data, ...sniffed };
}

export async function downloadImage(url: string, maxBytes = MAX_IMAGE_BYTES, signal?: AbortSignal): Promise<DownloadedImage> {
  if (!/^https?:\/\//i.test(url)) throw new Error('只支持 http(s) 图片地址');
  const res = await fetch(url, { signal: AbortSignal.any([AbortSignal.timeout(15_000), ...(signal ? [signal] : [])]), headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!res.ok) { await res.body?.cancel(); throw new ImageHttpError(res.status); }
  return readImageResponse(res, maxBytes);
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
  private readonly video: ChatVideo;
  private readonly authenticity: ChatImageAuthenticity;

  constructor(private readonly store: ChatStore, dataDir: string, private readonly napcat?: Pick<NapCatActionClient, 'callAction'>, transcriber?: VideoTranscriber) {
    this.stickerDir = resolve(join(dataDir, 'stickers'));
    mkdirSync(this.stickerDir, { recursive: true });
    this.video = new ChatVideo(store, resolve(dataDir), napcat, transcriber);
    this.authenticity = new ChatImageAuthenticity(dataDir);
  }

  loadVideoForModel(groupId: number, input: VideoViewInput, signal?: AbortSignal): Promise<VideoView> {
    return this.video.loadForModel(groupId, input, signal);
  }

  /** 只读公开候选图，供与群图实际对比；不上传原图，也不登记为群图片或自动外发。 */
  async loadWebForModel(rawUrl: string, signal?: AbortSignal, options: ImageViewOptions = {}): Promise<DownloadedWebImage & PreparedImage> {
    validateImageViewOptions(options);
    const timeout = AbortSignal.any([AbortSignal.timeout(15_000), ...(signal ? [signal] : [])]);
    let target = rawUrl;
    for (let redirects = 0; redirects <= 3; redirects++) {
      timeout.throwIfAborted();
      const url = await assertPublicUrl(target);
      if (url.port && url.port !== '443') throw new ToolInputError('公开图片只支持 HTTPS 的 443 端口');
      timeout.throwIfAborted();
      const response = await fetch(url, { redirect: 'manual', signal: timeout, headers: { 'User-Agent': 'Mozilla/5.0' } });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        await response.body?.cancel();
        const location = response.headers.get('location');
        if (!location) throw new Error('图片下载重定向缺少地址');
        target = new URL(location, url).href;
        continue;
      }
      if (!response.ok) { await response.body?.cancel(); throw new Error(`公开图片下载失败 HTTP ${response.status}`); }
      const image = await readImageResponse(response, MAX_IMAGE_SOURCE_BYTES);
      timeout.throwIfAborted();
      return { ...await prepareImageForModel(image, options, signal), url: url.href };
    }
    throw new Error('图片下载重定向次数过多');
  }

  /** 给模型提供有界预览/重叠分块；原地址和收藏文件不被修改。 */
  async loadForModel(ref: string, options: ImageViewOptions = {}, signal?: AbortSignal): Promise<PreparedImage> {
    validateImageViewOptions(options);
    signal?.throwIfAborted();
    return prepareImageForModel(await this.loadOriginal(ref, signal), options, signal);
  }

  /** Keep original bytes and provenance separate from model previews; authorize before any read. */
  inspectAuthenticity(groupId: number, ref: string, signal?: AbortSignal, domain: ImageAuthenticityDomain = 'general'): Promise<ImageAuthenticityResult> {
    if (!/^(?:img|stk|gen)-[0-9a-f]{6,64}$/.test(ref)) throw new ToolInputError('图片鉴别只接受本群登记的图片引用');
    const owner = ref.startsWith('stk-') ? this.store.getSticker(ref)?.sourceGroupId : this.store.getMedia(ref)?.groupId;
    if (owner !== groupId) throw new ToolInputError('只能鉴别本群登记或本群来源的图片');
    return this.authenticity.inspect(() => this.loadOriginal(ref, signal), signal, domain);
  }

  private async loadOriginal(ref: string, signal?: AbortSignal): Promise<DownloadedImage> {
    const url = this.resolveUrl(ref);
    if (url.startsWith('file:///')) {
      const path = url.slice('file:///'.length);
      const file = Bun.file(/^[a-zA-Z]:/.test(path) ? path : `/${path}`);
      if (file.size > MAX_IMAGE_SOURCE_BYTES) throw new Error('图片超过 30 MiB 原图读取上限');
      return readImageResponse(new Response(file.stream()), MAX_IMAGE_SOURCE_BYTES);
    }
    try { return await downloadImage(url, MAX_IMAGE_SOURCE_BYTES, signal); }
    catch (error) {
      const media = this.store.getMedia(ref);
      if (!(error instanceof ImageHttpError) || ![400, 401, 403, 404, 410].includes(error.status)
        || !this.napcat || !media?.messageId || !media.file || !ref.startsWith('img-')) throw error;
      // 只从本群已保存的原消息刷新；沿用渲染器展开所有嵌套转发并核对稳定图片引用。
      if (!this.store.findMessage(media.groupId, media.messageId)) throw new Error('找不到本群图片原消息，不能刷新链接');
      const fresh = await this.napcat.callAction<{ group_id?: number | string; message?: unknown }>('get_msg', { message_id: media.messageId });
      signal?.throwIfAborted();
      if (Number(fresh?.group_id) !== media.groupId) throw new Error('NapCat 返回的图片原消息不属于本群');
      await new MessageRenderer(this.store, () => undefined, this.napcat).render(media.groupId, media.messageId, fresh.message);
      const refreshed = this.store.getMedia(ref);
      if (!refreshed?.url || refreshed.url === url) throw new Error('原消息没有这张图片的可用新链接（可能已撤回或过期）');
      return downloadImage(refreshed.url, MAX_IMAGE_SOURCE_BYTES, signal);
    }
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
