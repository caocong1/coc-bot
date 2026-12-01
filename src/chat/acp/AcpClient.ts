/**
 * Agent Client Protocol (ACP) 客户端 —— 通过 stdio JSON-RPC 驱动一个外部 agent 进程
 *
 * 已用 devin acp 实测：initialize → session/new(mcpServers) → session/prompt → session/update 流，
 * session/set_config_option 可随时切换 thought_level / model / mode，session/load 可恢复长会话。
 * 不绑定具体 agent：任何实现 ACP 的 CLI（devin、opencode、qwen-code、gemini 等）都能接入。
 */

import { appendFileSync, mkdirSync } from 'fs';
import { dirname } from 'path';
import { runtimeDiagnostic, type RuntimeDiagnostic } from '../RuntimeMemory';

/** 可来自本机进程或经过鉴权的隔离 Worker，保持同一 ACP 协议实现。 */
export interface AcpProcess {
  stdin: { write(data: string): unknown; flush(): unknown };
  stdout: AsyncIterable<Uint8Array>; stderr: AsyncIterable<Uint8Array>;
  exited: Promise<number | null>; readonly exitCode: number | null; readonly killed: boolean;
  readonly metadata?: Record<string, unknown>;
  kill(): void;
}

export interface AcpConfigOption {
  id: string;
  name?: string;
  category?: string;
  type?: string;
  currentValue?: string;
  options?: Array<{ value: string; name?: string }>;
}

export interface AcpSessionInfo {
  sessionId: string;
  configOptions: AcpConfigOption[];
}

export interface AcpToolCallInfo {
  toolCallId?: string;
  name?: string;
  title?: string;
  kind?: string;
  status?: string;
  rawInput?: unknown;
  locations?: Array<{ path: string; line?: number }>;
  _meta?: Record<string, unknown>;
}

export interface AcpPermissionRequest {
  sessionId: string;
  toolCall: AcpToolCallInfo;
  options: Array<{ optionId: string; name?: string; kind: string }>;
}

export interface PermissionDecision {
  allow: boolean;
  reason: string;
}

export type AcpContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };

export interface AcpUpdate extends AcpToolCallInfo {
  sessionUpdate: string;
  [key: string]: unknown;
}

export type AcpMcpServer = {
  type: 'http';
  name: string;
  url: string;
  headers: Array<{ name: string; value: string }>;
} | { name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> };

export interface AcpClientOptions {
  command: string[];
  spawn?: () => Promise<AcpProcess>;
  env?: Record<string, string>;
  logFile?: string;
  onPermission: (request: AcpPermissionRequest) => PermissionDecision | Promise<PermissionDecision>;
  requestTimeoutMs?: number;
  redactLog?: (line: string) => string;
  onDiagnostic?: (event: RuntimeDiagnostic) => void;
}

interface Pending {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
  method: string;
}

export class AcpError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) {
    super(message);
    this.name = 'AcpError';
  }

  get retryable(): boolean {
    const data = this.data as Record<string, unknown> | undefined;
    return data?.['cognition.ai/retryable'] === true;
  }
}

export class AcpRequestTimeoutError extends Error {
  constructor(readonly method: string, readonly timeoutMs: number) {
    super(`ACP request ${method} timed out after ${timeoutMs}ms`);
    this.name = 'AcpRequestTimeoutError';
  }
}

export class AcpClient {
  private proc: AcpProcess | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly updateListeners = new Map<string, (update: AcpUpdate) => void>();
  /** ACP permission 携带的是 ToolCallUpdate，可能只有 ID；须合并本轮此前的工具元数据。 */
  private readonly toolCalls = new Map<string, Map<string, AcpToolCallInfo>>();
  private readonly cancelledSessions = new Set<string>();
  private readonly configOptions = new Map<string, AcpConfigOption[]>();
  private exitListeners: Array<(code: number | null) => void> = [];
  private stopping = false;
  private processGeneration = 0;
  agentInfo: Record<string, unknown> = {};
  agentCapabilities: Record<string, any> = {};

  constructor(private readonly opts: AcpClientOptions) {}

  get alive(): boolean {
    return this.proc !== null && this.proc.exitCode === null && !this.proc.killed;
  }

  onExit(listener: (code: number | null) => void): void {
    this.exitListeners.push(listener);
  }

  async start(): Promise<void> {
    if (this.alive) return;
    this.stopping = false;
    const generation = ++this.processGeneration;
    this.log(`spawn: ${this.opts.command.join(' ')}`);
    const proc = this.opts.spawn ? await this.opts.spawn() : Bun.spawn(this.opts.command, {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, ...(this.opts.env ?? {}) },
    });
    this.proc = proc;
    void this.readStdout(proc);
    void this.readStderr(proc, generation);
    void proc.exited.then((code) => {
      this.log(`agent process ${this.stopping ? 'stopped' : 'exited'} (code=${code})`);
      if (this.proc === proc) this.proc = null;
      for (const [id, p] of this.pending) {
        if (p.timer) clearTimeout(p.timer);
        p.reject(new Error(`ACP agent exited (code=${code}) while waiting for ${p.method}`));
        this.pending.delete(id);
      }
      if (!this.stopping) for (const listener of this.exitListeners) listener(code);
    });

    const init = await this.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'coc-bot-chat', version: '1.0.0' },
    });
    this.agentInfo = (init?.agentInfo as Record<string, unknown>) ?? {};
    this.agentCapabilities = (init?.agentCapabilities as Record<string, any>) ?? {};
    this.log(`initialized: agent=${JSON.stringify(this.agentInfo)} loadSession=${Boolean(this.agentCapabilities.loadSession)}`);
  }

  stop(): void {
    this.stopping = true;
    this.toolCalls.clear();
    this.cancelledSessions.clear();
    try { this.proc?.kill(); } catch { /* ignore */ }
    this.proc = null;
  }

  async newSession(cwd: string, mcpServers: AcpMcpServer[]): Promise<AcpSessionInfo> {
    const result = await this.request('session/new', { cwd, mcpServers });
    const info: AcpSessionInfo = { sessionId: String(result.sessionId), configOptions: (result.configOptions as AcpConfigOption[]) ?? [] };
    this.configOptions.set(info.sessionId, info.configOptions);
    return info;
  }

  /** 恢复已有会话。agent 会通过 session/update 重放历史，此期间没有监听者，直接丢弃。 */
  async loadSession(sessionId: string, cwd: string, mcpServers: AcpMcpServer[]): Promise<AcpSessionInfo> {
    if (!this.agentCapabilities.loadSession) throw new Error('agent does not support session/load');
    const result = await this.request('session/load', { sessionId, cwd, mcpServers }, 120_000);
    const configOptions = (result?.configOptions as AcpConfigOption[]) ?? this.configOptions.get(sessionId) ?? [];
    this.configOptions.set(sessionId, configOptions);
    return { sessionId, configOptions };
  }

  getConfigOptions(sessionId: string): AcpConfigOption[] {
    return this.configOptions.get(sessionId) ?? [];
  }

  /** 释放一次性复核会话的本地缓存；仅在已完成且agent声明支持时清理远端会话列表。 */
  async releaseSession(sessionId: string, completed: boolean): Promise<void> {
    this.configOptions.delete(sessionId);
    if (completed && this.agentCapabilities.sessionCapabilities?.delete != null) {
      try { await this.request('session/delete', { sessionId }, 5_000); }
      catch { /* 不把可选历史清理失败误当成内容验证失败；ACP删除也不保证物理擦除。 */ }
    }
  }

  async setConfigOption(sessionId: string, configId: string, value: string): Promise<AcpConfigOption[]> {
    const result = await this.request('session/set_config_option', { sessionId, configId, value });
    const options = (result?.configOptions as AcpConfigOption[]) ?? this.configOptions.get(sessionId) ?? [];
    this.configOptions.set(sessionId, options);
    return options;
  }

  /** 发送一轮 prompt，返回 stopReason。onUpdate 接收本轮的 session/update 流。 */
  async prompt(sessionId: string, blocks: AcpContentBlock[], onUpdate: (update: AcpUpdate) => void, timeoutMs = 0): Promise<string> {
    this.updateListeners.set(sessionId, onUpdate);
    const calls = new Map<string, AcpToolCallInfo>();
    this.toolCalls.set(sessionId, calls);
    this.cancelledSessions.delete(sessionId);
    try {
      const result = await this.request('session/prompt', { sessionId, prompt: blocks }, timeoutMs);
      return String(result?.stopReason ?? 'unknown');
    } finally {
      if (this.updateListeners.get(sessionId) === onUpdate) this.updateListeners.delete(sessionId);
      if (this.toolCalls.get(sessionId) === calls) {
        this.toolCalls.delete(sessionId);
        this.cancelledSessions.delete(sessionId);
      }
    }
  }

  cancel(sessionId: string): void {
    if (this.toolCalls.has(sessionId)) this.cancelledSessions.add(sessionId);
    this.notify('session/cancel', { sessionId });
  }

  /* ─── JSON-RPC plumbing ─── */

  private request(method: string, params: unknown, timeoutMs = this.opts.requestTimeoutMs ?? 60_000): Promise<any> {
    if (!this.proc) return Promise.reject(new Error('ACP agent not running'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const entry: Pending = { resolve, reject, method };
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new AcpRequestTimeoutError(method, timeoutMs));
        }, timeoutMs);
      }
      this.pending.set(id, entry);
      const error = this.write({ jsonrpc: '2.0', id, method, params });
      if (error) {
        this.pending.delete(id);
        if (entry.timer) clearTimeout(entry.timer);
        reject(error);
      }
    });
  }

  private notify(method: string, params: unknown): void {
    if (this.proc) this.write({ jsonrpc: '2.0', method, params });
  }

  private respond(id: number | string, result: unknown): void {
    this.write({ jsonrpc: '2.0', id, result });
  }

  private respondError(id: number | string, code: number, message: string): void {
    this.write({ jsonrpc: '2.0', id, error: { code, message } });
  }

  private write(message: unknown): Error | undefined {
    try {
      this.proc?.stdin.write(JSON.stringify(message) + '\n');
      this.proc?.stdin.flush();
    } catch (err) {
      this.log(`write failed: ${err instanceof Error ? err.message : err}`);
      return err instanceof Error ? err : new Error(String(err));
    }
  }

  private async readStdout(proc: AcpProcess): Promise<void> {
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of proc.stdout) {
      buffer += decoder.decode(chunk, { stream: true });
      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        let message: any;
        try { message = JSON.parse(line); } catch { this.log(`non-JSON stdout: ${line.slice(0, 200)}`); continue; }
        if (!message || typeof message !== 'object') continue;
        try {
          this.dispatch(message);
        } catch (err) {
          this.log(`dispatch error: ${err instanceof Error ? err.message : err}`);
        }
      }
    }
  }

  private async readStderr(proc: AcpProcess, generation: number): Promise<void> {
    const decoder = new TextDecoder();
    let buffer = '';
    const consume = (line: string) => {
      if (generation === this.processGeneration && !this.stopping && this.opts.onDiagnostic) {
        const event = runtimeDiagnostic(line.trimEnd());
        if (event) {
          try { this.opts.onDiagnostic(event); }
          catch { /* Observation must not break the agent protocol. */ }
        }
      }
      if (/\b(WARN|ERROR)\b/.test(line) && !/MessageChain tree duplication|analytics/.test(line)) this.log(`[agent] ${line.slice(0, 500)}`);
    };
    for await (const chunk of proc.stderr) {
      buffer += decoder.decode(chunk, { stream: true });
      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        consume(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
      }
      if (buffer.length > 65536) buffer = buffer.slice(-65536);
    }
    buffer += decoder.decode();
    if (buffer) consume(buffer);
  }

  private dispatch(message: any): void {
    // 响应
    if (message.id !== undefined && message.method === undefined) {
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      if (entry.timer) clearTimeout(entry.timer);
      if (message.error) entry.reject(new AcpError(message.error.code ?? -1, message.error.message ?? 'ACP error', message.error.data));
      else entry.resolve(message.result);
      return;
    }

    // 通知
    if (message.id === undefined) {
      if (message.method === 'session/update') {
        const sessionId = String(message.params?.sessionId ?? '');
        const update = message.params?.update as AcpUpdate | undefined;
        if (!update) return;
        if (update.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
          this.configOptions.set(sessionId, update.configOptions as AcpConfigOption[]);
        }
        if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
          this.mergeToolCall(sessionId, update);
        }
        this.updateListeners.get(sessionId)?.(update);
      }
      return;
    }

    // agent → client 请求
    if (message.method === 'session/request_permission') {
      void this.handlePermission(message.id, message.params as AcpPermissionRequest);
      return;
    }
    this.respondError(message.id, -32601, `client does not support ${message.method}`);
  }

  private mergeToolCall(sessionId: string, update: AcpToolCallInfo): AcpToolCallInfo {
    const calls = this.toolCalls.get(sessionId);
    const key = update?.toolCallId;
    if (typeof key !== 'string') return update;
    // 协议中的 omitted/null 表示保留此前值，不能把先前的 kind/rawInput 清空。
    const fields = ['toolCallId', 'name', 'title', 'kind', 'status', 'rawInput', 'locations', '_meta'];
    const present = Object.fromEntries(Object.entries(update).filter(([field, value]) => fields.includes(field) && value !== null && value !== undefined));
    const previous = calls?.get(key);
    const merged = { ...previous, ...present, _meta: { ...previous?._meta, ...update._meta } } as AcpToolCallInfo;
    calls?.set(key, merged);
    return merged;
  }

  private async handlePermission(id: number | string, request: AcpPermissionRequest): Promise<void> {
    const calls = this.toolCalls.get(request?.sessionId);
    const cancelled = () => !calls || this.toolCalls.get(request?.sessionId) !== calls || this.cancelledSessions.has(request?.sessionId);
    if (cancelled()) {
      this.respond(id, { outcome: { outcome: 'cancelled' } });
      return;
    }
    request = { ...request, toolCall: this.mergeToolCall(request.sessionId, request.toolCall) };
    let decision: PermissionDecision;
    try {
      decision = await this.opts.onPermission(request);
    } catch (err) {
      decision = { allow: false, reason: `policy error: ${err instanceof Error ? err.message : err}` };
    }
    if (cancelled()) {
      this.respond(id, { outcome: { outcome: 'cancelled' } });
      return;
    }
    const options = Array.isArray(request?.options) ? request.options : [];
    const pick = (kinds: string[]) => options.find((o) => o && kinds.includes(o.kind));
    const option = decision.allow
      ? pick(['allow_once']) ?? pick(['allow_always'])
      : pick(['reject_once']) ?? pick(['reject_always']);
    this.log(`permission ${decision.allow ? 'ALLOW' : 'DENY'} kind=${request?.toolCall?.kind ?? '?'} title=${String(request?.toolCall?.title ?? '').slice(0, 120)} reason=${decision.reason}`);
    if (option) this.respond(id, { outcome: { outcome: 'selected', optionId: option.optionId } });
    else this.respond(id, { outcome: { outcome: 'cancelled' } });
  }

  private log(line: string): void {
    line = this.opts.redactLog?.(line) ?? line;
    const stamped = `[${new Date().toISOString()}] ${line}`;
    if (this.opts.logFile) {
      try {
        mkdirSync(dirname(this.opts.logFile), { recursive: true });
        appendFileSync(this.opts.logFile, stamped + '\n');
      } catch { /* ignore */ }
    }
    if (/exited|failed|DENY|ERROR|timed out/.test(line)) console.log(`[ChatAgent] ${line.slice(0, 300)}`);
  }
}
