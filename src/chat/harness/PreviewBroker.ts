import { createHash } from 'crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, mkdirSync, writeFileSync } from 'fs';
import { resolve, join } from 'path';
import type { Subprocess } from 'bun';
import { startPreviewGateway, previewPath } from './PreviewGateway';
import { fetchPublicPreview } from './PreviewNetwork';
import { createPreviewTls } from './PreviewTls';
import { startAppGateway } from './AppGateway';
import type { AppRuntime, AppHandle } from './AppRuntime';

export interface PreviewManifestFile { id: string; path: string; size: number; sha256: string }
export interface PreviewRequest { id: string; groupId: number; taskId: string; expiresAt: number; entry: string; files: PreviewManifestFile[];
  app?: { runtime: 'bun' | 'python'; port: number; healthPath: string; root: string }; download?: boolean }
export interface PreviewStatus { id: string; state: 'active' | 'starting' | 'gone'; url?: string; expiresAt?: number }
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
interface LivePreview { request: PreviewRequest; fingerprint: string; gateway: { stop(): void }; proc: Subprocess; app?: AppHandle; cleanupTls(): void; url: string; timer: ReturnType<typeof setTimeout> }
function stopTunnel(proc: Subprocess) {
  try { if (proc.stdin && typeof proc.stdin !== 'number') proc.stdin.end(); } catch { /* lease already closed */ }
  const timer = setTimeout(() => { if (proc.exitCode === null) proc.kill(); }, 3000);
  void proc.exited.finally(() => clearTimeout(timer));
}

export class PreviewBroker {
  private live = new Map<string, LivePreview>();
  private pending = new Map<string, { fingerprint: string; promise: Promise<PreviewStatus>; abort: AbortController }>();
  private stopped = false;
  constructor(private readonly dataDir: string, private readonly apps?: AppRuntime) {}
  status(id: string): PreviewStatus {
    if (this.pending.has(id)) return { id, state: 'starting' };
    const row = this.live.get(id);
    if (!row || row.proc.exitCode !== null || row.request.expiresAt <= Date.now() || (row.app && !row.app.alive())) { this.revoke(id); return { id, state: 'gone' }; }
    return { id, state: 'active', url: row.url, expiresAt: row.request.expiresAt };
  }
  publish(request: PreviewRequest): Promise<PreviewStatus> {
    if (this.stopped) return Promise.reject(new Error('预览 Broker 正在停止'));
    const r = request;
    if (!r || !UUID.test(r.id) || !UUID.test(r.taskId) || !Number.isSafeInteger(r.groupId) || r.groupId <= 0
      || !Number.isSafeInteger(r.expiresAt) || r.expiresAt <= Date.now() || r.expiresAt > Date.now() + 86_400_000
      || !Array.isArray(r.files) || !r.files.length || r.files.length > 64) return Promise.reject(new Error('无效预览清单'));
    const fingerprint = createHash('sha256').update(JSON.stringify(request)).digest('hex');
    if (r.app && (!this.apps || !['bun', 'python'].includes(r.app.runtime) || !Number.isSafeInteger(r.app.port) || r.app.port < 1024 || r.app.port > 65535
      || [18901, 18903].includes(r.app.port) || typeof r.app.healthPath !== 'string' || !/^\/[a-zA-Z0-9/_-]{0,200}$/.test(r.app.healthPath))) return Promise.reject(new Error('无效应用运行配置'));
    if (r.app?.root) previewPath(r.app.root);
    if (r.download !== undefined && (r.download !== true || r.app || r.files.length !== 1)) return Promise.reject(new Error('无效单文件分享请求'));
    const previous = this.live.get(r.id);
    const pending = this.pending.get(r.id);
    if (previous || pending) {
      if ((previous || pending)!.fingerprint !== fingerprint) return Promise.reject(new Error('预览 ID 已绑定另一份不可变清单'));
      return pending?.promise || Promise.resolve(this.status(r.id));
    }
    if (this.live.size + this.pending.size >= 4) return Promise.reject(new Error('临时预览最多同时 4 个'));
    const abort = new AbortController();
    const promise = this.start(request, fingerprint, abort.signal).finally(() => this.pending.delete(r.id));
    this.pending.set(r.id, { fingerprint, promise, abort });
    return promise;
  }
  private async start(r: PreviewRequest, fingerprint: string, signal: AbortSignal): Promise<PreviewStatus> {
    const runtime = resolve(this.dataDir, 'preview-runtime');
    const binary = resolve(runtime, 'cloudflared.exe');
    const manifest = JSON.parse(readFileSync(resolve(runtime, 'manifest.json'), 'utf8'));
    if (!/^[0-9a-f]{64}$/.test(manifest.sha256) || createHash('sha256').update(readFileSync(binary)).digest('hex') !== manifest.sha256) throw new Error('请先安装并校验公共预览 runtime');
    let total = 0;
    const files = r.files.map((f) => {
      previewPath(f.path);
      if (!UUID.test(f.id) || !/^[0-9a-f]{64}$/.test(f.sha256) || !Number.isSafeInteger(f.size) || f.size < 0 || f.size > 20 * 1024 ** 2) throw new Error('无效产物元数据');
      const target = join(this.dataDir, 'artifacts', f.id);
      if (lstatSync(target).isSymbolicLink()) throw new Error('预览不允许符号链接');
      const descriptor = openSync(target, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
      try {
        const stat = fstatSync(descriptor); total += stat.size;
        if (!stat.isFile() || stat.nlink !== 1 || stat.size !== f.size || total > 64 * 1024 ** 2) throw new Error('产物已变化或预览总大小超过 64 MiB');
        const bytes = readFileSync(descriptor);
        if (createHash('sha256').update(bytes).digest('hex') !== f.sha256) throw new Error('产物哈希不符');
        return { path: f.path, bytes };
      } finally { closeSync(descriptor); }
    });
    const transport = await createPreviewTls(runtime, r.id);
    if (signal.aborted) { transport.cleanup(); signal.throwIfAborted(); }
    let gateway: ReturnType<typeof startPreviewGateway> | ReturnType<typeof startAppGateway>;
    let app: AppHandle | undefined;
    try {
      if (r.app) {
        app = await this.apps!.start(r); signal.throwIfAborted();
        gateway = startAppGateway(app.port, app.key, r.expiresAt, app.alive, transport.tls, r.id);
      } else gateway = startPreviewGateway(files, r.entry, r.expiresAt, Date.now, transport.tls, r.download);
    }
    catch (error) { app?.stop(); transport.cleanup(); throw error; }
    // One origin per preview: generated JavaScript cannot share cookies/storage across groups.
    const emptyHome = resolve(runtime, 'empty-home'); mkdirSync(emptyHome, { recursive: true });
    const proc = Bun.spawn([process.execPath, '--no-env-file', resolve(import.meta.dir, '../../../scripts/chat/preview-tunnel.ts'), binary, String(r.expiresAt),
      'tunnel', '--no-autoupdate', '--protocol', 'http2', '--url', `https://127.0.0.1:${gateway.server.port}`,
      '--origin-server-name', transport.name, '--origin-ca-pool', transport.certPath], {
      stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', cwd: emptyHome,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, TEMP: process.env.TEMP, TMP: process.env.TMP,
        HOME: emptyHome, USERPROFILE: emptyHome, APPDATA: emptyHome, LOCALAPPDATA: emptyHome },
    });
    let url = ''; let output = ''; let wake!: () => void;
    const log = (message: string) => { output = (output + '\n' + message).slice(-12000); writeFileSync(resolve(runtime, `preview-${r.id}.log`), output); };
    const found = new Promise<void>((done) => { wake = done; });
    const pump = async (stream: AsyncIterable<Uint8Array>) => {
      for await (const chunk of stream) {
        output = (output + Buffer.from(chunk).toString('utf8')).slice(-12000);
        writeFileSync(resolve(runtime, `preview-${r.id}.log`), output);
        const match = output.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com\b/);
        if (match) { url = match[0]; wake(); }
      }
    };
    void Promise.allSettled([pump(proc.stdout!), pump(proc.stderr!)]);
    const timer = setTimeout(wake, 25_000);
    void proc.exited.then(wake);
    try {
      await found;
      if (!url || this.stopped || signal.aborted || proc.exitCode !== null) throw new Error('公共隧道未就绪或已撤销；未交付公网地址');
      // Verify actual public bytes, rather than equating an allocated hostname with readiness.
      const expected = r.app ? Buffer.from(r.id) : files.find((f) => f.path === r.entry)!.bytes;
      log('preview: verifying public entry bytes');
      let verified = false; let lastError = '';
      const deadline = Date.now() + 25_000;
      while (Date.now() < deadline && !this.stopped && !signal.aborted && proc.exitCode === null && Date.now() < r.expiresAt) {
        try {
          const response = await fetchPublicPreview(`${url}/${r.app ? '__harness_health_' + r.id : r.entry.split('/').map(encodeURIComponent).join('/')}`);
          if (response.ok && createHash('sha256').update(new Uint8Array(await response.arrayBuffer())).digest('hex') === createHash('sha256').update(expected).digest('hex')) { verified = true; break; }
          lastError = `HTTP ${response.status} 或入口哈希不符`;
        } catch (error) { lastError = error instanceof Error ? error.message.slice(0, 200) : '连接失败'; }
        await Bun.sleep(500);
      }
      if (!verified) throw new Error(`公网入口实际内容验收未通过；没有可交付链接（${lastError}）`);
      if (r.app) {
        const backend = await fetchPublicPreview(url + r.app.healthPath);
        if (!backend.ok) throw new Error('公网后端健康检查失败');
        await backend.body?.cancel();
      }
      log('preview: public entry verified');
      signal.throwIfAborted();
      const expiry = setTimeout(() => this.revoke(r.id), Math.max(1, r.expiresAt - Date.now()));
      this.live.set(r.id, { request: r, fingerprint, gateway, proc, app, cleanupTls: transport.cleanup, url, timer: expiry });
      void proc.exited.then(() => this.revoke(r.id));
      if (app) void app.exited.then(() => this.revoke(r.id));
      return { id: r.id, state: 'active', url, expiresAt: r.expiresAt };
    } catch (error) {
      log('preview: failed ' + String(error).slice(0, 500));
      gateway.stop(); app?.stop(); stopTunnel(proc); transport.cleanup(); throw error;
    }
    finally { clearTimeout(timer); }
  }
  revoke(id: string): void {
    this.pending.get(id)?.abort.abort(new Error('预览已撤销'));
    const row = this.live.get(id);
    if (!row) return;
    this.live.delete(id); clearTimeout(row.timer); row.gateway.stop(); row.app?.stop(); stopTunnel(row.proc); row.cleanupTls();
  }
  stop(): void { this.stopped = true; for (const p of this.pending.values()) p.abort.abort(); for (const id of this.live.keys()) this.revoke(id); }
}
