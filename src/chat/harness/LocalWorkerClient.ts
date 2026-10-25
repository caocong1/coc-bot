import type { AcpProcess } from '../acp/AcpClient';
import type { TaskFile, WorkerSpec } from './TaskTypes';
import type { HarnessConfig } from './HarnessConfig';
import { probeSpec, readBrokerToken } from './LocalWorkerBroker';
import type { PreviewRequest, PreviewStatus } from './PreviewBroker';

export interface TaskWorkerProvider {
  readonly capabilities?: { browser: boolean; publicPreview: boolean };
  probe(): Promise<void>;
  spawn(spec: WorkerSpec, rules: string): Promise<AcpProcess>;
  list(spec: WorkerSpec): Promise<TaskFile[]>;
  read(spec: WorkerSpec, path: string): Promise<Uint8Array>;
  cleanup(spec: WorkerSpec): Promise<void>;
  purge(spec: WorkerSpec): Promise<void>;
  publishPreview?(request: PreviewRequest): Promise<PreviewStatus>;
  previewStatus?(id: string): Promise<PreviewStatus>;
  revokePreview?(id: string): Promise<void>;
}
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
  readonly capabilities = { browser: false, publicPreview: false };
  constructor(private readonly config: HarnessConfig) {}
  private token() { return readBrokerToken(this.config.tokenFile); }
  private async request(path: string, spec: WorkerSpec, extra: Record<string, unknown> = {}) {
    const response = await fetch(`${this.config.brokerUrl}${path}`, { method: 'POST', redirect: 'error',
      headers: { authorization: `Bearer ${this.token()}`, 'content-type': 'application/json' },
      body: JSON.stringify({ spec, ...extra }), signal: AbortSignal.timeout(35_000) });
    const body = await response.json() as any;
    if (!response.ok) throw new Error(typeof body.error === 'string' ? body.error : '本地 Worker Broker 不可用');
    return body;
  }
  async probe(): Promise<void> {
    const { report, capabilities } = await this.request('/probe', probeSpec());
    if (!report?.host_mount_absent || !report.host_home_absent || !report.direct_network_denied || !report.private_proxy_denied
      || !report.rules_readonly || !report.extensions_readonly || !report.host_credentials_absent || !report.bun_version) {
      throw new Error('本地沙盒边界探测未通过，禁止执行');
    }
    this.capabilities.browser = capabilities?.browser === true;
    this.capabilities.publicPreview = capabilities?.publicPreview === true;
  }
  async list(spec: WorkerSpec): Promise<TaskFile[]> { return await this.request('/files/list', spec); }
  async read(spec: WorkerSpec, path: string): Promise<Uint8Array> {
    const { data } = await this.request('/files/read', spec, { path });
    if (typeof data !== 'string' || data.length > this.config.maxArtifactBytes * 1.4) throw new Error('产物超限');
    return Buffer.from(data, 'base64');
  }
  async cleanup(spec: WorkerSpec): Promise<void> { await this.request('/cleanup', spec); }
  async purge(spec: WorkerSpec): Promise<void> { await this.request('/purge', spec); }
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
  spawn(spec: WorkerSpec, rules: string): Promise<AcpProcess> {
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
      ws.onopen = () => ws.send(JSON.stringify({ type: 'start', spec, rules }));
      ws.onmessage = (event) => {
        try {
          const message = JSON.parse(String(event.data));
          if (message.type === 'ready') {
            clearTimeout(timer); settled = true;
            resolve({ stdout, stderr, exited, metadata: message.metadata || {}, get exitCode() { return exitCode; }, get killed() { return killed; },
              stdin: { write(data) { if (ws.readyState !== WebSocket.OPEN) throw new Error('Worker 已断开'); ws.send(JSON.stringify({ type: 'stdin', data })); }, flush() {} },
              kill() { killed = true; if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'kill' })); setTimeout(() => ws.close(), 3500); },
            });
          } else if (message.type === 'stdout' || message.type === 'stderr') {
            const chunk = Buffer.from(message.data, 'base64'); bytes += chunk.byteLength;
            if (bytes > this.config.maxOutputBytes) throw new Error('Worker 输出超限');
            (message.type === 'stdout' ? stdout : stderr).push(chunk);
          } else if (message.type === 'exit') finish(Number.isInteger(message.code) ? message.code : 1);
          else if (message.type === 'error') { reject(new Error(String(message.message))); ws.close(); finish(1); }
        } catch (error) { reject(error); ws.close(); finish(1); }
      };
      ws.onerror = () => { reject(new Error('本地 Worker Broker 连接失败')); finish(1); };
      ws.onclose = () => finish(exitCode ?? 1);
    });
  }
}
