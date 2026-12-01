/** Actual, bounded image upload. Provider candidates never establish provenance or conversational intent. */
import { createHash } from 'crypto';
import type { PreparedImage } from './ChatImage';
import type { PublicPage } from './harness/TaskTypes';
import { portOpen } from './ProxyUtil';

const UPLOAD_URL = new URL('https://yandex.ru/images/search');
UPLOAD_URL.searchParams.set('rpt', 'imageview');
UPLOAD_URL.searchParams.set('format', 'json');
UPLOAD_URL.searchParams.set('request', JSON.stringify({ blocks: [{ block: 'b-page_type_search-by-image__link' }] }));
const MAX_UPLOAD = 768 * 1024;
const MAX_UPLOAD_RESPONSE = 256 * 1024;
let active = 0;

export interface ReverseImageSearchResult {
  provider: 'yandex';
  status: 'candidate_page' | 'unavailable';
  input: { imageRef: string; sourceSha256?: string; uploadSha256: string; bytes: number;
    region?: { left: number; top: number; width: number; height: number }; firstFrameOnly?: boolean };
  searchUrl?: string;
  page?: PublicPage;
  reason?: string;
  note: string;
}

async function boundedJson(response: Response): Promise<unknown> {
  if (Number(response.headers.get('content-length') ?? 0) > MAX_UPLOAD_RESPONSE) {
    await response.body?.cancel(); throw new Error('搜图上传响应超限');
  }
  if (!response.body) throw new Error('搜图上传响应为空');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if ((size += value.byteLength) > MAX_UPLOAD_RESPONSE) throw new Error('搜图上传响应超限');
      chunks.push(value);
    }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { throw new Error('搜图服务未返回上传凭据，可能不可用或要求验证码'); }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

export async function reverseImageSearch(imageRef: string, image: PreparedImage,
  readPage: (url: string, signal?: AbortSignal) => Promise<PublicPage>,
  options: { proxy?: string | null; signal?: AbortSignal } = {}): Promise<ReverseImageSearchResult> {
  const signal = AbortSignal.any([AbortSignal.timeout(95_000), ...(options.signal ? [options.signal] : [])]);
  signal.throwIfAborted();
  if (!image.data.byteLength || image.data.byteLength > MAX_UPLOAD) throw new Error('搜图只接受有界图片预览/局部');
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(image.mimeType)) throw new Error('搜图图片格式不支持');
  const base: ReverseImageSearchResult = { provider: 'yandex', status: 'unavailable', input: {
    imageRef, sourceSha256: image.preparation?.sourceSha256, uploadSha256: createHash('sha256').update(image.data).digest('hex'),
    bytes: image.data.byteLength, region: image.views?.[0]?.region, firstFrameOnly: image.preparation?.firstFrameOnly,
  }, note: '仅实际上传的这张预览/局部参与反向搜图；返回的是未核对候选，不是同图、出处、事实或发图用意的证明。需实际比较候选画面、读取来源正文并结合本群上下文；仍不明就不发可选点评。' };
  if (active >= 2) return { ...base, reason: '搜图服务忙，本次未上传' };
  active++;
  try {
    const form = new FormData();
    form.set('upfile', new Blob([new Uint8Array(image.data)], { type: image.mimeType }), `image.${image.ext}`);
    const proxy = options.proxy && await portOpen(options.proxy) ? options.proxy : undefined;
    signal.throwIfAborted();
    const response = await fetch(UPLOAD_URL, { method: 'POST', body: form, proxy, redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]), headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (!response.ok) { await response.body?.cancel(); throw new Error(`搜图上传失败 HTTP ${response.status}`); }
    const data = await boundedJson(response) as { blocks?: Array<{ name?: { block?: string }; params?: { cbirId?: unknown } }> };
    const id = data?.blocks?.find(b => b.name?.block === 'b-page_type_search-by-image__link')?.params?.cbirId;
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,40}\/[a-zA-Z0-9_-]{1,180}$/.test(id)) throw new Error('搜图服务没有有效的图像上传凭据');
    const resultUrl = new URL('https://yandex.ru/images/search');
    resultUrl.searchParams.set('rpt', 'imageview'); resultUrl.searchParams.set('cbir_id', id);
    base.searchUrl = resultUrl.href;
    signal.throwIfAborted();
    const page = await readPage(resultUrl.href, signal);
    signal.throwIfAborted();
    const actual = new URL(page.url);
    // The result must still be this uploaded-image search, never an auth/challenge/keyword redirect.
    if (actual.protocol !== 'https:' || actual.hostname !== 'yandex.ru' || actual.pathname !== '/images/search'
      || actual.searchParams.get('cbir_id') !== id || (page.status !== undefined && page.status !== 200) || !page.tree.trim()) {
      throw new Error('搜图结果不可读取或进入验证页面；未取得可用候选');
    }
    const images = page.images?.filter(candidate => {
      const url = new URL(candidate.url);
      // Yandex also renders the uploaded image itself: it is not an independent match.
      return !(url.hostname === 'avatars.mds.yandex.net' && url.pathname.startsWith('/get-images-cbir/'));
    });
    return { ...base, status: 'candidate_page', page: { ...page, images } };
  } catch (error) {
    options.signal?.throwIfAborted();
    return { ...base, reason: signal.aborted ? '搜图超时；没有完成来源核对' : error instanceof Error ? error.message : '搜图失败；含义仍未知' };
  } finally { active--; }
}
