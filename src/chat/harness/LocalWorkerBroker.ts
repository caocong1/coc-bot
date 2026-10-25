/** User-owned loopback broker: a LocalSystem bot never inherits the user's WSL identity. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, resolve } from 'path';
import { randomBytes, randomUUID, timingSafeEqual } from 'crypto';
import type { Subprocess } from 'bun';
import type { WorkerSpec } from './TaskTypes';
import { Database } from 'bun:sqlite';
import { CodexClient, loadCodexConfig, CODEX_EFFORTS, type CodexBridgeJob } from '../CodexClient';
import { PreviewBroker, type PreviewRequest } from './PreviewBroker';
import { loadTaskSkills } from './TaskSkillCatalog';

export interface BrokerConfig {
  port: number; tokenFile: string; distro: string; helper: string; model: string; apiKey: string;
  maxWorkers: number; maxOutputBytes: number;
  dataDir?: string;
}
export function loadBrokerConfig(dataDir: string): BrokerConfig {
  const port = Number(process.env.CHAT_WORKER_PORT || 18276);
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) throw new Error('CHAT_WORKER_PORT 无效');
  return { port, dataDir: resolve(dataDir), tokenFile: resolve(process.env.CHAT_WORKER_TOKEN_FILE || `${dataDir}/worker-broker.token`),
    distro: process.env.CHAT_WORKER_DISTRO || 'Ubuntu-26.04',
    helper: resolve(import.meta.dir, '../../../scripts/chat/sandbox/worker.py'),
    model: process.env.CHAT_TASK_MODEL?.trim() || 'swe-2',
    apiKey: process.env.CHAT_WORKER_API_KEY || process.env.WINDSURF_API_KEY || '',
    maxWorkers: Math.min(4, Math.max(1, Number(process.env.CHAT_TASK_CONCURRENCY) || 2)), maxOutputBytes: 4 * 1024 * 1024 };
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export function validateWorkerSpec(value: unknown): WorkerSpec {
  const s = value as WorkerSpec | undefined;
  if (!s || !Number.isSafeInteger(s.groupId) || s.groupId <= 0 || !uuid.test(s.taskId) || !uuid.test(s.runId)
    || !Number.isSafeInteger(s.timeoutMs) || s.timeoutMs < 1000 || s.timeoutMs > 7_200_000) throw new Error('无效 Worker 请求');
  return { groupId: s.groupId, taskId: s.taskId, runId: s.runId, timeoutMs: s.timeoutMs };
}
export function readBrokerToken(path: string): string {
  const token = readFileSync(path, 'utf8').trim();
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('Worker token 文件无效');
  return token;
}
function helperCommand(config: BrokerConfig, mode: string): string[] {
  if (process.platform !== 'win32') return ['python3', config.helper, '--mode', mode];
  const path = config.helper.replaceAll('\\', '/');
  if (!/^[A-Za-z]:\//.test(path)) throw new Error('WSL helper 需要本机磁盘路径');
  const linux = `/mnt/${path[0].toLowerCase()}${path.slice(2)}`;
  return ['wsl.exe', '-d', config.distro, '--', 'env', 'PATH=/usr/local/bin:/usr/bin:/bin', 'python3', linux, '--mode', mode];
}
interface Connection { proc: Subprocess<'pipe', 'pipe', 'pipe'> | null; spec: WorkerSpec | null; bytes: number; closed: boolean }

export function startLocalWorkerBroker(config: BrokerConfig) {
  mkdirSync(dirname(config.tokenFile), { recursive: true });
  if (!existsSync(config.tokenFile)) writeFileSync(config.tokenFile, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' });
  const token = readBrokerToken(config.tokenFile);
  const live = new Map<string, Connection>();
  const previews = new PreviewBroker(config.dataDir || dirname(config.tokenFile));
  let codex: CodexClient | undefined;
  const userCodex = () => codex ??= new CodexClient(new Database(':memory:'), loadCodexConfig(resolve(dirname(config.tokenFile), 'worker-codex')));
  const authorize = (req: Request) => {
    if (req.headers.has('origin')) return false;
    const actual = Buffer.from(req.headers.get('authorization') || '');
    const expected = Buffer.from(`Bearer ${token}`);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  };
  const stop = (data: Connection) => {
    if (!data.proc) return;
    const proc = data.proc;
    try { proc.stdin.end(); } catch { /* already closed */ }
    const timer = setTimeout(() => { try { proc.kill(); } catch { /* exited */ } }, 3000);
    void proc.exited.finally(() => clearTimeout(timer));
  };
  const launch = (mode: string, spec: WorkerSpec, extra: Record<string, unknown> = {}) => {
    const proc = Bun.spawn(helperCommand(config, mode), { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', env: {
      // wsl.exe needs its OS environment; none of this is forwarded into bwrap.
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR,
      USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME, LOCALAPPDATA: process.env.LOCALAPPDATA,
    } });
    proc.stdin.write(JSON.stringify({ ...spec, model: config.model, ...extra }) + '\n');
    proc.stdin.flush();
    return proc;
  };
  const once = async (mode: string, spec: WorkerSpec, extra: Record<string, unknown> = {}) => {
    const proc = launch(mode, spec, extra);
    proc.stdin.end();
    let size = 0; const chunks: Uint8Array[] = [];
    const timer = setTimeout(() => proc.kill(), 30_000);
    try {
      const read = (async () => {
        for await (const chunk of proc.stdout) {
          size += chunk.byteLength;
          if (size > 30 * 1024 * 1024) { proc.kill(); throw new Error('Worker 输出超限'); }
          chunks.push(chunk);
        }
      })();
      const stderr = (async () => {
        let tail = '';
        for await (const chunk of proc.stderr) tail = (tail + Buffer.from(chunk).toString('utf8')).slice(-2000);
        return tail;
      })();
      const [, error] = await Promise.all([read, stderr]);
      if (await proc.exited !== 0) throw new Error(error.slice(-1000) || 'Worker helper 执行失败');
      return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
    } finally { clearTimeout(timer); if (proc.exitCode === null) proc.kill(); }
  };
  const server = Bun.serve<Connection>({
    hostname: '127.0.0.1', port: config.port,
    maxRequestBodySize: 256 * 1024, idleTimeout: 120,
    async fetch(req, server) {
      if (!authorize(req)) return new Response('unauthorized', { status: 401 });
      const url = new URL(req.url);
      if (url.pathname.startsWith('/previews/') && req.method === 'POST') {
        try {
          const body = await req.json() as { id?: string } & PreviewRequest;
          if (url.pathname === '/previews/publish') { server.timeout(req, 0); return Response.json(await previews.publish(body)); }
          if (typeof body.id !== 'string' || !uuid.test(body.id)) throw new Error('无效预览编号');
          if (url.pathname === '/previews/status') return Response.json(previews.status(body.id));
          if (url.pathname === '/previews/revoke') { previews.revoke(body.id); return Response.json({ id: body.id, state: 'gone' }); }
          return new Response('not found', { status: 404 });
        } catch (error) { return Response.json({ error: error instanceof Error ? error.message : '预览失败' }, { status: 400 }); }
      }
      if (url.pathname === '/codex/status' && req.method === 'GET') {
        const client = userCodex();
        return Response.json({ available: await client.available(), model: client.config.model });
      }
      if (url.pathname === '/codex/run' && req.method === 'POST') {
        server.timeout(req, 0); // The job itself has a validated deadline (up to 300s).
        try {
          const job = await req.json() as CodexBridgeJob;
          if (!job || !Number.isSafeInteger(job.groupId) || job.groupId <= 0 || !['think', 'image'].includes(job.kind)
            || !CODEX_EFFORTS.includes(job.effort) || typeof job.prompt !== 'string' || !job.prompt.trim() || job.prompt.length > 50_000
            || !Number.isSafeInteger(job.timeoutMs) || job.timeoutMs < 1000 || job.timeoutMs > 300_000) throw new Error('Codex Broker 请求无效');
          const result = await userCodex().runBrokerJob(job);
          return Response.json({ threadId: randomUUID(), messages: result.messages,
            ...(result.image ? { image: Buffer.from(result.image).toString('base64') } : {}) });
        } catch (error) { return Response.json({ error: error instanceof Error ? error.message.slice(0, 500) : 'Codex 失败' }, { status: 400 }); }
      }
      if (url.pathname === '/process' && req.method === 'GET') {
        if (server.upgrade(req, { data: { proc: null, spec: null, bytes: 0, closed: false } })) return;
        return new Response('upgrade required', { status: 400 });
      }
      if (req.method !== 'POST') return new Response('method not allowed', { status: 405 });
      try {
        const body = await req.json() as { spec?: unknown; path?: unknown };
        const spec = validateWorkerSpec(body.spec);
        if (url.pathname === '/probe') {
          if (!config.apiKey) throw new Error('Broker 尚未配置 CHAT_WORKER_API_KEY 或 WINDSURF_API_KEY');
          const report = await once('probe', spec);
          return Response.json({ ok: true, report, model: config.model, isolation: 'wsl2-bubblewrap-cgroup',
            capabilities: { browser: (report as { browser_available?: boolean }).browser_available === true,
              publicPreview: existsSync(resolve(config.dataDir || dirname(config.tokenFile), 'preview-runtime/manifest.json')) } });
        }
        if (url.pathname === '/cleanup') { await once('cleanup', spec); return Response.json({ ok: true }); }
        if (url.pathname === '/purge') { await once('purge', spec); return Response.json({ ok: true }); }
        if (url.pathname === '/files/list') return Response.json(await once('list', spec));
        if (url.pathname === '/files/read' && typeof body.path === 'string' && body.path.length < 500) return Response.json(await once('read', spec, { path: body.path }));
        return new Response('not found', { status: 404 });
      } catch (error) {
        return Response.json({ error: error instanceof Error ? error.message : 'Worker 请求失败' }, { status: 400 });
      }
    },
    websocket: {
      maxPayloadLength: 2 * 1024 * 1024, idleTimeout: 0,
      async message(ws, raw) {
        const data = ws.data;
        try {
          const message = JSON.parse(String(raw)) as Record<string, unknown>;
          if (message.type === 'kill') { stop(data); return; }
          if (message.type === 'stdin') {
            if (!data.proc || typeof message.data !== 'string' || message.data.length > 1024 * 1024) throw new Error('Worker 尚未启动或输入超限');
            data.proc.stdin.write(message.data); data.proc.stdin.flush(); return;
          }
          if (message.type !== 'start' || data.spec || data.closed) throw new Error('无效 Worker 生命周期');
          const spec = validateWorkerSpec(message.spec);
          if (live.has(spec.runId) || live.size >= config.maxWorkers || [...live.values()].some((c) => c.spec?.groupId === spec.groupId)) throw new Error('Worker 并发上限或运行编号重复');
          if (typeof message.rules !== 'string' || message.rules.length > 100_000) throw new Error('Worker 规则无效');
          if (!config.apiKey) throw new Error('Broker 尚未配置模型凭据');
          data.spec = spec;
          const extensions = loadTaskSkills();
          const proc = launch('run', spec, { rules: message.rules, apiKey: config.apiKey, extensions });
          data.proc = proc; live.set(spec.runId, data);
          ws.send(JSON.stringify({ type: 'ready', metadata: { extensions: extensions.map(({ text, ...metadata }) => metadata) } }));
          const pump = async (stream: AsyncIterable<Uint8Array>, type: string) => {
            for await (const chunk of stream) {
              data.bytes += chunk.byteLength;
              if (data.bytes > config.maxOutputBytes) throw new Error('Worker 输出达到上限');
              if (!data.closed) ws.send(JSON.stringify({ type, data: Buffer.from(chunk).toString('base64') }));
            }
          };
          try { await Promise.all([pump(proc.stdout, 'stdout'), pump(proc.stderr, 'stderr')]); }
          catch { stop(data); }
          const code = await proc.exited;
          if (!data.closed) { ws.send(JSON.stringify({ type: 'exit', code })); ws.close(); }
          live.delete(spec.runId); data.proc = null;
        } catch (error) {
          if (!data.closed) ws.send(JSON.stringify({ type: 'error', message: error instanceof Error ? error.message : 'Worker 失败' }));
          stop(data); ws.close(1011, 'worker failed');
          if (data.spec && live.get(data.spec.runId) === data) live.delete(data.spec.runId);
        }
      },
      close(ws) { ws.data.closed = true; stop(ws.data); },
    },
  });
  return { server, stop() { for (const data of live.values()) stop(data); previews.stop(); codex?.stop(); server.stop(true); } };
}

export const probeSpec = (): WorkerSpec => ({ groupId: 1, taskId: randomUUID(), runId: randomUUID(), timeoutMs: 15_000 });
