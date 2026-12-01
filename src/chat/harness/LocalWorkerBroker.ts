/** User-owned loopback broker: a LocalSystem bot never inherits the user's WSL identity. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, resolve } from 'path';
import { randomBytes, randomUUID, timingSafeEqual } from 'crypto';
import { MAX_CONTROL_MESSAGE_BYTES, workerOutputLimit } from './WorkerLimits';
import type { ServerWebSocket } from 'bun';
import { WorkerProcess } from './WorkerProcess';
import type { WorkerSpec } from './TaskTypes';
import { Database } from 'bun:sqlite';
import { CodexClient, loadCodexConfig, loadCodexModel, validateCodexBridgeJob, CODEX_BROKER_PROTOCOL_VERSION, MAX_CODEX_PROMPT_CHARS } from '../CodexClient';
import { MAX_CODEX_BROKER_BODY_BYTES } from '../CodexVisualInput';
import { PreviewBroker, type PreviewRequest } from './PreviewBroker';
import { loadTaskSkills } from './TaskSkillCatalog';
import { localAppRuntime } from './AppRuntime';
import { LocalWorkerClient } from './LocalWorkerClient';
import { loadHarnessConfig } from './HarnessConfig';
import { isolatedCodexExpert } from './IsolatedCodexExpert';
import { readCodexCredential as codexAuth, currentCodexCredential } from './CodexCredential';
import { configuredAgentProxy } from '../ProxyUtil';
import { DEFAULT_DEVIN_MODEL } from '../ChatConfig';

export interface BrokerConfig {
  port: number; tokenFile: string; distro: string; helper: string; model: string; apiKey: string;
  maxWorkers: number; maxOutputBytes: number;
  dataDir?: string;
  /** Optional loopback SOCKS5 uplink for public egress; model API routing is separate. */
  egressProxy?: string;
  modelProxy?: string | null;
}

/** A separately configured presentation model is permitted only in the existing tool-less review role. */
export function isWorkerModelAllowed(spec:Pick<WorkerSpec,'model'|'engine'|'role'>,configuredModel:string,env:Record<string,string|undefined>=process.env):boolean {
  if(!spec.model||[configuredModel,env.CHAT_AGENT_MODEL?.trim()||DEFAULT_DEVIN_MODEL].includes(spec.model))return true;
  const waitingModel=env.KEEPER_WAIT_MODEL?.trim()||'swe-2-flash',waitingEngine=env.KEEPER_WAIT_ENGINE?.trim()||'swe';
  return env.KEEPER_WAIT_ENABLED!=='0'&&spec.role==='review'&&(spec.engine??'swe')===waitingEngine&&spec.model===waitingModel;
}
export function loadBrokerConfig(dataDir: string): BrokerConfig {
  const port = Number(process.env.CHAT_WORKER_PORT || 18276);
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) throw new Error('CHAT_WORKER_PORT 无效');
  const egressProxy = process.env.CHAT_WORKER_EGRESS_PROXY?.trim() || '';
  if (egressProxy) {
    const proxy = new URL(egressProxy);
    if (proxy.protocol !== 'socks5:' || proxy.username || proxy.password || proxy.pathname || proxy.search || proxy.hash
      || !['127.0.0.1', 'localhost', '[::1]'].includes(proxy.hostname)) throw new Error('CHAT_WORKER_EGRESS_PROXY 只支持无凭据的本机 socks5 地址');
  }
  return { port, dataDir: resolve(dataDir), tokenFile: resolve(process.env.CHAT_WORKER_TOKEN_FILE || `${dataDir}/worker-broker.token`),
    distro: process.env.CHAT_WORKER_DISTRO || 'Ubuntu-26.04',
    helper: resolve(import.meta.dir, '../../../scripts/chat/sandbox/worker.py'),
    model: process.env.CHAT_TASK_MODEL?.trim() || DEFAULT_DEVIN_MODEL,
    apiKey: process.env.CHAT_WORKER_API_KEY || process.env.WINDSURF_API_KEY || '',
    maxWorkers: Math.min(4, Math.max(1, Number(process.env.CHAT_TASK_CONCURRENCY) || 2)), maxOutputBytes: 4 * 1024 * 1024, egressProxy, modelProxy: configuredAgentProxy() };
}

/** Credentials remain in the outer worker. Windows model routing must not inherit web egress. */
export function sweModelRoutes(config: BrokerConfig, placeholder: string, windows = process.platform === 'win32') {
  return Object.fromEntries([['windsurf', 'https://server.codeium.com'], ['devin', 'https://api.devin.ai']].map(([name, base]) =>
    [name!, { token: config.apiKey, placeholder, base: base!, windowsHttps: windows, proxy: config.modelProxy ?? null }]));
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export function validateWorkerSpec(value: unknown): WorkerSpec {
  const s = value as WorkerSpec | undefined;
  if (!s || !Number.isSafeInteger(s.groupId) || s.groupId <= 0 || !uuid.test(s.taskId) || !uuid.test(s.runId)
    || !Number.isSafeInteger(s.timeoutMs) || s.timeoutMs < 1000 || s.timeoutMs > 7_200_000) throw new Error('无效 Worker 请求');
  if (s.engine !== undefined && !['swe', 'codex'].includes(s.engine)) throw new Error('无效执行引擎');
  if (s.role !== undefined && !['task', 'chat', 'review', 'judge'].includes(s.role)) throw new Error('无效 Worker 类型');
  if (s.role === 'judge' && s.engine !== 'codex') throw new Error('独立验证必须使用无工具模型通道');
  if (s.model !== undefined && (typeof s.model !== 'string' || !/^[a-zA-Z0-9._-]{1,80}$/.test(s.model))) throw new Error('无效模型');
  return { groupId: s.groupId, taskId: s.taskId, runId: s.runId, timeoutMs: s.timeoutMs,
    ...(s.engine ? { engine: s.engine } : {}), ...(s.role ? { role: s.role } : {}), ...(s.model ? { model: s.model } : {}) };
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
  return ['wsl.exe', '-d', config.distro, '--', 'env', 'PATH=/usr/local/bin:/usr/bin:/bin',
    ...(config.egressProxy ? [`COC_WORKER_EGRESS_PROXY=${config.egressProxy}`] : []), 'python3', linux, '--mode', mode];
}
interface Connection { helper: WorkerProcess | null; spec: WorkerSpec | null; bytes: number; closed: boolean; drains: Set<() => void> }
class WorkerCapacityError extends Error {}

/** Only the consultation route accepts prepared image bytes; ordinary control requests keep their cap. */
async function brokerJson(req: Request, limit = 256 * 1024): Promise<unknown> {
  if (Number(req.headers.get('content-length') || 0) > limit) throw new Error('Broker 请求体超限');
  if (!req.body) throw new Error('Broker 请求体为空');
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if ((bytes += value.byteLength) > limit) throw new Error('Broker 请求体超限');
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

export function startLocalWorkerBroker(config: BrokerConfig) {
  mkdirSync(dirname(config.tokenFile), { recursive: true });
  if (!existsSync(config.tokenFile)) writeFileSync(config.tokenFile, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' });
  const token = readBrokerToken(config.tokenFile);
  const live = new Map<string, Connection>();
  const helpers = new Set<WorkerProcess>();
  let oneShots = 0;
  let stopped = false;
  const previews = new PreviewBroker(config.dataDir || dirname(config.tokenFile), localAppRuntime(
    (spec, extra) => launch('app', spec, extra).proc, (spec) => once('purge', spec)));
  let codex: CodexClient | undefined;
  const userCodex = () => codex ??= new CodexClient(new Database(':memory:'), loadCodexConfig(resolve(dirname(config.tokenFile), 'worker-codex')));
  const authorize = (req: Request) => {
    if (req.headers.has('origin')) return false;
    const actual = Buffer.from(req.headers.get('authorization') || '');
    const expected = Buffer.from(`Bearer ${token}`);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  };
  const stop = (data: Connection) => {
    data.helper?.stop();
    for (const drain of data.drains) drain();
    data.drains.clear();
  };
  const release = (helper: WorkerProcess) => { helper.finish(); helpers.delete(helper); };
  const launch = (mode: string, spec: WorkerSpec, extra: Record<string, unknown> = {}) => {
    if (stopped) throw new Error('Worker Broker 正在停止');
    if (helpers.size >= 48) throw new WorkerCapacityError('Worker 并发已满，请稍后重试');
    const proc = Bun.spawn(helperCommand(config, mode), { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', env: {
      // wsl.exe needs its OS environment; none of this is forwarded into bwrap.
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR,
      USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME, LOCALAPPDATA: process.env.LOCALAPPDATA,
      COC_WORKER_EGRESS_PROXY: config.egressProxy || '',
    } });
    const helper = new WorkerProcess(proc, spec.timeoutMs + 15_000);
    helpers.add(helper);
    void helper.write(JSON.stringify({ ...spec, model: config.model, wireVersion: 2, ...extra }) + '\n').catch((error) => helper.stop(error));
    if (mode === 'app') void proc.exited.then(() => release(helper), () => release(helper));
    return helper;
  };
  const once = async (mode: string, spec: WorkerSpec, extra: Record<string, unknown> = {}, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    if (oneShots >= 16) throw new WorkerCapacityError('Worker 短任务并发已满，请稍后重试');
    const helper = launch(mode, spec, extra);
    oneShots++;
    const cancel = () => helper.stop(new Error('Worker 请求已取消'));
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
    let size = 0; const chunks: Uint8Array[] = [];
    const timer = setTimeout(() => helper.stop(new Error('Worker 短任务执行超时')), Math.min(Math.max(spec.timeoutMs + 15_000, 30_000), 125_000));
    try {
      // The launch frame must reach Python before EOF is sent.
      await helper.write(''); helper.endInput();
      const read = (async () => {
        for await (const chunk of helper.read(helper.proc.stdout)) {
          size += chunk.byteLength;
          if (size > 30 * 1024 * 1024) throw new Error('Worker 输出超限');
          chunks.push(chunk);
        }
      })();
      const stderr = (async () => {
        let tail = ''; const decoder = new TextDecoder();
        for await (const chunk of helper.read(helper.proc.stderr)) tail = (tail + decoder.decode(chunk, { stream: true })).slice(-2000);
        return (tail + decoder.decode()).slice(-2000);
      })();
      const [, error] = await Promise.all([read, stderr]);
      if (await helper.waitForExit() !== 0) throw new Error(error.slice(-1000) || 'Worker helper 执行失败');
      return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
    } finally { clearTimeout(timer); signal?.removeEventListener('abort', cancel); release(helper); oneShots--; }
  };
  const send = async (ws: ServerWebSocket<Connection>, message: unknown) => {
    const data = ws.data;
    if (data.closed || data.helper?.abort.signal.aborted) throw new Error('Worker 连接已关闭');
    const status = ws.send(JSON.stringify(message));
    if (status === 0) throw new Error('Worker 传输队列已关闭');
    if (status !== -1) return;
    await new Promise<void>((resolve) => {
      const done = () => { clearTimeout(timer); data.drains.delete(done); resolve(); };
      const timer = setTimeout(() => { stop(data); done(); }, 30_000);
      data.drains.add(done);
    });
    if (data.closed || data.helper?.abort.signal.aborted) throw new Error('Worker 传输已中断');
  };
  const server = Bun.serve<Connection>({
    hostname: '127.0.0.1', port: config.port,
    maxRequestBodySize: MAX_CODEX_BROKER_BODY_BYTES, idleTimeout: 120,
    async fetch(req, server) {
      if (!authorize(req)) return new Response('unauthorized', { status: 401 });
      const url = new URL(req.url);
      if (url.pathname === '/health' && req.method === 'GET') {
        const memory = process.memoryUsage();
        return Response.json({ activeHelpers: helpers.size, liveWorkers: live.size, oneShotRequests: oneShots,
          memory: { rss: memory.rss, heapUsed: memory.heapUsed, external: memory.external } });
      }
      if (url.pathname.startsWith('/previews/') && req.method === 'POST') {
        try {
          const body = await brokerJson(req) as { id?: string } & PreviewRequest;
          if (url.pathname === '/previews/publish') { server.timeout(req, 0); return Response.json(await previews.publish(body)); }
          if (typeof body.id !== 'string' || !uuid.test(body.id)) throw new Error('无效预览编号');
          if (url.pathname === '/previews/status') return Response.json(previews.status(body.id));
          if (url.pathname === '/previews/revoke') { previews.revoke(body.id); return Response.json({ id: body.id, state: 'gone' }); }
          return new Response('not found', { status: 404 });
        } catch (error) { return Response.json({ error: error instanceof Error ? error.message : '预览失败' }, { status: 400 }); }
      }
      if (url.pathname === '/codex/status' && req.method === 'GET') {
        const client = userCodex();
        return Response.json({ available: await client.available(), model: client.config.model,
          protocolVersion: CODEX_BROKER_PROTOCOL_VERSION, maxPromptChars: MAX_CODEX_PROMPT_CHARS });
      }
      if (url.pathname === '/codex/run' && req.method === 'POST') {
        server.timeout(req, 0); // The job itself has a validated deadline (up to 300s).
        let started = false;
        try {
          const job = validateCodexBridgeJob(await brokerJson(req, MAX_CODEX_BROKER_BODY_BYTES));
          const expertConfig = loadCodexConfig(dirname(config.tokenFile));
          if (job.model !== expertConfig.model) throw new Error('Codex 模型不在运营者允许列表');
          const provider = new LocalWorkerClient({ ...loadHarnessConfig(config.dataDir || dirname(config.tokenFile)),
            tokenFile: config.tokenFile, brokerUrl: `http://127.0.0.1:${server.port}` });
          started = true; // Conservatively charge anything after expert dispatch, including transport failures.
          const result = await isolatedCodexExpert(provider, job, req.signal);
          return Response.json({ threadId: randomUUID(), messages: result.messages,
            ...(result.image ? { image: Buffer.from(result.image).toString('base64') } : {}) });
        } catch (error) { return Response.json({ error: error instanceof Error ? error.message.slice(0, 500) : 'Codex 失败',
          ...(!started ? { code: 'CODEX_BROKER_REJECTED', started: false } : {}) }, { status: 400 }); }
      }
      if (url.pathname === '/process' && req.method === 'GET') {
        if (server.upgrade(req, { data: { helper: null, spec: null, bytes: 0, closed: false, drains: new Set() } })) return;
        return new Response('upgrade required', { status: 400 });
      }
      if (req.method !== 'POST') return new Response('method not allowed', { status: 405 });
      try {
        const body = await brokerJson(req) as { spec?: unknown; path?: unknown; input?: unknown; source?: unknown; sha256?: unknown; rules?: unknown; url?: unknown };
        const spec = validateWorkerSpec(body.spec);
        if (url.pathname === '/network/fetch') {
          if (typeof body.url !== 'string' || !body.url || body.url.length > 4096) throw new Error('无效公开网页地址');
          const page = await once('browser-fetch', { ...spec, timeoutMs: Math.min(spec.timeoutMs, 90_000) }, { browserFetchUrl: body.url }, req.signal);
          return Response.json(page);
        }
        if (url.pathname === '/probe') {
          if (!config.apiKey) throw new Error('Broker 尚未配置 CHAT_WORKER_API_KEY 或 WINDSURF_API_KEY');
          const report = await once('probe', spec, {}, req.signal);
          return Response.json({ ok: true, protocolVersion: 2, report, model: config.model, isolation: 'wsl2-bubblewrap-cgroup-fuse',
            capabilities: { browser: (report as { browser_available?: boolean }).browser_available === true,
              codex: (report as { codex_available?: boolean }).codex_available === true && (() => { try { codexAuth(); return true; } catch { return false; } })(),
              controlRelay: true, credentialIsolation: (report as { credential_isolation?: boolean }).credential_isolation === true,
              completionJudge: existsSync(resolve(dirname(config.helper), 'completion-judge.ts')),
              publicPreview: existsSync(resolve(config.dataDir || dirname(config.tokenFile), 'preview-runtime/manifest.json')) } });
        }
        if (url.pathname === '/files/import') return Response.json(await once('import', spec, { input: body.input }, req.signal));
        if (url.pathname === '/files/rules') {
          if (live.get(spec.runId)?.spec?.taskId !== spec.taskId || live.get(spec.runId)?.spec?.groupId !== spec.groupId || typeof body.rules !== 'string' || body.rules.length > 100000) throw new Error('运行实例已撤销');
          await once('rules', spec, { rules: body.rules }, req.signal); return Response.json({ ok: true });
        }
        if (url.pathname === '/files/copy') {
          const source = validateWorkerSpec(body.source);
          if (source.groupId !== spec.groupId || typeof body.path !== 'string' || typeof body.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(body.sha256)) throw new Error('无效子任务文件请求');
          return Response.json(await once('copy', spec, { source, path: body.path, sha256: body.sha256 }, req.signal));
        }
        if (url.pathname === '/cleanup') { await once('cleanup', spec, {}, req.signal); return Response.json({ ok: true }); }
        if (url.pathname === '/purge') { await once('purge', spec, {}, req.signal); return Response.json({ ok: true }); }
        if (url.pathname === '/files/list') return Response.json(await once('list', spec, {}, req.signal));
        if (url.pathname === '/files/read' && typeof body.path === 'string' && body.path.length < 500) return Response.json(await once('read', spec, { path: body.path }, req.signal));
        return new Response('not found', { status: 404 });
      } catch (error) {
        return Response.json({ error: error instanceof Error ? error.message : 'Worker 请求失败' },
          { status: error instanceof WorkerCapacityError ? 503 : 400 });
      }
    },
    websocket: {
      maxPayloadLength: MAX_CONTROL_MESSAGE_BYTES, idleTimeout: 0,
      backpressureLimit: MAX_CONTROL_MESSAGE_BYTES * 2, closeOnBackpressureLimit: true,
      drain(ws) { for (const drain of [...ws.data.drains]) drain(); },
      async message(ws, raw) {
        const data = ws.data;
        try {
          const message = JSON.parse(String(raw)) as Record<string, unknown>;
          if (message.type === 'kill') { stop(data); return; }
          if (message.type === 'stdin') {
            if (!data.helper || typeof message.data !== 'string' || message.data.length > 1024 * 1024) throw new Error('Worker 尚未启动或输入超限');
            await data.helper.write(JSON.stringify({ channel: 'stdin', data: message.data }) + '\n'); return;
          }
          if (message.type === 'control_result') {
            if (!data.helper || typeof message.id !== 'string') throw new Error('无效控制响应');
            await data.helper.write(JSON.stringify({ ...message, channel: 'control_result' }) + '\n'); return;
          }
          if (message.type !== 'start' || data.spec || data.closed) throw new Error('无效 Worker 生命周期');
          const spec = validateWorkerSpec(message.spec);
          const role = spec.role || 'task';
          const peers = [...live.values()].filter((c) => (c.spec?.role || 'task') === role);
          if (live.has(spec.runId) || peers.length >= (role === 'task' ? config.maxWorkers + 2 : 8)
            || peers.some((c) => c.spec?.taskId === spec.taskId && c.spec?.groupId === spec.groupId)) throw new Error('Worker 并发上限或运行编号重复');
          if (typeof message.rules !== 'string' || message.rules.length > 100_000) throw new Error('Worker 规则无效');
          const seed = message.seed ?? [];
          if (!Array.isArray(seed) || seed.length > 16 || seed.some((s) => !s || typeof s.path !== 'string' || !/^notes\/[\p{L}\p{N} _.-]{1,160}\.(md|txt)$/u.test(s.path)
            || s.path.includes('..') || typeof s.text !== 'string' || s.text.length > 64000) || JSON.stringify(seed).length > 160000) throw new Error('群工作笔记迁移清单无效');
          if (spec.engine !== 'codex' && !config.apiKey) throw new Error('Broker 尚未配置模型凭据');
          data.spec = spec;
          const extensions = loadTaskSkills();
          const model = spec.engine === 'codex' ? loadCodexModel() : config.model;
          if (!isWorkerModelAllowed(spec,model)) throw new Error('模型不在运营者允许列表');
          const placeholder = randomBytes(Math.ceil(config.apiKey.length / 2)).toString('hex').slice(0, config.apiKey.length);
          const modelRoutes = spec.engine === 'codex'
            ? { codex: { base: 'https://chatgpt.com/backend-api/codex', windowsHttps: process.platform === 'win32', proxy: loadCodexConfig(dirname(config.tokenFile)).proxy } }
            : sweModelRoutes(config, placeholder);
          const helper = launch('run', spec, { model: spec.model || model, codexPlan: spec.engine === 'codex' ? codexAuth().plan : undefined,
            rules: message.rules, modelRoutes, extensions, seed, memoryBytes: role === 'task' ? 4 * 1024 ** 3 : 1024 ** 3 });
          data.helper = helper; live.set(spec.runId, data);
          const wakeOnStop = () => stop(data);
          helper.abort.signal.addEventListener('abort', wakeOnStop, { once: true });
          try {
            await send(ws, { type: 'ready', metadata: { extensions: extensions.map(({ text, ...metadata }) => metadata) } });
            const pump = async (stream: ReadableStream<Uint8Array>, type: string) => {
              let buffer = ''; const decoder = new TextDecoder();
              for await (const chunk of helper.read(stream)) {
                data.bytes += chunk.byteLength;
                if (data.bytes > workerOutputLimit(config.maxOutputBytes, spec.role) * 2) throw new Error('Worker 输出达到上限');
                if (type === 'stderr') { await send(ws, { type, data: Buffer.from(chunk).toString('base64') }); continue; }
                buffer += decoder.decode(chunk, { stream: true });
                if (buffer.length > 2 * 1024 ** 2) throw new Error('Worker 帧超限');
                let end: number;
                while ((end = buffer.indexOf('\n')) >= 0) {
                  const frame = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1);
                  if (frame.channel === 'credential') {
                    if (spec.engine !== 'codex' || typeof frame.id !== 'string' || !uuid.test(frame.id)) throw new Error('无效认证通道');
                    void (async () => { try {
                      const credential = await currentCodexCredential();
                      if (!data.closed && data.helper === helper) await helper.write(JSON.stringify({ channel: 'credential_result', id: frame.id, result: credential }) + '\n');
                    } catch { if (!data.closed && data.helper === helper && !helper.abort.signal.aborted) await helper.write(JSON.stringify({ channel: 'credential_result', id: frame.id, error: 'Codex 认证不可用' }) + '\n'); } })().catch(() => stop(data));
                    continue;
                  }
                  if (!['stdout', 'control', 'audit'].includes(frame.channel)) throw new Error('无效隔离传输帧');
                  await send(ws, { ...frame, type: frame.channel });
                }
              }
              if (type !== 'stderr' && (buffer + decoder.decode()).trim()) throw new Error('Worker 返回了不完整的传输帧');
            };
            await Promise.all([pump(helper.proc.stdout, 'stdout'), pump(helper.proc.stderr, 'stderr')]);
            const code = await helper.waitForExit();
            if (!data.closed) { await send(ws, { type: 'exit', code }); ws.close(); }
          } finally {
            helper.abort.signal.removeEventListener('abort', wakeOnStop);
            release(helper);
            if (live.get(spec.runId) === data) live.delete(spec.runId);
            data.helper = null;
          }
        } catch (error) {
          if (!data.closed) ws.send(JSON.stringify({ type: 'error', message: error instanceof Error ? error.message : 'Worker 失败' }));
          stop(data); ws.close(1011, 'worker failed');
          if (data.spec && live.get(data.spec.runId) === data) live.delete(data.spec.runId);
        }
      },
      close(ws) { ws.data.closed = true; stop(ws.data); },
    },
  });
  return { server, stop() { stopped = true; for (const data of live.values()) stop(data); previews.stop(); codex?.stop();
    for (const helper of helpers) helper.finish(); helpers.clear(); live.clear(); server.stop(true); } };
}

export const probeSpec = (): WorkerSpec => ({ groupId: 1, taskId: randomUUID(), runId: randomUUID(), timeoutMs: 15_000 });
