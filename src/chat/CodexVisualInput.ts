/** Actual consultation attachments, with transport bounds; no image-meaning judgment here. */
import type { AcpContentBlock } from './acp/AcpClient';

export const MAX_CODEX_IMAGE_REFS = 4;
export const MAX_CODEX_VISUAL_IMAGES = 20;
export const MAX_CODEX_VISUAL_BLOCKS = MAX_CODEX_VISUAL_IMAGES * 3;
export const MAX_CODEX_VISUAL_BYTES = 8 * 1024 ** 2;
export const MAX_CODEX_VISUAL_TEXT_CHARS = 20_000;
export const MAX_CODEX_BROKER_BODY_BYTES = 12 * 1024 ** 2;
const MAX_VIEW_BYTES = 768 * 1024;
const IMAGE_EXTENSIONS: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };

export function codexImageExtension(mimeType: string): string {
  if (!Object.hasOwn(IMAGE_EXTENSIONS, mimeType)) throw new Error('Codex 图片 MIME 无效');
  const extension = IMAGE_EXTENSIONS[mimeType];
  if (!extension) throw new Error('Codex 图片 MIME 无效');
  return extension;
}

/** Clone and verify every byte-bearing block before queueing, network transfer or a worker spawn. */
export function validateCodexVisualInput(value: unknown): AcpContentBlock[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_CODEX_VISUAL_BLOCKS) throw new Error('Codex 图片资料块超限或无效');
  let imageCount = 0, bytes = 0, textChars = 0;
  const blocks: AcpContentBlock[] = [];
  for (const block of value) {
    if (!block || typeof block !== 'object' || Array.isArray(block)) throw new Error('Codex 图片资料块无效');
    if (block.type === 'text') {
      if (typeof block.text !== 'string' || (textChars += block.text.length) > MAX_CODEX_VISUAL_TEXT_CHARS
        || Object.keys(block).some((key) => !['type', 'text'].includes(key))) throw new Error('Codex 图片标签超限或无效');
      blocks.push({ type: 'text', text: block.text });
      continue;
    }
    if (block.type !== 'image' || typeof block.mimeType !== 'string' || typeof block.data !== 'string'
      || Object.keys(block).some((key) => !['type', 'data', 'mimeType'].includes(key))
      || ++imageCount > MAX_CODEX_VISUAL_IMAGES) throw new Error('Codex 图片资料块无效或视图过多');
    codexImageExtension(block.mimeType);
    if (!block.data.length || block.data.length > Math.ceil(MAX_VIEW_BYTES / 3) * 4
      || !/^[A-Za-z0-9+/]*={0,2}$/.test(block.data)) throw new Error('Codex 图片编码无效或单视图超限');
    const data = Buffer.from(block.data, 'base64');
    if (!data.length || data.length > MAX_VIEW_BYTES || data.toString('base64') !== block.data
      || (bytes += data.length) > MAX_CODEX_VISUAL_BYTES) throw new Error('Codex 图片累计超过 8MiB 或编码无效');
    const mime = data.length >= 12 && (data.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' ? 'image/png'
      : data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff ? 'image/jpeg'
      : ['GIF87a', 'GIF89a'].includes(data.subarray(0, 6).toString('ascii')) ? 'image/gif'
      : data.subarray(0, 4).toString('ascii') === 'RIFF' && data.subarray(8, 12).toString('ascii') === 'WEBP' ? 'image/webp' : undefined);
    if (mime !== block.mimeType) throw new Error('Codex 图片字节与 MIME 不符');
    blocks.push({ type: 'image', data: block.data, mimeType: block.mimeType });
  }
  if (blocks.length && !imageCount) throw new Error('Codex 图片资料中没有实际图片');
  return blocks;
}
