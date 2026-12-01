/**
 * 最小 MCP Streamable-HTTP 服务端（无状态，纯 JSON 响应）
 *
 * 挂在 bot 已有的 Bun.serve 上：POST /mcp/chat/<groupId>，Bearer token 鉴权。
 * 群号写在 URL 里并由服务端绑定，agent 无法越权操作其他群（权限在代码里，不在 prompt 里）。
 *
 * 已实测 devin 的 rmcp 客户端：先尝试 2026-07-28 的 server/discover，收到 -32601 后回退到 initialize。
 */

import { createHash } from 'crypto';

export type McpContent =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };

export interface McpToolResult {
  content: McpContent[];
  isError?: boolean;
}

export interface McpToolDefinition<Ctx> {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  handler: (args: Record<string, unknown>, ctx: Ctx) => Promise<McpToolResult>;
}

export function textResult(text: string, isError = false): McpToolResult {
  return { content: [{ type: 'text', text }], isError };
}

export class ToolInputError extends Error {}
export class ToolStateError extends Error {}

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown>;
}

export class McpHttpServer<Ctx> {
  /** 仅合并尚在执行的同一RPC重传；不同请求ID始终是不同操作。 */
  private readonly pendingToolCalls = new Map<string, Promise<Record<string, unknown> | null>>();
  constructor(
    private readonly serverName: string,
    private readonly instructions: string,
    /** 根据请求解析上下文（鉴权失败返回 null） */
    private readonly resolveContext: (req: Request, url: URL) => Ctx | null,
    /** 当前上下文可用的工具（顺序必须稳定，保护 prompt cache） */
    private readonly toolsFor: (ctx: Ctx) => Array<McpToolDefinition<Ctx>>,
    private readonly onToolCall?: (ctx: Ctx, name: string, args: Record<string, unknown>, result: McpToolResult, ms: number) => void,
  ) {}

  async handle(req: Request, url: URL, onAuthenticated?: () => void): Promise<Response> {
    if (req.method === 'GET') return new Response('SSE stream not supported', { status: 405 });
    if (req.method === 'DELETE') return new Response(null, { status: 200 });
    if (req.method !== 'POST') return new Response(null, { status: 405 });

    let ctx = this.resolveContext(req, url);
    if (!ctx) return new Response('unauthorized', { status: 401 });

    let body: JsonRpcMessage | JsonRpcMessage[];
    try {
      body = await req.json() as JsonRpcMessage | JsonRpcMessage[];
    } catch {
      return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }, { status: 400 });
    }

    // 读取请求体期间会话可能被重置；不能让先前通过的旧token借新轮次执行。
    ctx = this.resolveContext(req, url);
    if (!ctx) return new Response('unauthorized', { status: 401 });
    // Host transports may stop their idle timer only after authorization and the bounded request body.
    // Tool work is still bounded by the active turn and each tool's own cancellation deadline.
    onAuthenticated?.();
    const scope = `${url.pathname}\n${req.headers?.get('authorization') ?? ''}`;

    if (Array.isArray(body)) {
      const results = (await Promise.all(body.map((m) => this.dispatchMessage(m, ctx, scope)))).filter((r) => r !== null);
      return results.length > 0 ? Response.json(results) : new Response(null, { status: 202 });
    }
    const result = await this.dispatchMessage(body, ctx, scope);
    return result ? Response.json(result) : new Response(null, { status: 202 });
  }

  private dispatchMessage(message: JsonRpcMessage, ctx: Ctx, scope: string): Promise<Record<string, unknown> | null> {
    if (message.method !== 'tools/call' || message.id === undefined || message.id === null) return this.handleMessage(message, ctx);
    const key = createHash('sha256').update(JSON.stringify([scope, message.id, message.params])).digest('hex');
    const pending = this.pendingToolCalls.get(key);
    if (pending) return pending;
    const operation = this.handleMessage(message, ctx);
    this.pendingToolCalls.set(key, operation);
    void operation.finally(() => {
      if (this.pendingToolCalls.get(key) === operation) this.pendingToolCalls.delete(key);
    }).catch(() => {});
    return operation;
  }

  private async handleMessage(message: JsonRpcMessage, ctx: Ctx): Promise<Record<string, unknown> | null> {
    const id = message.id;
    const method = message.method ?? '';
    if (id === undefined || id === null) return null; // notification

    const ok = (result: unknown) => ({ jsonrpc: '2.0', id, result });
    const fail = (code: number, msg: string) => ({ jsonrpc: '2.0', id, error: { code, message: msg } });

    switch (method) {
      case 'initialize':
        return ok({
          protocolVersion: typeof message.params?.protocolVersion === 'string' ? message.params.protocolVersion : '2025-06-18',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: this.serverName, version: '1.0.0' },
          instructions: this.instructions,
        });
      case 'ping':
        return ok({});
      case 'tools/list':
        return ok({
          tools: this.toolsFor(ctx).map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
        });
      case 'tools/call': {
        const name = String(message.params?.name ?? '');
        const args = (message.params?.arguments ?? {}) as Record<string, unknown>;
        const tool = this.toolsFor(ctx).find((t) => t.name === name);
        if (!tool) return ok(textResult(`未知工具: ${name}`, true));
        const started = Date.now();
        let result: McpToolResult;
        try {
          result = await tool.handler(args, ctx);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          result = textResult(err instanceof ToolInputError ? `参数错误: ${msg}` : err instanceof ToolStateError ? `状态变化: ${msg}` : `工具执行失败: ${msg}`, true);
        }
        this.onToolCall?.(ctx, name, args, result, Date.now() - started);
        return ok(result);
      }
      case 'resources/list':
        return ok({ resources: [] });
      case 'prompts/list':
        return ok({ prompts: [] });
      default:
        return fail(-32601, `method not found: ${method}`);
    }
  }
}
