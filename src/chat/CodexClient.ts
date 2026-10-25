/**
 * Codex CLI 辅助（稀缺资源：套餐额度有限）
 *
 * 只用于两件事：
 * - ask_codex：主 agent 自己搞不定的高难度推理（数学、复杂逻辑、代码）
 * - generate_image：画图（Codex 自带 image_generation）
 *
 * 调用隔离：--ignore-user-config / --ignore-rules / --disable hooks / --ephemeral / -s read-only，
 * 不触发用户 ~/.codex 里的 notify、hooks、MCP，也不保存会话。
 * 网络：参考 ChatGPT-专用代理启动.ps1，只给 codex 子进程注入 Clash 代理（127.0.0.1:7897），端口不通时直连；
 * 另外使用不走 WebSocket 的 HTTP provider（本机 WebSocket 连接会反复超时，白等 1~2 分钟）。
 * 额度：全局每日调用上限 + 串行排队。
 */

import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { join, resolve } from 'path';
import type { Database } from 'bun:sqlite';
import { portOpen, proxyEnv } from './ProxyUtil';
import { readChatPrompt } from './ChatPrompts';

export const CODEX_EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const;
export type CodexEffort = typeof CODEX_EFFORTS[number];
export interface CodexBridgeJob {
  groupId: number; kind: 'think' | 'image'; prompt: string; effort: CodexEffort; model: string; timeoutMs: number;
}
export interface CodexBridgeResult { threadId: string; messages: string[]; image?: Uint8Array }
export interface CodexBridge {
  available(): Promise<boolean>;
  run(job: CodexBridgeJob): Promise<CodexBridgeResult>;
}

export interface CodexConfig {
  bin: string | null;
  model: string;
  proxy: string | null;
  dailyLimit: number;
  workDir: string;
  outputDir: string;
}

export function loadCodexConfig(dataDir: string): CodexConfig {
  const proxyRaw = process.env.CHAT_CODEX_PROXY?.trim();
  return {
    bin: process.env.CHAT_CODEX_BIN?.trim() || null,
    model: process.env.CHAT_CODEX_MODEL?.trim() || 'gpt-6.1-sol',
    proxy: proxyRaw === 'off' ? null : proxyRaw || 'http://127.0.0.1:7897',
    dailyLimit: Math.max(0, Number(process.env.CHAT_CODEX_DAILY_LIMIT ?? 30) || 0),
    workDir: resolve(join(dataDir, 'codex')),
    outputDir: resolve(join(dataDir, 'generated')),
  };
}

function versionKey(v: string): number[] {
  return (v.match(/(\d+)\.(\d+)\.(\d+)/)?.slice(1) ?? ['0', '0', '0']).map(Number);
}

function newer(a: number[], b: number[]): boolean {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}

/** 找本机最新的 codex 可执行文件（Codex 桌面版自带的运行时通常比独立 CLI 新，目录名带哈希会随更新变化） */
async function detectCodexBinary(): Promise<string | null> {
  const local = process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local');
  const candidates = new Set<string>();
  const appBin = join(local, 'OpenAI', 'Codex', 'bin');
  if (existsSync(appBin)) {
    for (const entry of readdirSync(appBin)) {
      const nested = join(appBin, entry, 'codex.exe');
      if (existsSync(nested)) candidates.add(nested);
    }
    if (existsSync(join(appBin, 'codex.exe'))) candidates.add(join(appBin, 'codex.exe'));
  }
  const programs = join(local, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe');
  if (existsSync(programs)) candidates.add(programs);
  if (candidates.size === 0) candidates.add(process.platform === 'win32' ? 'codex.exe' : 'codex');

  let best: { path: string; version: number[] } | null = null;
  for (const path of candidates) {
    try {
      const proc = Bun.spawn([path, '--version'], { stdout: 'pipe', stderr: 'ignore' });
      const out = await new Response(proc.stdout).text();
      if ((await proc.exited) !== 0) continue;
      const version = versionKey(out);
      if (!best || newer(version, best.version)) best = { path, version };
    } catch { /* not runnable */ }
  }
  return best?.path ?? null;
}

export class CodexClient {
  private binary: string | null | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private processes = new Set<ReturnType<typeof Bun.spawn>>();

  constructor(private readonly db: Database, readonly config: CodexConfig, private readonly bridge?: CodexBridge) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS chat_codex_calls (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        group_id INTEGER NOT NULL,
        kind TEXT NOT NULL,
        model TEXT,
        effort TEXT,
        ok INTEGER NOT NULL,
        ms INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
    // 保留旧调用和额度统计；旧记录没有可靠的模型/档位资料，不回填猜测值。
    const columns = new Set(db.query<{ name: string }, []>('PRAGMA table_info(chat_codex_calls)').all().map((c) => c.name));
    for (const column of ['model', 'effort']) {
      if (!columns.has(column)) db.exec(`ALTER TABLE chat_codex_calls ADD COLUMN ${column} TEXT`);
    }
    mkdirSync(config.workDir, { recursive: true });
    mkdirSync(config.outputDir, { recursive: true });
  }

  async available(): Promise<boolean> {
    if (this.config.dailyLimit === 0) return false;
    if (this.bridge) return this.bridge.available();
    if (this.binary === undefined) this.binary = this.config.bin ?? await detectCodexBinary();
    return this.binary !== null;
  }

  usedToday(): number {
    const since = new Date(Date.now() - 24 * 3_600_000).toISOString();
    return this.db.query<{ c: number }, [string]>('SELECT COUNT(*) AS c FROM chat_codex_calls WHERE created_at >= ?').get(since)?.c ?? 0;
  }

  remainingToday(): number {
    return Math.max(0, this.config.dailyLimit - this.usedToday());
  }

  /** 高难度推理，返回 Codex 的最终回答 */
  async think(groupId: number, question: string, effort: CodexEffort): Promise<string> {
    if (!(CODEX_EFFORTS as readonly string[]).includes(effort)) throw new Error('不支持的 Codex effort');
    const prompt = `${readChatPrompt('codexConsult')}\n\n${JSON.stringify({ question })}`;
    const { messages } = await this.run(groupId, 'think', prompt, effort, false, 240_000);
    const answer = messages.filter(Boolean).join('\n').trim();
    if (!answer) throw new Error('Codex 没有给出回答');
    return answer;
  }

  /** 画图，返回本地 png 的绝对路径 */
  async image(groupId: number, prompt: string): Promise<string> {
    const instruction = `用图片生成工具画一张图，只生成图片，不要做别的事情，也不要读写任何文件。画面要求：${prompt}`;
    const { threadId } = await this.run(groupId, 'image', instruction, 'low', true, 300_000);
    return this.collectImage(threadId);
  }

  private collectImage(threadId: string): string {
    if (this.bridge) {
      const file = join(this.config.outputDir, `${threadId}.png`);
      if (!existsSync(file)) throw new Error('Codex Broker 没有返回实际图片');
      return file;
    }
    const codexHome = process.env.CODEX_HOME ?? join(homedir(), '.codex');
    const dir = join(codexHome, 'generated_images', threadId);
    if (!existsSync(dir)) throw new Error('Codex 没有生成图片');
    const files = readdirSync(dir)
      .filter((f) => /\.(png|jpe?g|webp)$/i.test(f))
      .map((f) => join(dir, f))
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
    if (files.length === 0) throw new Error('Codex 没有生成图片');
    const target = join(this.config.outputDir, `${threadId}.png`);
    copyFileSync(files[0], target);
    return target;
  }

  /** Trusted Broker entry: same fixed read-only CLI options, never accepts command flags. */
  async runBrokerJob(job: CodexBridgeJob): Promise<CodexBridgeResult> {
    if (this.bridge || job.model !== this.config.model) throw new Error('Codex Broker 模型配置不一致');
    const result = await this.run(job.groupId, job.kind, job.prompt, job.effort, job.kind === 'image', job.timeoutMs);
    if (job.kind !== 'image') return result;
    const file = this.collectImage(result.threadId);
    if (Bun.file(file).size > 20 * 1024 * 1024) throw new Error('Codex 图片超限');
    return { ...result, image: new Uint8Array(await Bun.file(file).arrayBuffer()) };
  }

  stop(): void { for (const proc of this.processes) proc.kill(); }

  private record(groupId: number, kind: string, effort: CodexEffort, ok: boolean, started: number) {
    const ms = Date.now() - started;
    this.db.run('INSERT INTO chat_codex_calls (group_id, kind, model, effort, ok, ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [groupId, kind, this.config.model, effort, ok ? 1 : 0, ms, new Date().toISOString()]);
    console.log(`[Codex] ${kind} model=${this.config.model} effort=${effort} ${ok ? 'ok' : 'failed'} ${Math.round(ms / 1000)}s（今日已用 ${this.usedToday()}/${this.config.dailyLimit}）`);
  }

  private run(groupId: number, kind: 'think' | 'image', prompt: string, effort: CodexEffort, allowImages: boolean, timeoutMs: number): Promise<{ threadId: string; messages: string[] }> {
    // 串行：同一时间只跑一个 Codex，额度检查在排到时再做
    const job = this.queue.then(() => this.execute(groupId, kind, prompt, effort, allowImages, timeoutMs));
    this.queue = job.catch(() => undefined);
    return job;
  }

  private async execute(groupId: number, kind: string, prompt: string, effort: CodexEffort, allowImages: boolean, timeoutMs: number): Promise<{ threadId: string; messages: string[] }> {
    if (!(await this.available())) throw new Error('本机没有可用的 Codex CLI');
    if (this.remainingToday() <= 0) throw new Error(`Codex 今日额度已用完（每天 ${this.config.dailyLimit} 次），自己想办法吧`);
    if (this.bridge) {
      const started = Date.now(); let ok = false;
      try {
        const result = await this.bridge.run({ groupId, kind: kind as 'think' | 'image', prompt, effort, model: this.config.model, timeoutMs });
        if (!/^[a-f0-9-]{36}$/.test(result.threadId)) throw new Error('Codex Broker 结果标识无效');
        if (kind === 'think' && !result.messages.join('').trim()) throw new Error('Codex 没有给出回答');
        if (allowImages) {
          if (!result.image?.length || result.image.length > 20 * 1024 * 1024) throw new Error('Codex Broker 图片缺失或超限');
          writeFileSync(join(this.config.outputDir, `${result.threadId}.png`), result.image, { flag: 'wx' });
        }
        ok = true; return { threadId: result.threadId, messages: result.messages };
      } finally { this.record(groupId, kind, effort, ok, started); }
    }

    const args = [
      'exec', '--ignore-user-config', '--ignore-rules', '--disable', 'hooks', '--ephemeral', '--skip-git-repo-check',
      '--disable', 'shell_tool', '--disable', 'unified_exec',
      '-s', 'read-only', '-m', this.config.model, '-c', `model_reasoning_effort="${effort}"`,
      '-c', 'model_provider="chatgpt_http"',
      '-c', 'model_providers.chatgpt_http.name="ChatGPT HTTP"',
      '-c', 'model_providers.chatgpt_http.base_url="https://chatgpt.com/backend-api/codex"',
      '-c', 'model_providers.chatgpt_http.wire_api="responses"',
      '-c', 'model_providers.chatgpt_http.requires_openai_auth=true',
      '-c', 'model_providers.chatgpt_http.supports_websockets=false',
      ...(allowImages ? [] : ['--disable', 'image_generation']),
      '--json', '-C', this.config.workDir, '--', prompt,
    ];
    const env: Record<string, string | undefined> = Object.fromEntries(
      ['PATH', 'SystemRoot', 'WINDIR', 'USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA', 'CODEX_HOME', 'TEMP', 'TMP'].map((key) => [key, process.env[key]]));
    if (this.config.proxy && await portOpen(this.config.proxy)) {
      Object.assign(env, proxyEnv(this.config.proxy));
    } else if (this.config.proxy) {
      console.warn(`[Codex] 代理 ${this.config.proxy} 不可用（Clash 没开？），直连`);
    }

    const started = Date.now();
    const proc = Bun.spawn([this.binary!, ...args], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env });
    this.processes.add(proc);
    const timer = setTimeout(() => proc.kill(), timeoutMs);
    let ok = false;
    try {
      const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      const code = await proc.exited;
      let threadId = '';
      const messages: string[] = [];
      let failure = '';
      for (const line of stdout.split('\n')) {
        if (!line.trim()) continue;
        let event: any;
        try { event = JSON.parse(line); } catch { continue; }
        if (event.type === 'thread.started') threadId = String(event.thread_id ?? '');
        if (event.type === 'item.completed' && event.item?.type === 'agent_message') messages.push(String(event.item.text ?? ''));
        if (event.type === 'turn.failed') failure = String(event.error?.message ?? 'turn failed');
      }
      if (proc.signalCode || Date.now() - started >= timeoutMs) throw new Error(`Codex 超时（${Math.round(timeoutMs / 1000)}s）`);
      if (failure) throw new Error(`Codex 失败：${failure.slice(0, 200)}`);
      if (code !== 0 || !threadId) throw new Error(`Codex 退出码 ${code}：${stderr.trim().split('\n').slice(-2).join(' ').slice(0, 200)}`);
      if (kind === 'think' && !messages.join('').trim()) throw new Error('Codex 没有给出回答');
      ok = true;
      return { threadId, messages };
    } finally {
      clearTimeout(timer);
      this.processes.delete(proc);
      this.record(groupId, kind, effort, ok, started);
    }
  }
}
