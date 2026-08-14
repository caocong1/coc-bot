/**
 * OpenAI-Compatible Provider Client
 *
 * 支持任意 OpenAI-compatible API（OpenLimits、第三方兼容端点）。
 * 支持 Bearer / Basic 认证、自定义 headers。
 */

import type { ProviderWithCredentials } from '../types';
import type { ProviderOptions } from '../types';
import type { BaseProviderClient, ChatOptions, StreamChatOptions, EmbedOptions, ImageGenOptions } from './BaseProviderClient';
import type { VisionMessage, StreamCallbacks } from '../../client/DashScopeClient';

export class OpenAICompatibleClient implements BaseProviderClient {
  readonly providerType = 'openai-compatible';

  constructor(
    private readonly provider: ProviderWithCredentials,
    private readonly baseUrl: string,
    private readonly options: ProviderOptions = {},
  ) {}

  supportsCapability(cap: 'chat' | 'embed' | 'image'): boolean {
    return cap === 'chat' || cap === 'embed';
  }

  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };

    if (this.provider.credentials.apiKey) {
      headers['Authorization'] = `Bearer ${this.provider.credentials.apiKey}`;
    } else if (this.provider.credentials.username && this.provider.credentials.password) {
      headers['Authorization'] = 'Basic ' + Buffer.from(
        `${this.provider.credentials.username}:${this.provider.credentials.password}`,
      ).toString('base64');
    }

    // 自定义 headers
    if (this.options.headers) {
      Object.assign(headers, this.options.headers);
    }
    if (this.options.organization) {
      headers['OpenAI-Organization'] = this.options.organization;
    }

    return headers;
  }

  private get endpoint(): string {
    const base = this.baseUrl.replace(/\/$/, '');
    return `${base}/chat/completions`;
  }

  private buildChatBody(
    opts: {
      modelId: string;
      messages: unknown[];
      runtime?: ChatOptions['runtime'];
      stream: boolean;
    },
  ): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: opts.modelId,
      messages: opts.messages,
      stream: opts.stream,
    };
    if (opts.runtime?.maxOutputTokens) {
      body.max_tokens = opts.runtime.maxOutputTokens;
    }
    if (opts.runtime?.reasoningEffort && opts.runtime.reasoningEnabled !== false) {
      body.reasoning_effort = opts.runtime.reasoningEffort;
    }
    return body;
  }

  async chat(opts: ChatOptions): Promise<string> {
    const response = await fetch(this.endpoint, {
      method: 'POST',
      headers: this.buildHeaders(),
      body: JSON.stringify(this.buildChatBody({ ...opts, stream: false })),
    });

    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new Error(`OpenAI-compatible chat 失败 (${response.status}): ${body}`);
    }

    const json = await response.json() as {
      choices: Array<{ message: { content: string } }>;
    };
    return json.choices?.[0]?.message?.content?.trim() ?? '';
  }

  async streamChat(opts: StreamChatOptions, callbacks: StreamCallbacks): Promise<void> {
    const timeoutMs = opts.timeoutMs ?? 120_000;
    const controller = new AbortController();
    let reader: any = null;
    let timedOut = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const timeoutMessage = () => `OpenAI-compatible stream 超时（${timeoutMs / 1000}秒）`;
    const clearStreamTimeout = () => {
      if (!timeout) return;
      clearTimeout(timeout);
      timeout = undefined;
    };
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeout = setTimeout(() => {
        timedOut = true;
        controller.abort();
        void reader?.cancel().catch(() => {});
        reject(new Error(timeoutMessage()));
      }, timeoutMs);
    });

    let response: Response;
    try {
      response = await Promise.race([
        fetch(this.endpoint, {
          method: 'POST',
          headers: this.buildHeaders(),
          body: JSON.stringify(this.buildChatBody({ ...opts, stream: true })),
          signal: controller.signal,
        }),
        timeoutPromise,
      ]);
    } catch (err) {
      clearStreamTimeout();
      callbacks.onError(timedOut ? timeoutMessage() : err instanceof Error ? err.message : String(err));
      return;
    }

    if (!response.ok) {
      clearStreamTimeout();
      const body = await response.text().catch(() => '');
      callbacks.onError(`chat 失败 (${response.status}): ${body}`);
      return;
    }

    reader = response.body?.getReader() ?? null;
    if (!reader) {
      clearStreamTimeout();
      callbacks.onError('响应流为空');
      return;
    }

    const decoder = new TextDecoder();
    let buffer = '';

    try {
      while (true) {
        const { done, value } = await Promise.race([reader.read(), timeoutPromise]);
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || trimmed === 'data: [DONE]') continue;
          if (!trimmed.startsWith('data: ')) continue;
          try {
            const json = JSON.parse(trimmed.slice(6));
            const token = json.choices?.[0]?.delta?.content;
            if (token) callbacks.onToken(token);
          } catch { /* skip */ }
        }
      }
    } catch (err) {
      callbacks.onError(timedOut ? timeoutMessage() : err instanceof Error ? err.message : String(err));
      return;
    } finally {
      clearStreamTimeout();
      try { reader.releaseLock(); } catch { /* ignore */ }
    }

    callbacks.onDone();
  }

  async embed(_texts: string[], _opts?: EmbedOptions): Promise<number[][]> {
    // OpenAI-compatible endpoint 需要 /embeddings 路径
    const base = this.baseUrl.replace(/\/$/, '');
    const endpoint = `${base}/embeddings`;
    const model = _opts?.model ?? 'text-embedding-3-small';

    const response = await fetch(endpoint, {
      method: 'POST',
      headers: this.buildHeaders(),
      body: JSON.stringify({
        model,
        input: _texts,
        dimensions: _opts?.dimensions,
      }),
    });

    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new Error(`embedding 失败 (${response.status}): ${body}`);
    }

    const json = await response.json() as {
      data: Array<{ index: number; embedding: number[] }>;
    };

    const ordered: number[][] = new Array(_texts.length);
    for (const item of json.data) {
      ordered[item.index] = item.embedding;
    }
    return ordered;
  }

  async generateImage(_prompt: string, _opts?: ImageGenOptions): Promise<string> {
    throw new Error('OpenAI-compatible provider 不支持图片生成');
  }
}
