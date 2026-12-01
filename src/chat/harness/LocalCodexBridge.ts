import { CODEX_BROKER_PROTOCOL_VERSION, CodexBrokerRejectedError, validateCodexBridgeJob, type CodexBridge, type CodexBridgeJob, type CodexBridgeResult } from '../CodexClient';
import type { HarnessConfig } from './HarnessConfig';
import { readBrokerToken } from './LocalWorkerBroker';

/** Uses the user's authenticated CLI; no personal auth is copied into LocalSystem/WSL. */
export class LocalCodexBridge implements CodexBridge {
  constructor(private readonly config: HarnessConfig, private readonly model: string) {}
  private async request(path: string, job?: CodexBridgeJob, signal?: AbortSignal) {
    const response = await fetch(`${this.config.brokerUrl}/codex/${path}`, { method: job ? 'POST' : 'GET', redirect: 'error',
      headers: { authorization: `Bearer ${readBrokerToken(this.config.tokenFile)}`, 'content-type': 'application/json' },
      ...(job ? { body: JSON.stringify(job) } : {}), signal: AbortSignal.any([AbortSignal.timeout((job?.timeoutMs ?? 3000) + 5000), ...(signal ? [signal] : [])]) });
    let raw: unknown;
    try { raw = await response.json(); }
    catch { throw new Error(`Codex Broker 返回非 JSON 响应（HTTP ${response.status}）`); }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`Codex Broker 响应无效（HTTP ${response.status}）`);
    const body = raw as { available?: boolean; model?: string; protocolVersion?: number; maxPromptChars?: number;
      error?: string; code?: string; started?: boolean; threadId?: string; messages?: string[]; image?: string };
    if (!response.ok) {
      const message = typeof body.error === 'string' ? body.error.slice(0, 500) : `Codex Broker 不可用（HTTP ${response.status}）`;
      if (body.code === 'CODEX_BROKER_REJECTED' && body.started === false) throw new CodexBrokerRejectedError(message);
      throw new Error(message);
    }
    return body;
  }
  async available(): Promise<boolean> {
    try { const value = await this.request('status'); return value.available === true && value.model === this.model; }
    catch { return false; }
  }
  async run(job: CodexBridgeJob, signal?: AbortSignal): Promise<CodexBridgeResult> {
    const validated = validateCodexBridgeJob(job);
    const status = await this.request('status', undefined, signal);
    if (status.protocolVersion !== CODEX_BROKER_PROTOCOL_VERSION || !Number.isSafeInteger(status.maxPromptChars)
      || status.maxPromptChars! < validated.prompt.length) {
      throw new CodexBrokerRejectedError('Codex Broker 协议或输入预算过旧，请用 scripts/chat/start-worker.ps1 -Restart 重启本地 Worker');
    }
    const value = await this.request('run', validated, signal);
    if (!value.threadId || !Array.isArray(value.messages) || !value.messages.every((v) => typeof v === 'string')
      || value.messages.join('').length > 500_000 || (value.image && value.image.length > 28 * 1024 * 1024)) throw new Error('Codex Broker 结果无效');
    return { threadId: value.threadId, messages: value.messages, ...(value.image ? { image: Buffer.from(value.image, 'base64') } : {}) };
  }
}
