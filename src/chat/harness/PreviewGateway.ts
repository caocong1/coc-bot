/** Public data plane: immutable bytes only, one server/origin per preview. No control routes. */
import { createHash } from 'crypto';

export interface PreviewFile { path: string; bytes: Uint8Array }
export function previewPath(value: string): string {
  if (!value || value.length > 400 || value.startsWith('/') || /[\\\x00-\x1f%?#:]/.test(value)
    || value.split('/').some((p) => !p || p === '.' || p === '..' || p.startsWith('.'))) throw new Error('预览路径必须是普通相对路径，不含隐藏文件或路径跳转');
  return value;
}
const MIME: Record<string, string> = { html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', json: 'application/json; charset=utf-8', txt: 'text/plain; charset=utf-8',
  csv: 'text/csv; charset=utf-8', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp',
  gif: 'image/gif', ico: 'image/x-icon', woff: 'font/woff', woff2: 'font/woff2', wasm: 'application/wasm', mp3: 'audio/mpeg', ogg: 'audio/ogg', mp4: 'video/mp4', pdf: 'application/pdf' };
export function startPreviewGateway(files: PreviewFile[], entry: string, expiresAt: number, now = Date.now, tls?: { key: Uint8Array; cert: Uint8Array }, download = false) {
  previewPath(entry);
  const map = new Map<string, { bytes: Uint8Array; etag: string }>();
  let size = 0;
  for (const file of files) {
    previewPath(file.path);
    size += file.bytes.length;
    if (map.has(file.path) || files.length > 64 || file.bytes.length > 20 * 1024 ** 2 || size > 64 * 1024 ** 2) throw new Error('预览文件重复或超限');
    const bytes = Uint8Array.from(file.bytes);
    map.set(file.path, { bytes, etag: createHash('sha256').update(bytes).digest('hex') });
  }
  if (!map.has(entry) || (!download && !entry.endsWith('.html')) || (download && map.size !== 1)) throw new Error('预览缺少 HTML 入口或下载清单不是单个文件');
  let revoked = false;
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, maxRequestBodySize: 0, idleTimeout: 10, tls,
    fetch(req) {
      const headers = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff',
        'x-robots-tag': 'noindex, nofollow, noarchive', 'cross-origin-opener-policy': 'same-origin',
        'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
        'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; connect-src 'self'; worker-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'" };
      if (revoked || now() >= expiresAt) return new Response('Preview expired or revoked', { status: 410, headers });
      if (!['GET', 'HEAD'].includes(req.method)) return new Response('Method not allowed', { status: 405, headers });
      let path: string;
      try {
        path = new URL(req.url).pathname;
        if (path === '/' && entry.includes('/')) return new Response(null, { status: 302, headers: { ...headers, location: '/' + entry.split('/').map(encodeURIComponent).join('/') } });
        path = path === '/' ? entry : previewPath(decodeURIComponent(path.slice(1)));
      }
      catch { return new Response('Not found', { status: 404, headers }); }
      const file = map.get(path);
      if (!file) return new Response('Not found', { status: 404, headers });
      const mime = MIME[path.split('.').at(-1)!.toLowerCase()] || 'application/octet-stream';
      return new Response(req.method === 'HEAD' ? null : file.bytes, { headers: { ...headers, 'content-type': mime, 'content-length': String(file.bytes.length), etag: `"${file.etag}"`,
        ...(download ? { 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(entry.split('/').at(-1)!)}` } : {}) } });
    },
  });
  return { server, size, revoke() { revoked = true; }, stop() { revoked = true; server.stop(true); } };
}
