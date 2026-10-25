import type { CodexBridge, CodexBridgeJob, CodexBridgeResult } from '../CodexClient';
import type { HarnessConfig } from './HarnessConfig';
import { readBrokerToken } from './LocalWorkerBroker';

/** Uses the user's authenticated CLI; no personal auth is copied into LocalSystem/WSL. */
export class LocalCodexBridge implements CodexBridge {
  constructor(private readonly config: HarnessConfig, private readonly model: string) {}
  private async request(path: string, job?: CodexBridgeJob) {
    const response = await fetch(`${this.config.brokerUrl}/codex/${path}`, { method: job ? 'POST' : 'GET', redirect: 'error',
      headers: { authorization: `Bearer ${readBrokerToken(this.config.tokenFile)}`, 'content-type': 'application/json' },
      ...(job ? { body: JSON.stringify(job) } : {}), signal: AbortSignal.timeout((job?.timeoutMs ?? 3000) + 5000) });
    const body = await response.json() as { available?: boolean; model?: string; error?: string; threadId?: string; messages?: string[]; image?: string };
    if (!response.ok) throw new Error(body.error || 'Codex Broker 不可用');
    return body;
  }
  async available(): Promise<boolean> {
    try { const value = await this.request('status'); return value.available === true && value.model === this.model; }
    catch { return false; }
  }
  async run(job: CodexBridgeJob): Promise<CodexBridgeResult> {
    const value = await this.request('run', job);
    if (!value.threadId || !Array.isArray(value.messages) || !value.messages.every((v) => typeof v === 'string')
      || value.messages.join('').length > 500_000 || (value.image && value.image.length > 28 * 1024 * 1024)) throw new Error('Codex Broker 结果无效');
    return { threadId: value.threadId, messages: value.messages, ...(value.image ? { image: Buffer.from(value.image, 'base64') } : {}) };
  }
}
