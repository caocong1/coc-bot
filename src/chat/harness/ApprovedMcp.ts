import { readFileSync } from 'fs';
import { resolve } from 'path';
import { createHash } from 'crypto';
import { assertPublicUrl } from '../acp/PermissionPolicy';
import { fingerprint } from './ToolEffects';
import { HarnessError } from './HarnessError';
export interface ApprovedServer { id: string; version: string; url: string; groups: number[]; bearerEnv?: string;
  tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown>; replay?: 'read_only' | 'never' }>; sha256: string }
function checkArguments(schema: Record<string, any>, value: unknown, path = 'arguments', depth = 0): void {
  const invalid = () => { throw new HarnessError('INVALID_ARGUMENTS', 'input', `MCP 参数 ${path} 不符合运营者 schema；先按工具定义修正，尚未提交外部操作`); };
  if (depth > 16) invalid();
  const types = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : [];
  if (types.length && !types.some((t: string) => t === 'null' ? value === null : t === 'array' ? Array.isArray(value) : t === 'object' ? value !== null && typeof value === 'object' && !Array.isArray(value)
    : t === 'integer' ? Number.isSafeInteger(value) : t === 'number' ? typeof value === 'number' && Number.isFinite(value) : typeof value === t)) invalid();
  if (Array.isArray(schema.enum) && !schema.enum.some((x: unknown) => fingerprint(x) === fingerprint(value))) invalid();
  if ('const' in schema && fingerprint(schema.const) !== fingerprint(value)) invalid();
  if (typeof value === 'string' && (schema.minLength !== undefined && value.length < schema.minLength || schema.maxLength !== undefined && value.length > schema.maxLength)) invalid();
  if (typeof value === 'number' && (schema.minimum !== undefined && value < schema.minimum || schema.maximum !== undefined && value > schema.maximum)) invalid();
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems || schema.maxItems !== undefined && value.length > schema.maxItems) invalid();
    if (schema.items && typeof schema.items === 'object') value.forEach((item, i) => checkArguments(schema.items, item, `${path}[${i}]`, depth + 1));
  } else if (value && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    if (Array.isArray(schema.required) && schema.required.some((key: string) => !Object.hasOwn(object, key))) invalid();
    for (const [key, field] of Object.entries(object)) {
      const child = schema.properties?.[key];
      if (child && typeof child === 'object') checkArguments(child, field, `${path}.${key}`, depth + 1);
      else if (schema.additionalProperties === false) invalid();
    }
  }
}
/** Operator-installed tools only. Remote discovery cannot add names or permissions. */
export class ApprovedMcp {
  private sessions = new Map<string, Promise<{ id?: string }>>();
  private requestId = 2;
  constructor(private catalog = resolve(import.meta.dir, '../task-tools/catalog.json'), private send = fetch, private checkUrl = assertPublicUrl) {}
  servers(groupId: number): ApprovedServer[] {
    const value = JSON.parse(readFileSync(this.catalog, 'utf8')) as { servers: ApprovedServer[] };
    if (!Array.isArray(value.servers) || value.servers.length > 16) throw new Error('无效已审核 MCP 目录');
    const ids = new Set<string>();
    return value.servers.filter((server) => {
      if (!/^[a-z][a-z0-9_]{0,30}$/.test(server.id) || ids.has(server.id) || !/^\d+\.\d+\.\d+$/.test(server.version)
        || !Array.isArray(server.groups) || server.groups.some((id) => !Number.isSafeInteger(id) || id <= 0)
        || !Array.isArray(server.tools) || server.tools.length > 32 || server.tools.some((t) => !/^[a-zA-Z0-9_-]{1,64}$/.test(t.name) || !t.description || !t.inputSchema
          || t.replay !== undefined && !['read_only', 'never'].includes(t.replay) || Object.hasOwn((t.inputSchema?.properties || {}) as object, '_harness_request_key'))
        || new Set(server.tools.map((t) => t.name)).size !== server.tools.length
        || createHash('sha256').update(JSON.stringify(server.tools)).digest('hex') !== server.sha256
        || (server.bearerEnv && !/^CHAT_MCP_[A-Z0-9_]{1,70}$/.test(server.bearerEnv))) throw new Error('MCP 包的版本、权限或工具哈希无效');
      const url = new URL(server.url);
      if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.port && url.port !== '443') throw new Error('MCP 仅允许运营者指定的 HTTPS 服务');
      ids.add(server.id); return server.groups.includes(groupId);
    }).sort((a, b) => a.id.localeCompare(b.id));
  }
  definitions(groupId: number, snapshot = this.servers(groupId)) {
    return snapshot.flatMap((s) => s.tools.map((t) => ({ name: `ext_${s.id}__${t.name}`,
      description: `[运营者审核 MCP ${s.id}@${s.version}，只作用于已授权外部账户] ${t.description}` + (t.replay === 'read_only' ? '' : ' 提交操作需 _harness_request_key 稳定键；同键重试返回原回执，结果不确定时先核对外部状态。'),
      inputSchema: t.replay === 'read_only' ? t.inputSchema : { ...t.inputSchema, type: 'object', properties: { ...(t.inputSchema.properties as object || {}),
        _harness_request_key: { type: 'string', minLength: 1, maxLength: 100, pattern: '^[a-zA-Z0-9:_.-]+$', description: 'Stable key for this logical external mutation, reused on retries' } },
        required: [...new Set([...(t.inputSchema.required as string[] || []), '_harness_request_key'])] } }))).sort((a, b) => a.name.localeCompare(b.name));
  }
  prepare(groupId: number, tool: string, args: Record<string, unknown>, snapshot = this.servers(groupId)) {
    const server = snapshot.find((s) => s.tools.some((t) => `ext_${s.id}__${t.name}` === tool));
    const current = this.servers(groupId).find((s) => s.id === server?.id);
    if (!server || !current || fingerprint(server) !== fingerprint(current)) throw new HarnessError('CATALOG_CHANGED', 'policy', '本群未获授权使用此 MCP 工具，或运行中的工具目录已改变；不能沿用旧工具授权');
    if (!args || typeof args !== 'object' || Array.isArray(args) || JSON.stringify(args).length > 64000) throw new HarnessError('INVALID_ARGUMENTS', 'input', 'MCP 参数必须是有界 JSON 对象');
    const definition = server.tools.find((t) => `ext_${server.id}__${t.name}` === tool)!;
    const { _harness_request_key, ...clean } = args;
    if (definition.replay !== 'read_only' && (typeof _harness_request_key !== 'string' || !/^[a-zA-Z0-9:_.-]{1,100}$/.test(_harness_request_key))) throw new HarnessError('MISSING_OPERATION_KEY', 'input', '外部修改需要稳定的 _harness_request_key，例如 task-123:create-issue；重试沿用同一个键');
    checkArguments(definition.inputSchema, clean);
    return { server, definition, args: clean, key: _harness_request_key as string, hash: fingerprint({ server, tool, args: clean }) };
  }
  async call(groupId: number, tool: string, args: Record<string, unknown>, options: { snapshot?: ApprovedServer[]; beforeSend?: () => void; signal?: AbortSignal } = {}): Promise<unknown> {
    const prepared = this.prepare(groupId, tool, args, options.snapshot);
    const { server } = prepared;
    const key = `${groupId}:${fingerprint(server)}:${fingerprint(server.bearerEnv ? process.env[server.bearerEnv] || '' : '')}`;
    const beforeSend = () => { this.prepare(groupId, tool, args, options.snapshot); options.signal?.throwIfAborted(); options.beforeSend?.(); };
    let session = this.sessions.get(key);
    if (!session) {
      session = (async () => { const response = await this.rpc(server, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {
        protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'coc-bot-scoped-tools', version: '1.0.0' } } }, undefined, beforeSend, options.signal);
        if (response.body?.error || !response.body?.result) throw new HarnessError('MCP_INITIALIZE_FAILED', 'dependency', '已审核 MCP 初始化失败');
        await this.rpc(server, { jsonrpc: '2.0', method: 'notifications/initialized' }, response.sessionId, beforeSend, options.signal); return { id: response.sessionId }; })();
      this.sessions.set(key, session); void session.catch(() => this.sessions.delete(key));
    }
    const handle = await session;
    const response = await this.rpc(server, { jsonrpc: '2.0', id: this.requestId++, method: 'tools/call', params: {
      name: tool.slice(`ext_${server.id}__`.length), arguments: prepared.args } }, handle.id, beforeSend, options.signal);
    if (response.body?.error || !response.body?.result || typeof response.body.result !== 'object') throw new HarnessError('MCP_REMOTE_ERROR', 'dependency', '已审核 MCP 服务报告失败或缺少有效回执');
    return response.body?.result;
  }
  private async rpc(server: ApprovedServer, message: unknown, sessionId?: string, beforeSend?: () => void, signal?: AbortSignal): Promise<{ body: any; sessionId?: string }> {
    await this.checkUrl(server.url);
    const auth = server.bearerEnv ? process.env[server.bearerEnv] : undefined;
    if (server.bearerEnv && !auth) throw new HarnessError('MCP_CREDENTIAL_UNAVAILABLE', 'policy', '已审核 MCP 尚未配置专用账户凭据');
    const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18' };
    if (auth) headers.authorization = `Bearer ${auth}`;
    if (sessionId) headers['mcp-session-id'] = sessionId;
    beforeSend?.();
    const response = await this.send(server.url, { method: 'POST', headers, body: JSON.stringify(message), redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000) });
    if (!response.ok) throw new HarnessError('MCP_HTTP_ERROR', 'dependency', `已审核 MCP 返回 HTTP ${response.status}`, response.status === 429 || response.status >= 500);
    let text = ''; const reader = response.body?.getReader(); const decoder = new TextDecoder();
    const isStream = response.headers.get('content-type')?.includes('text/event-stream');
    const requestId = (message as { id?: unknown }).id;
    const matchingEvent = (source: string): string | undefined => {
      for (const block of source.replaceAll('\r\n', '\n').split('\n\n').slice(0, -1)) {
        const data = block.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
        if (!data) continue;
        const value = JSON.parse(data);
        if (value.id === requestId && ('result' in value || 'error' in value)) return data;
      }
    };
    try { if (reader) while (true) { const chunk = await reader.read(); if (chunk.done) { text += decoder.decode(); break; } text += decoder.decode(chunk.value, { stream: true });
      if (text.length > 256000) throw new HarnessError('MCP_RESULT_TOO_LARGE', 'dependency', 'MCP 返回超过限制');
      if (isStream && matchingEvent(text)) break;
    } } finally { await reader?.cancel(); }
    if (auth) text = text.replaceAll(auth, '[已隐藏 MCP 凭据]');
    let body: any = null;
    if (text.trim()) {
      if (isStream) {
        const event = matchingEvent(text + '\n\n');
        if (!event) throw new HarnessError('MCP_RESULT_MISSING', 'dependency', 'MCP 流缺少本次请求的结果'); body = JSON.parse(event);
      } else body = JSON.parse(text);
    }
    if (requestId !== undefined && (!body || body.id !== requestId || body.jsonrpc !== '2.0')) throw new HarnessError('MCP_RESPONSE_MISMATCH', 'dependency', 'MCP 响应未绑定本次请求');
    const id = response.headers.get('mcp-session-id') || undefined;
    if (id && (id.length > 200 || /[\r\n]/.test(id))) throw new Error('无效 MCP 会话标识');
    return { body, sessionId: id };
  }
}
