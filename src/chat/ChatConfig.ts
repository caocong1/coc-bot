/**
 * 聊天模式配置（全部来自环境变量，见 .env.example 的「聊天模式」一节）
 */

import { existsSync, mkdirSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { join, resolve } from 'path';
import { isThinkingLevel, type ThinkingLevel } from './ChatTypes';
import type { ExecPolicy } from './acp/PermissionPolicy';
import { configuredAgentProxy } from './ProxyUtil';

export const DEFAULT_DEVIN_MODEL = 'swe-2-1';

export interface ChatConfig {
  enabled: boolean;
  /** 启动 ACP agent 的完整命令 */
  command: string[];
  /** 是否是 devin（决定是否生成 devin 专用配置文件） */
  isDevin: boolean;
  /** agent 模型，默认使用 Devin SWE-2.1 */
  model: string;
  /** agent 会话模式（devin: accept-edits = 工作区内编辑自动通过，其余走权限回调） */
  agentMode: string;
  dataDir: string;
  workspaceRoot: string;
  /** 宿主路径 → agent 看到的路径（agent 跑在 WSL 里时需要） */
  pathMap: { host: string; agent: string } | null;
  execPolicy: ExecPolicy;
  /** agent 进程代理（默认 Clash 127.0.0.1:7897，端口不通时用系统设置）；null = 显式关闭代理 */
  agentProxy: string | null;
  defaultThinking: ThinkingLevel;
  sleepThinking: ThinkingLevel;
  mcpBaseUrl: string;
  admins: Set<number>;
  maxMessagesPerMinute: number;
  maxMessagesPerTurn: number;
  sleepHour: number;
  sessionMaxTurns: number;
  turnTimeoutMs: number;
  timezone: string;
  typingDelay: boolean;
  /** 独立复核待发文字、图像和音频；检查失败不视为通过。 */
  replyReview: boolean;
  /** Independent final decision. Codex unavailability/quota never falls back to a weaker PASS. */
  replyReviewEngine: 'codex' | 'swe';
  backfillCount: number;
  agentLogFile: string;
  /** 说话准则（可编辑的提示词文件，写进 AGENTS.md） */
  guidelinesFile: string;
}

function envInt(name: string, fallback: number, min = 0): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= min ? Math.floor(n) : fallback;
}

function envLevel(name: string, fallback: ThinkingLevel): ThinkingLevel {
  const v = process.env[name]?.trim().toLowerCase();
  return isThinkingLevel(v) ? v : fallback;
}

function validTimezone(tz: string | undefined): string {
  if (!tz) return 'Asia/Shanghai';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    console.warn(`[Chat] CHAT_TIMEZONE=${tz} 无效，使用 Asia/Shanghai`);
    return 'Asia/Shanghai';
  }
}

function defaultDevinBinary(): string {
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local');
    const candidate = join(local, 'devin', 'cli', 'bin', 'devin.exe');
    if (existsSync(candidate)) return candidate;
  }
  return 'devin';
}

function parseCommand(raw: string | undefined): string[] | null {
  if (!raw?.trim()) return null;
  const trimmed = raw.trim();
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed) && parsed.every((x) => typeof x === 'string') && parsed.length > 0) return parsed;
    } catch { /* fallthrough */ }
  }
  return trimmed.split(/\s+/);
}

export function loadChatConfig(serverPort: number): ChatConfig {
  const dataDir = resolve(process.env.CHAT_DATA_DIR ?? './data/chat');
  const workspaceRoot = join(dataDir, 'workspaces');
  const agentLogFile = resolve('./data/logs/chat-agent.log');
  const model = process.env.CHAT_AGENT_MODEL?.trim() || DEFAULT_DEVIN_MODEL;
  const devinConfigPath = join(dataDir, 'devin-config.json');

  const custom = parseCommand(process.env.CHAT_AGENT_COMMAND);
  const command = custom ?? [defaultDevinBinary(), '--config', devinConfigPath, 'acp', '--model', model];
  const isDevin = /devin(\.exe)?$/i.test(command[0]) || command.some((c) => /(^|[\\/])devin(\.exe)?$/i.test(c));

  let pathMap: ChatConfig['pathMap'] = null;
  const rawMap = process.env.CHAT_AGENT_PATH_MAP?.trim();
  if (rawMap && rawMap.includes('=>')) {
    const [host, agent] = rawMap.split('=>').map((s) => s.trim());
    if (host && agent) pathMap = { host, agent };
  }

  const admins = new Set(
    (process.env.CHAT_ADMINS ?? '').split(/[,，\s]+/).map((s) => Number(s.trim())).filter((n) => Number.isFinite(n) && n > 0),
  );

  return {
    enabled: (process.env.CHAT_AGENT_ENABLED ?? 'true').toLowerCase() !== 'false',
    command,
    isDevin,
    model,
    agentMode: process.env.CHAT_AGENT_MODE?.trim() || 'accept-edits',
    dataDir,
    workspaceRoot,
    pathMap,
    execPolicy: process.env.CHAT_AGENT_EXEC?.trim().toLowerCase() === 'allow' ? 'allow' : 'deny',
    agentProxy: configuredAgentProxy(),
    defaultThinking: envLevel('CHAT_THINKING_DEFAULT', 'medium'),
    sleepThinking: envLevel('CHAT_THINKING_SLEEP', 'high'),
    mcpBaseUrl: (process.env.CHAT_MCP_BASE_URL?.trim() || `http://127.0.0.1:${serverPort}`).replace(/\/+$/, ''),
    admins,
    maxMessagesPerMinute: envInt('CHAT_MAX_MSGS_PER_MIN', 8, 1),
    maxMessagesPerTurn: envInt('CHAT_MAX_MSGS_PER_TURN', 6, 1),
    sleepHour: envInt('CHAT_SLEEP_HOUR', 4, 0) % 24,
    sessionMaxTurns: envInt('CHAT_SESSION_MAX_TURNS', 400, 20),
    // Codex 画图可能要好几分钟，轮次超时要留足
    turnTimeoutMs: envInt('CHAT_TURN_TIMEOUT_MS', 480_000, 30_000),
    timezone: validTimezone(process.env.CHAT_TIMEZONE?.trim()),
    typingDelay: (process.env.CHAT_TYPING_DELAY ?? 'true').toLowerCase() !== 'false',
    replyReview: (process.env.CHAT_REPLY_REVIEW ?? 'true').toLowerCase() !== 'false',
    replyReviewEngine: process.env.CHAT_REPLY_REVIEW_ENGINE?.trim().toLowerCase() === 'swe' ? 'swe' : 'codex',
    backfillCount: envInt('CHAT_BACKFILL_COUNT', 150, 0),
    agentLogFile,
    guidelinesFile: join(dataDir, 'guidelines.md'),
  };
}

export function toAgentPath(config: ChatConfig, hostPath: string): string {
  if (!config.pathMap) return hostPath;
  const normalizedHost = hostPath.replace(/\\/g, '/');
  const prefix = config.pathMap.host.replace(/\\/g, '/');
  if (normalizedHost.toLowerCase().startsWith(prefix.toLowerCase())) {
    return config.pathMap.agent.replace(/\/+$/, '') + normalizedHost.slice(prefix.length);
  }
  return hostPath;
}

/**
 * 写出 bot 专用的 devin 配置文件（通过 --config 使用，不读用户全局配置）：
 * - hooks 清空：用户全局配置里的 hooks（如 QQ 通知脚本）不能被 bot 的每一步工具调用触发
 * - 关闭可配置的跨工具导入，请求禁用技能工具；聊天 skills 已渲染到本群 AGENTS.md
 * - exec deny 同时写进代理配置，不能只依赖代理主动请求 ACP permission
 * - 读黑名单：凭证、密钥、bot 数据库等（纵深防御，不替代操作系统沙盒）
 */
export function writeDevinConfig(config: ChatConfig, proxyUrl: string | null = null): void {
  if (!config.isDevin) return;
  mkdirSync(config.dataDir, { recursive: true });
  const home = homedir().replace(/\\/g, '/');
  const repo = resolve('.').replace(/\\/g, '/');
  const sensitive = [
    `${home}/.ssh/**`, `${home}/.git-credentials`, `${home}/.npmrc`, `${home}/.config/**`,
    `${home}/.codex/**`, `${home}/.agents/**`, `${home}/.claude/**`, `${home}/.claude.json`, `${home}/.cc-switch/**`,
    `${home}/AppData/Roaming/devin/**`, `${home}/AppData/Local/devin/**`,
    `${repo}/.env`, `${repo}/data/storage/**`, `${repo}/data/logs/**`,
    '**/.env', '**/.env.*', '**/*.pem', '**/*.key', '**/credentials*',
  ];
  const devinConfig = {
    version: 1,
    agent: { model: config.model },
    hooks: {},
    // 请求禁用个人开发skills（原生自动加载仍依赖agent实现，详见研究报告）；
    // 常驻聊天skills通过AGENTS.md提供。
    // agent 也不能停下来问操作员；群里有需要澄清的事应由 send_message 提问。
    disabled_tools: ['ask_user_question', 'skill', ...(config.execPolicy === 'deny' ? ['exec'] : [])],
    read_config_from: {
      agents_standard: true,
      cursor: false,
      windsurf: false,
      claude: false,
      copilot: false,
      opencode: false,
      zed: false,
      cloud: false,
    },
    skip_workspace_trust: true,
    // 显式 off 必须禁用系统/环境代理；指定代理暂时不可用时才回退到 system。
    proxy: config.agentProxy === null
      ? { mode: 'off', url: null, no_proxy: null, gzip: true }
      : proxyUrl
        ? { mode: 'manual', url: proxyUrl, no_proxy: 'localhost,127.0.0.1,::1', gzip: true }
        : { mode: 'system', url: null, no_proxy: null, gzip: true },
    permissions: {
      allow: [],
      ask: [],
      deny: [
        ...(config.execPolicy === 'deny' ? ['exec'] : []),
        ...sensitive.map((p) => `Read(${p})`),
        // NapCat HTTP API（无 token）和 bot 后台都在本机：禁止 agent 的联网工具访问本机/内网
        ...['localhost', '127.0.0.1', '0.0.0.0', '[::1]', '::1', '192.168.1.1', '10.0.0.1'].map((d) => `Fetch(domain:${d})`),
      ],
    },
  };
  writeFileSync(join(config.dataDir, 'devin-config.json'), JSON.stringify(devinConfig, null, 2));
}
