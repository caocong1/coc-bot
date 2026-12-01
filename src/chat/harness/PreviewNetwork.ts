import { portOpen } from '../ProxyUtil';
import { resolve } from 'path';
let selected: Promise<string | undefined> | null = null;
async function selectProxy(): Promise<string | undefined> {
  const raw = process.env.CHAT_PREVIEW_PROXY?.trim() || process.env.CHAT_AGENT_PROXY?.trim() || 'http://127.0.0.1:7897';
  if (raw === 'off') return undefined;
  const url = new URL(raw);
  if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('CHAT_PREVIEW_PROXY 只接受无凭据的本机 HTTP 代理或 off');
  if (await portOpen(raw)) return url.origin;
  if (process.env.CHAT_PREVIEW_PROXY) throw new Error('公共预览验收的本机代理不可用');
  return undefined;
}
export const publicPreviewProxy = () => selected ??= selectProxy();
export async function fetchPublicPreview(url: string, timeoutMs = 5000, method: 'GET' | 'POST' = 'GET'): Promise<Response> {
  const target = new URL(url);
  if (target.protocol !== 'https:' || !/^[a-z0-9-]+\.trycloudflare\.com$/.test(target.hostname) || target.port || target.username || target.password) throw new Error('预览验收只连接经过校验的临时公开域名');
  const proxy = await (selected ??= selectProxy());
  if (process.platform === 'win32') {
    // Native curl avoids the Windows Bun HTTPS-over-HTTP-proxy transport failure observed in live checks.
    // No shell, redirects, arbitrary URLs or bot credentials; collect only a bounded response body/status.
    const command = resolve(process.env.SystemRoot || 'C:/Windows', 'System32/curl.exe');
    const args = ['-q', '--silent', '--show-error', '--proto', '=https', '--request', method, '--max-time', String(Math.max(1, Math.ceil(timeoutMs / 1000))),
      '--max-filesize', String(20 * 1024 ** 2), '--write-out', '\n%{http_code}', ...(proxy ? ['--proxy', proxy] : ['--noproxy', '*']), '--url', url];
    const proc = Bun.spawn([command, ...args], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
      env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, PATH: process.env.PATH, TEMP: process.env.TEMP } });
    let size = 0; const chunks: Uint8Array[] = [];
    const timer = setTimeout(() => proc.kill(), timeoutMs + 1000);
    try {
      const read = (async () => { for await (const chunk of proc.stdout) { size += chunk.length; if (size > 20 * 1024 ** 2 + 10) { proc.kill(); throw new Error('公开入口验收响应超限'); } chunks.push(chunk); } })();
      let error = '';
      const errors = (async () => { for await (const chunk of proc.stderr) error = (error + Buffer.from(chunk).toString('utf8')).slice(-500); })();
      await Promise.all([read, errors]);
      if (await proc.exited !== 0) throw new Error(error || '公网入口传输失败');
      const output = Buffer.concat(chunks); const code = Number(output.subarray(-3).toString());
      if (!Number.isInteger(code) || code < 200 || code > 599 || output.at(-4) !== 10) throw new Error('公开入口状态协议错误');
      return new Response(new Uint8Array(output.subarray(0, -4)), { status: code });
    } finally { clearTimeout(timer); if (proc.exitCode === null) proc.kill(); }
  }
  return fetch(url, { method, redirect: 'error', proxy, signal: AbortSignal.timeout(timeoutMs) });
}
