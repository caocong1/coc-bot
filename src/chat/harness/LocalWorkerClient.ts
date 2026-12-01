import type { AcpProcess } from '../acp/AcpClient';
import type { PublicPage, TaskFile, WorkerSpec } from './TaskTypes';
import type { HarnessConfig } from './HarnessConfig';
import { probeSpec, readBrokerToken } from './LocalWorkerBroker';
import type { PreviewRequest, PreviewStatus } from './PreviewBroker';
import { MAX_ACP_INPUT_BYTES, MAX_CONTROL_MESSAGE_BYTES, workerOutputLimit } from './WorkerLimits';

export interface TaskWorkerProvider {
  readonly capabilities?: { browser: boolean; publicPreview: boolean; codex?: boolean; controlRelay?: boolean; credentialIsolation?: boolean; completionJudge?: boolean };
  probe(): Promise<void>;
  spawn(spec: WorkerSpec, rules: string, control?: WorkerControl): Promise<AcpProcess>;
  list(spec: WorkerSpec): Promise<TaskFile[]>;
  read(spec: WorkerSpec, path: string): Promise<Uint8Array>;
  cleanup(spec: WorkerSpec): Promise<void>;
  purge(spec: WorkerSpec): Promise<void>;
  importInput?(spec: WorkerSpec, input: { id: string; name: string; url: string; size: number; userId: number }): Promise<unknown>;
  updateRules?(spec: WorkerSpec, rules: string): Promise<void>;
  copyOutput?(spec: WorkerSpec, source: WorkerSpec, path: string, sha256: string): Promise<unknown>;
  fetchPublicPage?(url: string, signal?: AbortSignal): Promise<PublicPage>;
  publishPreview?(request: PreviewRequest): Promise<PreviewStatus>;
  previewStatus?(id: string): Promise<PreviewStatus>;
  revokePreview?(id: string): Promise<void>;
}
export interface WorkerControl {
  seed?: Array<{ path: string; text: string }>;
  request(request: Record<string, unknown>): Promise<unknown>;
  audit?(event: Record<string, unknown>): void;
}
export const harnessMcp = (name = 'harness', scope = 'harness') => ({ name, command: '/opt/bun', args: ['/opt/harness-mcp.ts', scope], env: [] });
class ByteQueue implements AsyncIterable<Uint8Array> {
  private values: Uint8Array[] = []; private wake: (() => void) | null = null; private done = false;
  push(value: Uint8Array) { if (!this.done) { this.values.push(value); this.wake?.(); this.wake = null; } }
  close() { this.done = true; this.wake?.(); this.wake = null; }
  async *[Symbol.asyncIterator]() {
    while (!this.done || this.values.length) {
      if (this.values.length) yield this.values.shift()!;
      else await new Promise<void>((resolve) => { this.wake = resolve; });
    }
  }
}
export class LocalWorkerClient implements TaskWorkerProvider {
  readonly capabilities = { browser: false, publicPreview: false, codex: false, controlRelay: false, credentialIsolation: false, completionJudge: false };
  constructor(private readonly config: HarnessConfig) {}
  private token() { return readBrokerToken(this.config.tokenFile); }
  private async request(path: string, spec: WorkerSpec, extra: Record<string, unknown> = {}, timeoutMs = 35_000, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const response = await fetch(`${this.config.brokerUrl}${path}`, { method: 'POST', redirect: 'error',
      headers: { authorization: `Bearer ${this.token()}`, 'content-type': 'application/json' },
      body: JSON.stringify({ spec, ...extra }), signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]) });
    const body = await response.json() as any;
    if (!response.ok) throw new Error(typeof body.error === 'string' ? body.error : '本地 Worker Broker 不可用');
    return body;
  }
  async probe(): Promise<void> {
    const { report, capabilities, protocolVersion } = await this.request('/probe', probeSpec());
    if (protocolVersion !== 2) throw new Error('本地 Broker 协议已更新，请重启用户身份的 Worker Broker');
    if (!report?.host_mount_absent || !report.host_home_absent || !report.direct_network_denied || !report.private_proxy_denied
      || !report.rules_readonly || !report.extensions_readonly || !report.host_credentials_absent || !report.bun_version
      || !report.hard_disk_quota || !report.runtime_state_large_file || !report.credential_isolation) {
      throw new Error('本地沙盒边界探测未通过，禁止执行');
    }
    this.capabilities.browser = capabilities?.browser === true;
    this.capabilities.publicPreview = capabilities?.publicPreview === true;
    this.capabilities.codex = capabilities?.codex === true;
    this.capabilities.controlRelay = capabilities?.controlRelay === true;
    this.capabilities.credentialIsolation = capabilities?.credentialIsolation === true;
    this.capabilities.completionJudge = report.completion_judge_available === true;
  }
  async list(spec: WorkerSpec): Promise<TaskFile[]> { return await this.request('/files/list', spec); }
  async read(spec: WorkerSpec, path: string): Promise<Uint8Array> {
    const { data } = await this.request('/files/read', spec, { path });
    if (typeof data !== 'string' || data.length > this.config.maxArtifactBytes * 1.4) throw new Error('产物超限');
    return Buffer.from(data, 'base64');
  }
  async cleanup(spec: WorkerSpec): Promise<void> { await this.request('/cleanup', spec); }
  async purge(spec: WorkerSpec): Promise<void> { await this.request('/purge', spec); }
  async importInput(spec: WorkerSpec, input: { id: string; name: string; url: string; size: number; userId: number }): Promise<unknown> { return this.request('/files/import', spec, { input }); }
  async updateRules(spec: WorkerSpec, rules: string): Promise<void> { await this.request('/files/rules', spec, { rules }); }
  async copyOutput(spec: WorkerSpec, source: WorkerSpec, path: string, sha256: string): Promise<unknown> { return this.request('/files/copy', spec, { source, path, sha256 }); }
  async fetchPublicPage(url: string, signal?: AbortSignal): Promise<PublicPage> {
    const page = await this.request('/network/fetch', { ...probeSpec(), timeoutMs: 90_000 }, { url }, 115_000, signal);
    if (typeof page.url !== 'string' || typeof page.title !== 'string' || typeof page.tree !== 'string' || page.tree.length > 30_000
      || (page.status !== undefined && !Number.isSafeInteger(page.status)) || (page.warning !== undefined && typeof page.warning !== 'string')) throw new Error('隔离浏览器返回格式无效');
    if (page.images !== undefined && (!Array.isArray(page.images) || page.images.length > 12 || page.images.some((image: any) =>
      !image || typeof image.url !== 'string' || image.url.length > 2048 || !/^https?:\/\//.test(image.url)
      || typeof image.alt !== 'string' || image.alt.length > 200 || !['original', 'page', 'preview'].includes(image.kind)
      || (image.sourceUrl !== undefined && (typeof image.sourceUrl !== 'string' || image.sourceUrl.length > 2048))))) throw new Error('隔离浏览器返回图片格式无效');
    return { url: page.url, title: page.title, ...(page.status !== undefined ? { status: page.status } : {}),
      ...(page.warning ? { warning: page.warning } : {}), ...(page.images ? { images: page.images } : {}), tree: page.tree };
  }
  private async previewRequest(path: string, body: unknown): Promise<PreviewStatus> {
    const response = await fetch(`${this.config.brokerUrl}/previews/${path}`, { method: 'POST', redirect: 'error',
      headers: { authorization: `Bearer ${this.token()}`, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
    const value = await response.json() as PreviewStatus & { error?: string };
    if (!response.ok) throw new Error(value.error || '公共预览不可用');
    return value;
  }
  publishPreview(request: PreviewRequest): Promise<PreviewStatus> { return this.previewRequest('publish', request); }
  previewStatus(id: string): Promise<PreviewStatus> { return this.previewRequest('status', { id }); }
  async revokePreview(id: string): Promise<void> { await this.previewRequest('revoke', { id }); }
  spawn(spec: WorkerSpec, rules: string, control?: WorkerControl): Promise<AcpProcess> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.config.brokerUrl.replace(/^http/, 'ws') + '/process', { headers: { authorization: `Bearer ${this.token()}` } });
      const stdout = new ByteQueue(); const stderr = new ByteQueue();
      let exitCode: number | null = null; let killed = false; let settled = false; let bytes = 0;
      let onExit!: (value: number) => void;
      const exited = new Promise<number>((done) => { onExit = done; });
      const timer = setTimeout(() => { reject(new Error('Worker 启动超时')); ws.close(); }, 20_000);
      const finish = (code: number) => {
        if (exitCode !== null) return;
        exitCode = code; clearTimeout(timer); stdout.close(); stderr.close(); onExit(code);
        if (!settled) reject(new Error('Worker 启动失败'));
      };
      ws.onopen = () => ws.send(JSON.stringify({ type: 'start', spec, rules, seed: control?.seed || [] }));
      ws.onmessage = (event) => {
        try {
          const message = JSON.parse(String(event.data));
          if (message.type === 'ready') {
            clearTimeout(timer); settled = true;
            resolve({ stdout, stderr, exited, metadata: message.metadata || {}, get exitCode() { return exitCode; }, get killed() { return killed; },
              stdin: { write(data) {
                if (ws.readyState !== WebSocket.OPEN) throw new Error('Worker 已断开');
                if (Buffer.byteLength(data) > MAX_ACP_INPUT_BYTES) throw new Error('Worker 单次 ACP 输入超过48MiB');
                // stdin is a byte stream. Keep wire-v2 frames small even for inline images/long context.
                // Never split a UTF-16 surrogate pair before JSON->Python->UTF-8 conversion.
                for (let start = 0; start < data.length;) {
                  let end = Math.min(start + 64 * 1024, data.length);
                  const last = data.charCodeAt(end - 1);
                  if (end < data.length && last >= 0xd800 && last <= 0xdbff) end--;
                  ws.send(JSON.stringify({ type: 'stdin', data: data.slice(start, end) })); start = end;
                }
              }, flush() {} },
              kill() { killed = true; if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'kill' })); setTimeout(() => ws.close(), 3500); },
            });
          } else if (message.type === 'stdout' || message.type === 'stderr') {
            const chunk = Buffer.from(message.data, 'base64'); bytes += chunk.byteLength;
            if (bytes > workerOutputLimit(this.config.maxOutputBytes, spec.role)) throw new Error('Worker 输出超限');
            (message.type === 'stdout' ? stdout : stderr).push(chunk);
          } else if (message.type === 'control') {
            const id = message.id;
            if (typeof id !== 'string' || !message.request || typeof message.request !== 'object') throw new Error('无效 Worker 控制调用');
            void (async () => {
              try {
                if (!control || killed || exitCode !== null) throw new Error('运行权限已撤销');
                const result = await control.request(message.request);
                const reply = JSON.stringify({ type: 'control_result', id, result });
                if (Buffer.byteLength(reply) > MAX_CONTROL_MESSAGE_BYTES) throw new Error('工具结果超过16MiB传输上限，请缩小返回内容');
                if (ws.readyState === WebSocket.OPEN) ws.send(reply);
              } catch (error) {
                if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'control_result', id, error: error instanceof Error ? error.message.slice(0, 500) : '控制调用失败' }));
              }
            })();
          } else if (message.type === 'audit') {
            const event = message.event;
            if (event?.kind === 'model_transport_error' || event?.kind === 'model_request' && Number(event.status) >= 400) {
              const diagnostic = Object.fromEntries(['kind', 'engine', 'path', 'status', 'type', 'errno', 'stage', 'curlExit', 'responseStarted', 'elapsedMs']
                .filter(key => event[key] !== undefined).map(key => [key, event[key]]));
              console.warn(`[WorkerModel:${spec.groupId}] ${JSON.stringify(diagnostic)}`);
            }
            control?.audit?.(event);
          }
          else if (message.type === 'exit') finish(Number.isInteger(message.code) ? message.code : 1);
          else if (message.type === 'error') {
            const messageText = String(message.message).replace(/[\r\n]/g, ' ').slice(0, 300);
            stderr.push(Buffer.from(`ERROR Local Worker control error: ${messageText}\n`));
            reject(new Error(messageText)); ws.close(); finish(1);
          }
        } catch (error) {
          stderr.push(Buffer.from(error instanceof Error && error.message === 'Worker 输出超限'
            ? 'ERROR Local Worker output quota exceeded\n' : 'ERROR Local Worker transport frame failed validation\n'));
          reject(error); ws.close(); finish(1);
        }
      };
      ws.onerror = () => { stderr.push(Buffer.from('ERROR Local Worker websocket transport failed\n')); reject(new Error('本地 Worker Broker 连接失败')); finish(1); };
      ws.onclose = (event) => {
        if (!killed && exitCode === null) stderr.push(Buffer.from(`ERROR Local Worker websocket closed before exit acknowledgement (code=${event.code})\n`));
        finish(exitCode ?? 1);
      };
    });
  }
}
