/** Guest-only Playwright controller. This listener never leaves the task net namespace. */
import { mkdirSync, readFileSync, writeFileSync, realpathSync, unlinkSync, rmdirSync } from 'fs';
import { dirname, resolve } from 'path';
import { randomBytes } from 'crypto';
import { request as httpRequest } from 'http';

const tokenPath = '/home/agent/.browser-token';
const socketPath = '/home/agent/.browser.sock';
const driver = '/opt/browser-runtime/node_modules/playwright-core/index.mjs';

function localRequest(path: string, token: string, body?: string, timeoutMs = 50_000): Promise<{ ok: boolean; text: string }> {
  // The control pipe is local to this net namespace; never send it through the public egress proxy.
  return new Promise((done, reject) => {
    const req = httpRequest({ socketPath, path, method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; if (text.length > 200_000) req.destroy(new Error('browser control response too large')); });
      res.on('end', () => done({ ok: res.statusCode === 200, text }));
      res.on('error', reject);
    });
    req.on('error', reject); req.setTimeout(timeoutMs, () => req.destroy(new Error('browser control timeout')));
    req.end(body);
  });
}

function outputPath(value: unknown, fallback: string): string {
  const target = resolve('/workspace', typeof value === 'string' ? value : fallback);
  if (!target.startsWith('/workspace/')) throw new Error('browser files must stay inside /workspace');
  mkdirSync(dirname(target), { recursive: true });
  const parent = realpathSync(dirname(target));
  if (parent !== '/workspace' && !parent.startsWith('/workspace/')) throw new Error('browser output parent escapes workspace');
  // Existing symlinks must not redirect screenshots/downloads outside the workspace.
  try { if (!realpathSync(target).startsWith('/workspace/')) throw new Error('browser output escapes workspace'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  return target;
}

async function serve() {
  console.error('browser: loading pinned driver');
  const token = readFileSync(tokenPath, 'utf8');
  const { chromium } = await import(driver);
  console.error('browser: launching Chrome with its sandbox enabled');
  const browser = await chromium.launch({ executablePath: '/opt/google/chrome/chrome', headless: true,
    chromiumSandbox: true, proxy: { server: 'http://127.0.0.1:18901', bypass: process.env.BROWSER_PUBLIC_ONLY === '1' ? undefined : '127.0.0.1,localhost,[::1]' },
    args: ['--disable-dev-shm-usage', '--disable-features=WebRtcHideLocalIpsWithMdns'],
    env: { PATH: '/opt:/usr/bin:/bin', HOME: '/home/agent', TMPDIR: '/tmp', LANG: 'C.UTF-8' },
  });
  const context = await browser.newContext({ acceptDownloads: true, viewport: { width: 1280, height: 800 }, serviceWorkers: 'block' });
  console.error('browser: context ready');
  context.setDefaultTimeout(15_000);
  let page = await context.newPage();
  const consoleLines: string[] = [];
  const track = (p: any) => {
    p.on('console', (m: any) => { consoleLines.push(`${m.type()}: ${m.text()}`.slice(0, 2000)); if (consoleLines.length > 60) consoleLines.shift(); });
    p.on('pageerror', (e: Error) => { consoleLines.push(`error: ${e.message}`.slice(0, 2000)); if (consoleLines.length > 60) consoleLines.shift(); });
    p.on('dialog', (d: any) => d.dismiss());
  };
  track(page);
  context.on('page', track);
  let busy = false;
  Bun.serve({ unix: socketPath, maxRequestBodySize: 256 * 1024,
    async fetch(req) {
      if (req.headers.has('origin') || req.headers.get('authorization') !== `Bearer ${token}`) return new Response('unauthorized', { status: 401 });
      if (req.method === 'GET' && new URL(req.url).pathname === '/health') return Response.json({ ready: true, version: browser.version() });
      if (req.method !== 'POST') return new Response('method not allowed', { status: 405 });
      if (busy) return Response.json({ error: 'browser command already running' }, { status: 409 });
      busy = true;
      try {
        const { action, ...a } = await req.json() as Record<string, any>;
        if (page.isClosed()) page = await context.newPage();
        let result: unknown;
        const locator = () => {
          if (typeof a.selector !== 'string' || !a.selector || a.selector.length > 2000) throw new Error('selector is required');
          return page.locator(a.selector);
        };
        if (action === 'open') {
          const url = new URL(a.url);
          if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('only HTTP(S) page URLs are supported');
          const response = await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 30_000 });
          result = { url: page.url(), status: response?.status(), title: await page.title() };
        } else if (action === 'snapshot') result = { url: page.url(), title: await page.title(), tree: (await page.locator('body').ariaSnapshot()).slice(0, 24000) };
        else if (action === 'click') {
          if (a.download) {
            const [download] = await Promise.all([page.waitForEvent('download'), locator().click()]);
            const path = outputPath(a.path, `output/${download.suggestedFilename().replace(/[^\p{L}\p{N}._-]/gu, '_')}`);
            await download.saveAs(path);
            result = { path, failure: await download.failure() };
          } else { await locator().click(); result = { url: page.url() }; }
        } else if (action === 'fill') { await locator().fill(String(a.value ?? '')); result = { filled: true }; }
        else if (action === 'press') { await locator().press(String(a.key)); result = { pressed: true }; }
        else if (action === 'select') result = await locator().selectOption(a.value);
        else if (action === 'wait') { await locator().waitFor({ state: a.state || 'visible' }); result = { ready: true }; }
        else if (action === 'evaluate') { if (typeof a.expression !== 'string') throw new Error('expression required'); result = await page.evaluate(a.expression); }
        else if (action === 'screenshot') { const path = outputPath(a.path, 'output/browser.png'); await page.screenshot({ path, fullPage: a.full_page !== false }); result = { path }; }
        else if (action === 'tabs') result = context.pages().map((p: any, index: number) => ({ index, url: p.url(), active: p === page }));
        else if (action === 'tab') { if (!Number.isSafeInteger(a.index) || !context.pages()[a.index]) throw new Error('invalid tab index'); page = context.pages()[a.index]; result = { url: page.url() }; }
        else if (action === 'console') result = consoleLines;
        else throw new Error('unsupported browser action');
        const json = JSON.stringify({ result });
        if (json.length > 100_000) throw new Error('browser result too large; select a smaller result');
        return new Response(json, { headers: { 'content-type': 'application/json' } });
      } catch (e) { return Response.json({ error: e instanceof Error ? e.message.slice(0, 3000) : 'browser command failed' }, { status: 400 }); }
      finally { busy = false; }
    },
  });
}

async function cli() {
  let token: string;
  try { token = readFileSync(tokenPath, 'utf8'); }
  catch {
    token = randomBytes(32).toString('hex');
    try { writeFileSync(tokenPath, token, { mode: 0o600, flag: 'wx' }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; token = readFileSync(tokenPath, 'utf8'); }
  }
  const health = async () => localRequest('/health', token, undefined, 500).then((r) => r.ok).catch(() => false);
  if (!await health()) {
    let locked = false;
    try { mkdirSync('/tmp/agent-browser-start.lock'); locked = true; } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    if (locked) {
      try {
        // A resumed task has a fresh process/net namespace; its old socket pathname may remain.
        try { unlinkSync(socketPath); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        const log = Bun.file('/home/agent/browser.log');
        const proc = Bun.spawn(['/opt/bun', '/opt/agent-browser.ts', '--serve'], { stdin: 'ignore', stdout: log, stderr: log, env: { PATH: '/opt:/usr/bin:/bin', HOME: '/home/agent', LANG: 'C.UTF-8', BROWSER_PUBLIC_ONLY: process.env.BROWSER_PUBLIC_ONLY || '' } });
        proc.unref();
        const deadline = Date.now() + 15_000;
        while (!await health()) {
          if (proc.exitCode !== null || Date.now() > deadline) throw new Error(`isolated browser could not start (exit ${proc.exitCode}): ${readFileSync('/home/agent/browser.log', 'utf8').slice(-6000)}`);
          await Bun.sleep(150);
        }
      } finally { rmdirSync('/tmp/agent-browser-start.lock'); }
    } else {
      const deadline = Date.now() + 20_000;
      while (!await health()) { if (Date.now() > deadline) throw new Error('another browser startup did not finish; inspect browser.log'); await Bun.sleep(150); }
    }
  }
  const action = process.argv[2] || 'snapshot';
  const args = process.argv[3] ? JSON.parse(process.argv[3]) : {};
  const response = await localRequest('/', token, JSON.stringify({ ...args, action }));
  console.log(response.text);
  if (!response.ok) process.exitCode = 1;
}
if (import.meta.main) {
  try { if (process.argv[2] === '--serve') await serve(); else await cli(); }
  catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
