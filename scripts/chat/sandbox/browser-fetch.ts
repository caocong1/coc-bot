/** Read one public page inside a fresh isolated worker. No model or host credentials. */
export {};
const url = new URL(Bun.argv[2] || '');
if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || (url.port && !['80', '443'].includes(url.port))) {
  throw new Error('only public HTTP(S) URLs on ports 80/443 are supported');
}
async function command(action: string, args = {}) {
  const proc = Bun.spawn(['/opt/bun', '/opt/agent-browser.ts', action, JSON.stringify(args)], {
    stdout: 'pipe', stderr: 'pipe',
    env: { PATH: '/opt:/usr/bin:/bin', HOME: '/home/agent', LANG: 'C.UTF-8', BROWSER_PUBLIC_ONLY: '1' },
  });
  const [text, error, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(text + error);
  return JSON.parse(text).result;
}
let opened: { url?: string; status?: number; title?: string } = {};
let loadWarning = '';
try {
  opened = await command('open', { url: url.href });
} catch (error) {
  if (!String(error).includes('Timeout')) throw error;
  loadWarning = '页面完整加载超时，以下内容是超时后实际读取到的 DOM，可能仍不完整';
}
await Bun.sleep(1500);
const snapshot = await command('snapshot');
if (!snapshot.tree?.trim()) throw new Error(loadWarning || '页面没有可读正文');
// An accessibility tree carries image labels, but not their sendable src URLs.
// Extract observed DOM metadata as candidates; it does not verify the image contents.
const images = await command('evaluate', { expression: `(() => {
  const images = [], seen = new Set();
  const add = (raw, alt, sourceUrl, kind) => {
    if (typeof raw !== 'string' || !raw || images.length >= 12) return;
    try {
      const url = new URL(raw, location.href);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password
        || (url.port && !['80', '443'].includes(url.port)) || /\\.svg$/i.test(url.pathname)
        || url.href.length > 2048 || seen.has(url.href)) return;
      let source;
      try { const page = new URL(sourceUrl || location.href, location.href);
        if (['http:', 'https:'].includes(page.protocol) && !page.username && !page.password && page.href.length <= 2048) source = page.href;
      } catch {}
      seen.add(url.href); images.push({ url: url.href, alt: String(alt || '').slice(0, 200), sourceUrl: source, kind });
    } catch {}
  };
  // Bing exposes original-image and source-page URLs as JSON on result anchors.
  for (const link of document.querySelectorAll('a[m]')) {
    try { const data = JSON.parse(link.getAttribute('m'));
      add(data.murl, data.t || link.querySelector('img')?.alt, data.purl, 'original');
    } catch {}
  }
  for (const meta of document.querySelectorAll('meta[property="og:image"],meta[name="twitter:image"]'))
    add(meta.content, document.title, location.href, 'page');
  for (const image of document.images) {
    if (image.naturalWidth < 80 || image.naturalHeight < 80) continue;
    if (image.closest('button,nav,header,[role="button"],[role="navigation"],[role="banner"]')) continue;
    add(image.currentSrc || image.src, image.alt, image.closest('a')?.href, 'preview');
  }
  return images;
})()` });
console.log(JSON.stringify({ ...opened, url: snapshot.url, title: snapshot.title, ...(loadWarning ? { warning: loadWarning } : {}), tree: snapshot.tree, images }));
