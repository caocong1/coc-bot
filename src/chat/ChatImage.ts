/** Bounded local image preparation. Geometry is mechanical; the agent decides which details matter. */
import sharp, { type Sharp } from 'sharp';
import { createHash } from 'crypto';
import { ToolInputError, type McpContent } from './mcp/McpHttpServer';

export const MAX_IMAGE_SOURCE_BYTES = 30 * 1024 ** 2;
export const MAX_IMAGE_PIXELS = 60_000_000;
export const MAX_IMAGE_VIEW_BYTES = 768 * 1024;
const MAX_EDGE = 32_768;
const OVERVIEW_EDGE = 2048;
const TILE_EDGE = 1600;
const TILE_OVERLAP = 128;
const TILES_PER_PAGE = 4;

export interface ImageBytes { data: Uint8Array; mimeType: string; ext: string }
export interface ImageRegion { left: number; top: number; width: number; height: number }
export interface ImageViewOptions {
  mode?: 'auto' | 'overview' | 'tiles';
  tileStart?: number;
  region?: ImageRegion;
  /** Host-only budget for a gallery; not a tool argument. */
  maxViewBytes?: number;
  /** Host-only: re-encode before third-party search so EXIF and other metadata are not uploaded. */
  stripMetadata?: boolean;
}
export interface ImageView extends ImageBytes {
  kind: 'overview' | 'tile' | 'crop';
  width: number; height: number;
  region: ImageRegion;
  tileIndex?: number;
}
export interface PreparedImage extends ImageBytes {
  views?: ImageView[];
  preparation?: {
    sourceWidth: number; sourceHeight: number; sourceBytes: number; sourceSha256: string;
    totalTiles: number; nextTile: number | null; firstFrameOnly: boolean;
  };
}

export function validateImageViewOptions(options: ImageViewOptions): void {
  if (options.mode !== undefined && !['auto', 'overview', 'tiles'].includes(options.mode)) throw new ToolInputError('mode 必须是 auto / overview / tiles');
  if (options.tileStart !== undefined && (!Number.isSafeInteger(options.tileStart) || options.tileStart < 0)) throw new ToolInputError('tile_start 必须是非负整数');
  if (options.tileStart !== undefined && options.mode !== 'tiles') throw new ToolInputError('tile_start 仅用于 mode=tiles');
  if (options.region) {
    if (options.mode === 'tiles' || options.tileStart !== undefined) throw new ToolInputError('region 与分块翻页不能同时提供');
    for (const key of ['left', 'top', 'width', 'height'] as const) {
      const value = options.region[key];
      if (!Number.isSafeInteger(value) || value < (key === 'left' || key === 'top' ? 0 : 1)) throw new ToolInputError('region 必须包含整数 left/top/width/height，位置非负、宽高大于0');
    }
  }
  if (options.maxViewBytes !== undefined && (!Number.isSafeInteger(options.maxViewBytes) || options.maxViewBytes < 64 * 1024 || options.maxViewBytes > MAX_IMAGE_VIEW_BYTES)) {
    throw new ToolInputError('内部图片预算超出允许范围');
  }
}

function offsets(length: number): number[] {
  if (length <= TILE_EDGE) return [0];
  const count = Math.ceil((length - TILE_EDGE) / (TILE_EDGE - TILE_OVERLAP)) + 1;
  return Array.from({ length: count }, (_, index) => Math.round(index * (length - TILE_EDGE) / (count - 1)));
}

/** Row-major, overlapping crops in the EXIF-corrected source coordinate system. */
function tiles(width: number, height: number): ImageRegion[] {
  return offsets(height).flatMap((top) => offsets(width).map((left) => ({ left, top, width: Math.min(width, TILE_EDGE), height: Math.min(height, TILE_EDGE) })));
}

let active = 0;
const waiters: Array<{ accept(): void; reject(reason: unknown): void }> = [];
async function withImageSlot<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  if (active < 2) active++;
  else {
    if (waiters.length >= 8) throw new Error('图片处理繁忙，请稍后重试');
    await new Promise<void>((accept, reject) => {
      const waiter = { accept() { signal.removeEventListener('abort', abort); accept(); }, reject };
      const abort = () => { const index = waiters.indexOf(waiter); if (index >= 0) waiters.splice(index, 1); reject(signal.reason); };
      waiters.push(waiter); signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    });
  }
  try { signal.throwIfAborted(); return await run(); }
  finally { const next = waiters.shift(); if (next) next.accept(); else active--; }
}

function input(image: ImageBytes): Sharp {
  return sharp(image.data, { limitInputPixels: MAX_IMAGE_PIXELS, sequentialRead: true, failOn: 'warning', animated: false }).timeout({ seconds: 8 });
}

async function encodeView(image: ImageBytes, region: ImageRegion, kind: ImageView['kind'], maxEdge: number,
  maxBytes: number, signal: AbortSignal, tileIndex?: number): Promise<ImageView> {
  const base = () => input(image).autoOrient().extract(region);
  // Try lossless first: flat backgrounds and small text often fit without any quality loss.
  const png = await base().resize({ width: maxEdge, height: maxEdge, fit: 'inside', withoutEnlargement: true }).png({ compressionLevel: 6 }).toBuffer({ resolveWithObject: true });
  signal.throwIfAborted();
  if (png.data.length <= maxBytes) return { kind, region, tileIndex, width: png.info.width, height: png.info.height, data: png.data, mimeType: 'image/png', ext: 'png' };
  // Preserve alpha and avoid colour subsampling of fine text; each attempt starts from the source.
  for (const [edge, quality] of [[maxEdge, 88], [maxEdge, 76], [Math.min(maxEdge, 1536), 76], [Math.min(maxEdge, 1024), 70],
    [Math.min(maxEdge, 768), 65], [Math.min(maxEdge, 512), 65], [Math.min(maxEdge, 256), 60]]) {
    signal.throwIfAborted();
    const encoded = await base().resize({ width: edge, height: edge, fit: 'inside', withoutEnlargement: true }).webp({ quality, effort: 3, smartSubsample: true }).toBuffer({ resolveWithObject: true });
    signal.throwIfAborted();
    if (encoded.data.length <= maxBytes) return { kind, region, tileIndex, width: encoded.info.width, height: encoded.info.height, data: encoded.data, mimeType: 'image/webp', ext: 'webp' };
  }
  throw new Error('图片压缩后仍超过本次传输预算，请指定更小的 region');
}

export async function prepareImageForModel(image: ImageBytes, options: ImageViewOptions = {}, parent?: AbortSignal): Promise<PreparedImage> {
  validateImageViewOptions(options);
  if (image.data.byteLength > MAX_IMAGE_SOURCE_BYTES) throw new Error('图片超过 30 MiB 原图读取上限');
  const signal = AbortSignal.any([AbortSignal.timeout(30_000), ...(parent ? [parent] : [])]);
  return withImageSlot(signal, async () => {
    const metadata = await input(image).metadata();
    signal.throwIfAborted();
    if (!['jpeg', 'png', 'webp', 'gif'].includes(metadata.format ?? '')) throw new Error('不是可识别的图片格式');
    const oriented = metadata.autoOrient;
    const width = oriented.width, height = oriented.height;
    if (!width || !height || width > MAX_EDGE || height > MAX_EDGE || width * height > MAX_IMAGE_PIXELS) throw new Error('图片像素尺寸超限（最多6000万像素，单边32768像素）');
    const allTiles = tiles(width, height);
    const full = { left: 0, top: 0, width, height };
    const budget = options.maxViewBytes ?? MAX_IMAGE_VIEW_BYTES;
    const mode = options.mode ?? 'auto';
    const views: ImageView[] = [];
    let nextTile: number | null = allTiles.length > 1 ? 0 : null;
    if (options.region) {
      const region = options.region;
      if (region.left + region.width > width || region.top + region.height > height) throw new ToolInputError(`region 超出原图 ${width}×${height} 的范围`);
      views.push(await encodeView(image, region, 'crop', OVERVIEW_EDGE, budget, signal));
    } else {
      const firstFrameOnly = (metadata.pages ?? 1) > 1;
      if (!options.stripMetadata && Math.max(width, height) <= OVERVIEW_EDGE && image.data.byteLength <= budget && (metadata.orientation ?? 1) === 1 && !firstFrameOnly) {
        views.push({ ...image, kind: 'overview', width, height, region: full });
      } else views.push(await encodeView(image, full, 'overview', OVERVIEW_EDGE, budget, signal));
      const needsTiles = mode === 'tiles' || mode === 'auto' && Math.max(width, height) > OVERVIEW_EDGE && Math.max(width / height, height / width) >= 2.5;
      if (needsTiles) {
        const start = options.tileStart ?? 0;
        if (start >= allTiles.length) throw new ToolInputError(`tile_start 超出范围，当前共有 ${allTiles.length} 块，从0开始`);
        for (let index = start; index < Math.min(start + TILES_PER_PAGE, allTiles.length); index++) {
          views.push(await encodeView(image, allTiles[index], 'tile', TILE_EDGE, budget, signal, index));
        }
        nextTile = start + TILES_PER_PAGE < allTiles.length ? start + TILES_PER_PAGE : null;
      }
    }
    signal.throwIfAborted();
    return { data: views[0].data, mimeType: views[0].mimeType, ext: views[0].ext, views, preparation: {
      sourceWidth: width, sourceHeight: height, sourceBytes: image.data.byteLength, sourceSha256: createHash('sha256').update(image.data).digest('hex'),
      totalTiles: allTiles.length, nextTile, firstFrameOnly: (metadata.pages ?? 1) > 1,
    } };
  });
}

/** Labels travel with every actual view, including into independent reply review. */
export function modelImageContent(image: PreparedImage, label: string): McpContent[] {
  if (!image.views?.length || !image.preparation) return [{ type: 'text', text: label }, { type: 'image', data: Buffer.from(image.data).toString('base64'), mimeType: image.mimeType }];
  const { preparation } = image;
  const content: McpContent[] = [{ type: 'text', text: label + '\n' + JSON.stringify({ ...preparation,
    note: '这些是同一原图的预览/局部，不是多张原图。坐标基于纠正方向后的原图像素；预览可能看不清小字，可用 view_image(mode=tiles,tile_start=nextTile) 继续，或用 region 指定局部。未提供的局部不算看过；分块有重叠，不要重复计数。',
  }) }];
  for (const view of image.views) content.push({ type: 'text', text: label + ' ' + JSON.stringify({ kind: view.kind, tileIndex: view.tileIndex, region: view.region, width: view.width, height: view.height }) },
    { type: 'image', data: Buffer.from(view.data).toString('base64'), mimeType: view.mimeType });
  return content;
}
