/**
 * agent 工具调用的权限裁决（代码层强制，不依赖 prompt）
 *
 * - 读/搜索/思考/联网抓取：允许（agent 自身的配置里另有读黑名单，见 AgentConfig）
 * - 编辑/删除/移动：只允许落在本群工作目录内
 * - 执行 shell：由 CHAT_AGENT_EXEC 决定。只有 agent 跑在真沙盒（WSL + devin --sandbox）里才应设为 allow
 * - 其他：只允许本会话明确标识的 bot MCP 工具；未知工具不默认放行
 */

import type { AcpPermissionRequest, PermissionDecision } from './AcpClient';

export type ExecPolicy = 'deny' | 'allow';

export interface PermissionPolicyConfig {
  workspaceRoot: string;
  execPolicy: ExecPolicy;
  /** 程序维护的规则文件。保护文件本身，也拒绝对其祖先目录的整体改动。 */
  readOnlyPaths?: string[];
  /** 本群本会话唯一 MCP 服务名，防止放行个人环境里的其他连接器。 */
  mcpServerName?: string;
  /** Only set for a separately verified network namespace; localhost is then the guest itself. */
  isolatedNetwork?: boolean;
}

function normalizePath(p: string): string {
  let out = p.replace(/\\/g, '/').replace(/\/+/g, '/');
  const windowsPath = /^[a-zA-Z]:\//.test(out) || p.startsWith('\\\\') || p.startsWith('//');
  if (windowsPath) out = out.toLowerCase();
  out = out.split('/').map((part) => {
    if (!windowsPath) return part;
    // Windows 会忽略尾随空格/点；父目录变体必须保留为 ..，由 isInsideRoot 拒绝。
    if (part.includes('..') && /^[. ]+$/.test(part)) return '..';
    if (part.trimEnd() === '.') return '.';
    return part.replace(/[. ]+$/, '');
  }).filter((part) => part !== '.').join('/');
  return out.replace(/\/$/, '');
}

export function isInsideRoot(root: string, target: string): boolean {
  const r = normalizePath(root);
  const t = normalizePath(target);
  if (t.split('/').includes('..')) return false;
  return t === r || t.startsWith(r + '/');
}

function collectPaths(request: AcpPermissionRequest): string[] {
  const paths = (request.toolCall.locations ?? []).map((l) => l.path).filter(Boolean);
  const raw = request.toolCall.rawInput as Record<string, unknown> | undefined;
  if (raw && typeof raw === 'object') {
    for (const key of ['path', 'file_path', 'filePath', 'target', 'target_file', 'destination', 'new_path', 'old_path', 'source']) {
      const value = raw[key];
      if (typeof value === 'string' && value) paths.push(value);
    }
  }
  return paths;
}

/** IP 字面量是否属于本机/内网/保留地址（支持 127.1、0x7f.1、::ffff:7f00:1 等写法） */
export function isPrivateIp(ip: string): boolean {
  let host = ip.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (host.includes(':')) {
    if (host === '::' || host === '::1') return true;
    if (/^(fe8|fe9|fea|feb|fc|fd)/.test(host)) return true;
    const mapped = host.match(/^::ffff:(.+)$/);
    if (!mapped) return false;
    const tail = mapped[1];
    if (tail.includes('.')) return isPrivateIp(tail);
    const hex = tail.split(':').map((h) => parseInt(h, 16));
    if (hex.length !== 2 || hex.some((n) => !Number.isFinite(n))) return true;
    return isPrivateIp(`${hex[0] >> 8}.${hex[0] & 255}.${hex[1] >> 8}.${hex[1] & 255}`);
  }
  if (!/^[0-9a-fx.]+$/.test(host)) return false;
  // 按 inet_aton 规则解析（127.1 → 127.0.0.1）
  const parts = host.split('.').map((p) => (p.startsWith('0x') ? parseInt(p, 16) : /^0\d/.test(p) ? parseInt(p, 8) : parseInt(p, 10)));
  if (parts.length === 0 || parts.length > 4 || parts.some((n) => !Number.isFinite(n) || n < 0)) return false;
  let value = 0;
  if (parts.length === 1) value = parts[0];
  else if (parts.length === 2) value = parts[0] * 2 ** 24 + parts[1];
  else if (parts.length === 3) value = parts[0] * 2 ** 24 + parts[1] * 2 ** 16 + parts[2];
  else value = parts[0] * 2 ** 24 + parts[1] * 2 ** 16 + parts[2] * 2 ** 8 + parts[3];
  const a = Math.floor(value / 2 ** 24) & 255;
  const b = Math.floor(value / 2 ** 16) & 255;
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
}

/**
 * 本机/内网地址不许 agent 直接访问：NapCat 的 HTTP API（无 token）就在 127.0.0.1 上，
 * 被注入的 GET 请求可以绕过 bot 的外发检查直接发群消息甚至踢人。
 * 这里只看字面量（DNS 解析检查见 assertPublicUrl）；是纵深防御的一层，根本解决是给 NapCat 设 token。
 */
export function isPrivateHost(urlOrHost: string): boolean {
  let host = urlOrHost.trim().toLowerCase();
  try {
    if (/^[a-z]+:\/\//.test(host)) host = new URL(host).hostname;
  } catch { /* treat as host */ }
  host = host.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return true;
  if (/\.(nip|sslip|xip)\.io$/.test(host) || host.endsWith('.localtest.me')) return true;
  return isPrivateIp(host);
}

/** 校验一个将被 bot 或 NapCat 访问的 URL：只允许 https、公网地址（解析 DNS 后检查每个地址） */
export async function assertPublicUrl(raw: string): Promise<URL> {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error('不是合法的网址'); }
  if (url.protocol !== 'https:') throw new Error('只允许 https 图片地址');
  if (url.username || url.password) throw new Error('网址里不能带账号密码');
  if (isPrivateHost(url.hostname)) throw new Error('不能访问本机或内网地址');
  const { lookup } = await import('dns/promises');
  const addresses = await lookup(url.hostname.replace(/^\[|\]$/g, ''), { all: true }).catch(() => []);
  if (addresses.length === 0) throw new Error('域名解析失败');
  if (addresses.some((a) => isPrivateIp(a.address))) throw new Error('不能访问本机或内网地址');
  return url;
}

function fetchTarget(request: AcpPermissionRequest): string | null {
  const raw = request.toolCall.rawInput as Record<string, unknown> | undefined;
  for (const key of ['url', 'uri', 'href', 'domain', 'host']) {
    const value = raw?.[key];
    if (typeof value === 'string' && value) return value;
  }
  const title = request.toolCall.title ?? '';
  const match = title.match(/https?:\/\/[^\s"')]+/);
  return match ? match[0] : null;
}

export function decidePermission(request: AcpPermissionRequest, config: PermissionPolicyConfig): PermissionDecision {
  if (!request?.toolCall) return { allow: false, reason: 'malformed permission request' };
  const tool = request.toolCall;
  const name = tool.name ?? tool._meta?.['cognition.ai/inferenceToolName'];
  const raw = tool.rawInput as Record<string, unknown> | undefined;
  // Devin 会把 MCP 工具以精确名称报告，列表调用则报告 server_name。
  // 名称只用于匹配受控服务；真正的群权限、token和副作用仍由MCP端点校验。
  if (config.mcpServerName && typeof name === 'string'
    && (name.startsWith(`mcp__${config.mcpServerName}__`)
      || (['mcp_list_tools', 'mcp_call_tool'].includes(name) && raw?.server_name === config.mcpServerName))) {
    return { allow: true, reason: 'current group MCP server (endpoint validates scope and active turn)' };
  }
  if (name === 'skill') return { allow: false, reason: 'personal agent skills are disabled; chat skills are already in AGENTS.md' };
  if (typeof name === 'string' && (name.startsWith('mcp__') || ['mcp_list_tools', 'mcp_call_tool'].includes(name))) {
    return { allow: false, reason: 'MCP tool is not bound to the current group session' };
  }
  const kind = request.toolCall.kind ?? 'other';
  switch (kind) {
    case 'read':
    case 'search': {
      const outside = collectPaths(request).filter((p) => !isInsideRoot(config.workspaceRoot, p));
      return outside.length === 0
        ? { allow: true, reason: 'read inside workspace' }
        : { allow: false, reason: `read outside workspace: ${outside[0]}` };
    }
    case 'think':
      return { allow: true, reason: 'think is side-effect free' };
    case 'fetch': {
      const target = fetchTarget(request);
      if (target && config.isolatedNetwork) {
        try { const host = new URL(target).hostname.toLowerCase();
          if (host === 'localhost' || host === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(host)) return { allow: true, reason: 'local development service inside isolated namespace' };
        } catch { /* ordinary URL validation applies */ }
      }
      if (target && isPrivateHost(target)) return { allow: false, reason: `fetch to private network blocked: ${target}` };
      return { allow: true, reason: 'public fetch' };
    }
    case 'edit':
    case 'delete':
    case 'move': {
      const paths = collectPaths(request);
      if (paths.length === 0) return { allow: false, reason: `${kind} without a resolvable path` };
      const protectedPath = paths.find((p) => (config.readOnlyPaths ?? []).some((locked) =>
        isInsideRoot(locked, p) || isInsideRoot(p, locked),
      ));
      if (protectedPath) return { allow: false, reason: `${kind} affects a read-only rules file: ${protectedPath}` };
      const outside = paths.filter((p) => !isInsideRoot(config.workspaceRoot, p));
      return outside.length === 0
        ? { allow: true, reason: `${kind} inside workspace` }
        : { allow: false, reason: `${kind} outside workspace: ${outside[0]}` };
    }
    case 'execute':
      return config.execPolicy === 'allow'
        ? { allow: true, reason: 'exec allowed by CHAT_AGENT_EXEC=allow' }
        : { allow: false, reason: 'exec denied (CHAT_AGENT_EXEC=deny; run the agent in a sandbox to enable)' };
    case 'switch_mode':
      return { allow: false, reason: 'mode switching is controlled by the bot' };
    default:
      return { allow: false, reason: `unrecognized tool: kind=${kind}, name=${typeof name === 'string' ? name : 'unknown'}` };
  }
}
