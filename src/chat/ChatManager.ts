/**
 * 聊天模式总控
 *
 * - 管理一个共享的 ACP agent 进程（默认 devin acp），每个开启的群一个长会话；进程崩溃后懒重启并 session/load 恢复
 * - 提供 MCP 端点 /mcp/chat/<groupId>（随机 token 鉴权，群号由 URL 绑定）
 * - 入站：所有群消息入库（开启的群），交给对应运行时决定何时唤醒 agent
 * - 定时：闹钟、每日睡眠整理、记忆向量补齐
 */

import { randomBytes, randomUUID } from 'crypto';
import { mkdirSync, writeFileSync, readdirSync, lstatSync } from 'fs';
import { join } from 'path';
import type { Database } from 'bun:sqlite';
import type { NapCatActionClient, OutgoingMessage } from '../adapters/napcat/NapCatActionClient';
import { AcpClient, type AcpContentBlock, type AcpPermissionRequest, type PermissionDecision } from './acp/AcpClient';
import { decidePermission } from './acp/PermissionPolicy';
import { advertisedModel, advertisedThinking, thinkingSetting } from './acp/ModelConfig';
import { ChatAgentRuntime } from './ChatAgentRuntime';
import { RuntimeMemory, runtimeFailure } from './RuntimeMemory';
import { loadChatConfig, toAgentPath, writeDevinConfig, type ChatConfig } from './ChatConfig';
import { ChatMedia } from './ChatMedia';
import { ChatAudio } from './ChatAudio';
import { ChatAudioStore } from './ChatAudioStore';
import { loadChatAudioConfig } from './ChatAudioConfig';
import { ChatMemory, type Embedder } from './ChatMemory';
import { ChatPersona, recordedMood } from './ChatPersona';
import { readAccountCharacter } from './ChatCharacter';
import { ChatStore } from './ChatStore';
import { CodexClient, loadCodexConfig } from './CodexClient';
import { portOpen, proxyEnv } from './ProxyUtil';
import type { ChatToolContext } from './ChatTools';
import type { ThinkingLevel } from './ChatTypes';
import { EgressGuard } from './EgressGuard';
import { McpHttpServer } from './mcp/McpHttpServer';
import { MessageRenderer, type OneBotSegmentLike } from './MessageRenderer';
import { defaultGuidelines, describeMood, formatTime, renderAgentsMd } from './PromptBuilder';
import { existsSync, readFileSync } from 'fs';
import { reviewReply, replyReviewTiming, replyReviewWorkerTimeout, runReplyReviewStage, isRetryableReplyReviewError, ReplyReviewError,
  type ReplyReviewInput, type ReplyReviewSourceCache, type ReplyReviewStageEvent } from './ChatReplyReview';
import { readChatPrompt, promptSha256, CHAT_PROMPT_CONTRACT, CHAT_BOOTSTRAP_MAX_BYTES } from './ChatPrompts';
import { loadHarnessConfig, type HarnessConfig } from './harness/HarnessConfig';
import { LocalWorkerClient, harnessMcp } from './harness/LocalWorkerClient';
import { IsolatedChatWorkers } from './harness/IsolatedChatWorkers';
import { TaskInputs } from './harness/TaskInputs';
import { TaskSupervisor } from './harness/TaskSupervisor';
import { LocalCodexBridge } from './harness/LocalCodexBridge';

export interface ChatManagerDeps {
  db: Database;
  napcat: NapCatActionClient;
  serverPort: number;
  getSelfId: () => number | undefined;
  getSelfName: () => string;
  isCampaignActive: (groupId: number) => boolean;
  embedder: Embedder | null;
  harnessConfig?: HarnessConfig;
}

/** 入站群消息（OneBot 事件里本模块需要的字段） */
export interface IncomingGroupMessage {
  groupId: number;
  userId: number;
  messageId: number | string;
  message: unknown;
  time: number;
  sender?: { nickname?: string; card?: string; role?: string };
  isCommand: boolean;
}


export class ChatManager {
  readonly runtimeMemory: RuntimeMemory;
  readonly config: ChatConfig;
  readonly store: ChatStore;
  readonly memory: ChatMemory;
  readonly media: ChatMedia;
  readonly audio: ChatAudio;
  readonly persona: ChatPersona;
  readonly tasks?: TaskSupervisor;
  private readonly isolated?: IsolatedChatWorkers;
  private readonly guard: EgressGuard;
  private readonly codexClient: CodexClient;
  private codexReady = false;
  /** 本次启动 agent 时实际使用的代理（端口不通则为 null） */
  private agentProxy: string | null = null;
  private readonly renderer: MessageRenderer;
  private readonly mcp: McpHttpServer<ChatToolContext>;
  /** 每次加载会话重新签发，轮换/关闭立即撤销，旧会话不能借新轮次的权限调用工具。 */
  private readonly sessionTokens = new Map<number, string>();
  private readonly runtimes = new Map<number, ChatAgentRuntime>();
  /** 转发需要异步拉取；同群消息仍按入站顺序展开、入库和唤醒。 */
  private readonly messageQueues = new Map<number, Promise<void>>();
  /** 本进程内已加载的会话：groupId → sessionId */
  private readonly loadedSessions = new Map<number, string>();
  private readonly replyReviewSources = new Map<number, ReplyReviewSourceCache>();
  private client: AcpClient | null = null;
  private clientStarting: Promise<AcpClient> | null = null;
  private clientFailures = 0;
  private clientBackoffUntil = 0;
  private ticker: ReturnType<typeof setInterval> | null = null;
  private tickCount = 0;
  private lifecycleActive = false;

  constructor(private readonly deps: ChatManagerDeps) {
    this.config = loadChatConfig(deps.serverPort);
    this.store = new ChatStore(deps.db);
    this.runtimeMemory = new RuntimeMemory(deps.db);
    this.memory = new ChatMemory(this.store, deps.embedder);
    this.media = new ChatMedia(this.store, this.config.dataDir, deps.napcat);
    this.persona = new ChatPersona(this.store);
    this.guard = new EgressGuard(this.store, {
      maxPerMinute: this.config.maxMessagesPerMinute,
      maxPerTurn: this.config.maxMessagesPerTurn,
    });
    this.audio = new ChatAudio(new ChatAudioStore(deps.db), loadChatAudioConfig(this.config.dataDir), this.guard);
    const harness = deps.harnessConfig ?? loadHarnessConfig(this.config.dataDir);
    if (harness.enabled) {
      const provider = new LocalWorkerClient(harness);
      this.isolated = new IsolatedChatWorkers(deps.db, provider, this.config.model,
        (id) => { this.loadedSessions.delete(id); this.sessionTokens.delete(id); },
        (id, event) => { this.runtimeMemory.observe(id, event); });
      this.tasks = new TaskSupervisor({ config: harness, db: deps.db, chat: this.store, guard: this.guard,
      provider, inputs: new TaskInputs(deps.db, deps.napcat), isEnabled: (id) => this.store.getGroup(id).enabled,
      isAdmin: (id, userId) => this.isAdmin(userId, this.store.getMember(id, userId)?.role),
      notify: (id) => {
        const runtime = this.runtimes.get(id);
        if (runtime?.isActive && !deps.isCampaignActive(id)) runtime.trigger({ type: 'task', detail: '本群后台任务有新结果或需要补充，请核对任务状态并按实际需要交付' });
      },
    });
    }
    this.renderer = new MessageRenderer(this.store, deps.getSelfId, deps.napcat, this.audio.store);
    const codexConfig = loadCodexConfig(this.config.dataDir);
    this.codexClient = new CodexClient(deps.db, codexConfig, harness.enabled ? new LocalCodexBridge(harness, codexConfig.model) : undefined);
    mkdirSync(this.config.workspaceRoot, { recursive: true });
    writeDevinConfig(this.config);
    // 说话准则写成可编辑文件：想调教 bot 的插话分寸，直接改这个文件（新会话生效）
    if (!existsSync(this.config.guidelinesFile)) writeFileSync(this.config.guidelinesFile, defaultGuidelines());

    this.mcp = new McpHttpServer<ChatToolContext>(
      'qq',
      'QQ 群聊工具：文字/图片/音频、表情包、记忆、心情、人设、思考档位。只作用于当前群。',
      (req, url) => this.resolveMcpContext(req, url),
      (ctx) => (ctx.runtime as ChatAgentRuntime).tools,
      (ctx, name, args, result, ms) => {
        const brief = JSON.stringify(args).slice(0, 200);
        const first = result.content[0];
        const out = first?.type === 'text' ? first.text.slice(0, 120) : first?.type ?? '';
        console.log(`[Chat:${ctx.runtime.groupId}] tool ${name} ${brief} → ${result.isError ? 'ERR ' : ''}${out} (${ms}ms)`);
      },
    );

    deps.napcat.onGroupMessageSent((groupId, message, messageId) => {
      this.runtimeMemory.observe(groupId, { code: 'message_delivered', source: 'host' });
      this.recordOutgoing(groupId, message, messageId).catch((error) => console.error('[Chat] outgoing observe error:', error));
    });
  }

  async start(): Promise<void> {
    // 工具列表在运行时创建时固定（保护 prompt cache），所以先探测 Codex 再创建运行时
    this.codexReady = await this.codexClient.available().catch(() => false);
    // Worker 探测与恢复独立于 QQ 启动；不可用时聊天仍正常，任务工具如实报告状态。
    void this.tasks?.start().catch((error) => console.error('[Tasks] 启动失败:', error instanceof Error ? error.message : error));
    await this.refreshAgentProxy();
    this.lifecycleActive = true;
    this.runtimeMemory.observe(0, { code: 'service_started', source: 'host' });
    for (const group of this.store.listEnabledGroups()) {
      const runtime = this.getRuntime(group.groupId);
      // 失败/停机前未处理的消息仍在数据库中；恢复调度，不修改游标或强制发言。
      if (this.store.countAfter(group.groupId, group.lastSeenMessageRowId, true) > 0 || this.store.hasPendingReplyRecovery(group.groupId)) {
        runtime.trigger({ type: 'messages', detail: '服务恢复后有尚未处理的群聊消息或未交付回复' });
      }
    }
    this.ticker = setInterval(() => {
      this.tick().catch((err) => console.error('[Chat] tick error:', err));
    }, 30_000);
    console.log(`[Chat] 聊天模式已就绪：${this.runtimes.size} 个群开启；agent=${this.isolated ? 'WSL2 隔离 ACP' : this.config.command[0]}${this.config.isDevin ? ` model=${this.config.model}` : ''} exec=${this.isolated ? 'sandbox-allow/host-deny' : this.config.execPolicy} codex=${this.codexReady ? `on(${this.codexClient.config.model}, 无本地次数上限)` : 'off'} prompt=${CHAT_PROMPT_CONTRACT} bootstrapLimit=${CHAT_BOOTSTRAP_MAX_BYTES}B`);
  }

  async stop(): Promise<void> {
    if (this.lifecycleActive) {
      this.lifecycleActive = false;
      this.runtimeMemory.observe(0, { code: 'service_stopped', source: 'host' });
    }
    if (this.ticker) clearInterval(this.ticker);
    if (this.messageQueues.size) await Promise.allSettled([...this.messageQueues.values()]);
    for (const rt of this.runtimes.values()) rt.dispose();
    this.sessionTokens.clear();
    this.replyReviewSources.clear();
    this.client?.stop();
    this.isolated?.stop();
    this.codexClient.stop();
    await this.tasks?.stop();
  }

  botName(): string {
    return this.deps.getSelfName();
  }

  accountCharacter(): string | null {
    return readAccountCharacter(this.config.dataDir, this.deps.getSelfId());
  }

  isEnabled(groupId: number): boolean {
    return this.runtimes.get(groupId)?.isActive === true;
  }

  isAdmin(userId: number, senderRole?: string): boolean {
    return this.config.admins.has(userId) || senderRole === 'owner' || senderRole === 'admin';
  }

  /* ─── MCP ─── */

  async handleMcp(req: Request, url: URL, onAuthenticated?: () => void): Promise<Response> {
    return this.mcp.handle(req, url, onAuthenticated);
  }

  private resolveMcpContext(req: Request, url: URL): ChatToolContext | null {
    const auth = req.headers.get('authorization') ?? '';
    const match = url.pathname.match(/^\/mcp\/chat\/(\d+)$/);
    if (!match) return null;
    const groupId = Number(match[1]);
    const token = this.sessionTokens.get(groupId);
    if (!token || auth !== `Bearer ${token}`) return null;
    const runtime = this.runtimes.get(groupId);
    return runtime?.isActive ? { runtime } : null;
  }

  /* ─── 入站 ─── */

  observeGroupMessage(input: IncomingGroupMessage): Promise<void> {
    return this.enqueueMessage(input.groupId, () => this.observeGroupMessageNow(input));
  }

  private enqueueMessage(groupId: number, operation: () => Promise<void>): Promise<void> {
    const previous = this.messageQueues.get(groupId);
    const task = previous ? previous.catch(() => {}).then(operation) : operation();
    this.messageQueues.set(groupId, task);
    void task.finally(() => {
      if (this.messageQueues.get(groupId) === task) this.messageQueues.delete(groupId);
    }).catch(() => {});
    return task;
  }

  private async observeGroupMessageNow(input: IncomingGroupMessage): Promise<void> {
    const runtime = this.runtimes.get(input.groupId);
    // start() 的 Codex/代理探测期间 NapCat 已开始收消息：开启群先入库，稍后由启动恢复调度。
    // 不能为了提前调度而创建 runtime，否则会在探测完成前固定一份缺少能力的工具列表。
    if (runtime ? !runtime.isActive : !this.store.getGroup(input.groupId).enabled) return;
    // 队列内先按消息号检查，重放不能再次展开媒体、累加成员统计或唤醒模型。
    if (this.store.findMessage(input.groupId, String(input.messageId))) return;
    const selfId = this.deps.getSelfId();
    const isSelf = selfId !== undefined && input.userId === selfId;
    this.store.touchMember(input.groupId, input.userId, {
      nickname: input.sender?.nickname, card: input.sender?.card, role: input.sender?.role,
    }, true);
    const rendered = await this.renderer.render(input.groupId, String(input.messageId), input.message);
    // 拉取转发期间可能被关闭或停止；已完成等待后不能再写入一条失效消息。
    if (runtime ? !runtime.isActive : !this.store.getGroup(input.groupId).enabled) return;
    const record = this.store.insertMessage({
      groupId: input.groupId,
      messageId: String(input.messageId),
      userId: input.userId,
      senderName: input.sender?.card || input.sender?.nickname || this.renderer.memberName(input.groupId, input.userId),
      content: rendered.content,
      segments: rendered.segments,
      isSelf,
      createdAt: new Date((input.time || Date.now() / 1000) * 1000).toISOString(),
    });
    runtime?.onMessage(record, {
      mentionsSelf: rendered.mentionsSelf,
      repliesToSelf: rendered.repliesToSelf,
      isCommand: input.isCommand,
      images: rendered.images,
    });
  }

  /** NapCat notice 事件：戳一戳、撤回 */
  observeNotice(event: Record<string, unknown>): void {
    const groupId = Number(event.group_id);
    const runtime = this.runtimes.get(groupId);
    if (!runtime?.isActive) return;
    const selfId = this.deps.getSelfId();
    if (event.notice_type === 'group_upload') {
      const input = this.tasks?.inputs.observe(event);
      if (input && input.userId !== selfId) {
        this.store.insertMessage({ groupId, messageId: null, userId: input.userId, senderName: this.renderer.memberName(groupId, input.userId),
          content: `[上传群文件：${input.name}，${input.size} 字节，input_id=${input.id}]`, segments: [], isSelf: false });
        runtime.trigger({ type: 'messages', detail: '本群有新上传文件；仅在委托需要时按 ID 选择导入，不自动下载所有文件' });
      }
      return;
    }
    if (event.notice_type === 'notify' && event.sub_type === 'poke' && selfId !== undefined && Number(event.target_id) === selfId) {
      const userId = Number(event.user_id);
      if (userId === selfId) return;
      const name = this.renderer.memberName(groupId, userId);
      this.store.insertMessage({ groupId, messageId: null, userId, senderName: name, content: '[戳了戳你]', segments: [], isSelf: false });
      runtime.onPoke(userId, name);
    } else if (event.notice_type === 'group_recall' && event.message_id !== undefined) {
      this.store.markRecalled(groupId, String(event.message_id));
    }
  }

  /** bot 自己发出的所有群消息（含骰子结果、KP 发言）都记入聊天记录 */
  private recordOutgoing(groupId: number, message: OutgoingMessage, messageId: number): Promise<void> {
    return this.enqueueMessage(groupId, async () => {
      if (!this.isEnabled(groupId)) return;
      const selfId = this.deps.getSelfId() ?? 0;
      const rendered = await this.renderer.render(groupId, messageId ? String(messageId) : null, message as OneBotSegmentLike[] | string);
      if (!this.isEnabled(groupId)) return;
      this.store.insertMessage({
        groupId,
        messageId: messageId ? String(messageId) : null,
        userId: selfId,
        senderName: this.deps.getSelfName(),
        content: rendered.content,
        segments: rendered.segments,
        isSelf: true,
      });
    });
  }

  /* ─── 开关 ─── */

  async enable(groupId: number): Promise<string> {
    const already = this.isEnabled(groupId);
    let groupName = '';
    try {
      const info = await this.deps.napcat.callAction<{ group_name?: string }>('get_group_info', { group_id: groupId });
      groupName = info?.group_name ?? '';
    } catch { /* ignore */ }
    this.store.updateGroup(groupId, { enabled: true, ...(groupName ? { groupName } : {}) });
    const runtime = this.getRuntime(groupId);
    runtime.activate();
    if (already) return '聊天模式本来就开着。';

    const backfilled = await this.backfillHistory(groupId);
    // 回填的历史视为已读，避免第一轮被几百条旧消息淹没；agent 通过新会话的上下文和 recall_chat_history 了解过去
    this.store.updateGroup(groupId, { lastSeenMessageRowId: this.store.latestMessageRowId(groupId) });
    runtime.trigger({ type: 'join', detail: `聊天模式刚被开启（已载入 ${backfilled} 条历史消息）。` });
    return `聊天模式已开启${backfilled > 0 ? `，已读取最近 ${backfilled} 条聊天记录` : ''}。`;
  }

  disable(groupId: number): string {
    const runtime = this.runtimes.get(groupId);
    if (!runtime?.isActive) return '聊天模式本来就关着。';
    runtime.dispose(); // 保留运行时对象：重新开启时复用，避免新旧两个运行时同时驱动一个会话
    this.tasks?.cancelGroup(groupId);
    this.dropSession(groupId);
    this.store.updateGroup(groupId, { enabled: false });
    return '聊天模式已关闭（记忆都还在，下次开启接着用）。';
  }

  resetSession(groupId: number): string {
    if (!this.isEnabled(groupId)) return '聊天模式没开。';
    this.dropSession(groupId);
    return '已重置会话，下一轮会以新会话开始（长期记忆不受影响）。';
  }

  notifyPersonaChanged(groupId: number | 'global', note: string): void {
    const targets = (groupId === 'global' ? [...this.runtimes.values()] : [this.runtimes.get(groupId)])
      .filter((rt): rt is ChatAgentRuntime => rt !== undefined && rt.isActive);
    for (const rt of targets) {
      rt.addSystemNote(note);
      this.writeAgentsMd(rt.groupId);
    }
  }

  getRuntime(groupId: number): ChatAgentRuntime {
    let runtime = this.runtimes.get(groupId);
    if (runtime) return runtime;
    runtime = new ChatAgentRuntime(groupId, {
      runtimeMemory: this.runtimeMemory,
      config: this.config,
      store: this.store,
      memory: this.memory,
      media: this.media,
      audio: this.audio,
      persona: this.persona,
      guard: this.guard,
      napcat: this.deps.napcat,
      codex: this.codexReady ? this.codexClient : null,
      tasks: this.tasks,
      selfId: this.deps.getSelfId,
      botName: this.deps.getSelfName,
      accountCharacter: () => this.accountCharacter(),
      ensureSession: (rt, rejectedSessionId) => this.ensureSession(rt, rejectedSessionId),
      resetSession: (rt) => this.dropSession(rt.groupId),
      applyThinking: (sessionId, level) => this.applyThinking(sessionId, level, groupId),
      availableThinking: (sessionId) => this.availableThinking(sessionId, groupId),
      isPaused: (gid) => this.deps.isCampaignActive(gid),
      reviewReply: (input, signal) => this.reviewOutgoingReply(input, signal),
    });
    this.runtimes.set(groupId, runtime);
    return runtime;
  }

  private async backfillHistory(groupId: number): Promise<number> {
    if (this.config.backfillCount <= 0) return 0;
    try {
      const data = await this.deps.napcat.callAction<{ messages?: Array<Record<string, any>> }>('get_group_msg_history', {
        group_id: groupId, count: Math.min(this.config.backfillCount, 200), reverse_order: false,
      });
      const messages = (data?.messages ?? []).sort((a, b) => Number(a.time) - Number(b.time));
      let count = 0;
      for (const m of messages) {
        if (this.store.findMessage(groupId, String(m.message_id))) continue;
        const selfId = this.deps.getSelfId();
        this.store.touchMember(groupId, Number(m.user_id), { nickname: m.sender?.nickname, card: m.sender?.card, role: m.sender?.role }, true);
        const rendered = await this.renderer.render(groupId, String(m.message_id), m.message);
        this.store.insertMessage({
          groupId,
          messageId: String(m.message_id),
          userId: Number(m.user_id),
          senderName: m.sender?.card || m.sender?.nickname || String(m.user_id),
          content: rendered.content,
          segments: rendered.segments,
          isSelf: selfId !== undefined && Number(m.user_id) === selfId,
          createdAt: new Date(Number(m.time) * 1000).toISOString(),
        });
        count++;
      }
      return count;
    } catch (err) {
      console.warn(`[Chat:${groupId}] 拉取历史失败:`, err instanceof Error ? err.message : err);
      return 0;
    }
  }

  /* ─── ACP 会话 ─── */

  private async reviewOutgoingReply(input: ReplyReviewInput, signal: AbortSignal) {
    signal.throwIfAborted();
    // 不绑定QQ MCP、不复用聊天历史；未知复核会话的权限请求由onPermission一律拒绝。
    const dir = join(this.config.workspaceRoot, 'reply-reviews', String(input.groupId));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'AGENTS.md'), readChatPrompt('replyReview'));
    let cache = this.replyReviewSources.get(input.groupId);
    if (!cache) { cache = {}; this.replyReviewSources.set(input.groupId, cache); }
    const timing = replyReviewTiming(input);
    const reviewId = randomUUID();
    // 只重试一次基础设施故障；REVISE、协议错误、调用工具及取消均不自动重试。
    for (let attempt = 1; ; attempt++) {
      const logStage = (event: ReplyReviewStageEvent) => console.log(`[Chat:${input.groupId}] reply_review `
        + JSON.stringify({ reviewId, attempt, ...event }));
      let isolated: Awaited<ReturnType<IsolatedChatWorkers['review']>> | null = null;
      const started = Date.now();
      try {
        let client: AcpClient;
        try {
          if (this.isolated) {
            isolated = await runReplyReviewStage('worker_start', timing.startupMs, signal,
              (stageSignal) => this.isolated!.review(input.groupId, readChatPrompt('replyReview'), replyReviewWorkerTimeout(timing), stageSignal));
            client = isolated.client;
          } else client = await runReplyReviewStage('worker_start', timing.startupMs, signal, () => this.ensureClient(input.groupId));
        } catch (error) {
          logStage({ stage: 'worker_start', elapsedMs: Date.now() - started, status: 'error', error: error instanceof Error ? error.message : String(error) });
          if (signal.aborted || error instanceof ReplyReviewError) throw error;
          // 启动过程尚未进行任何内容裁决，进程/连接失败也只允许一次基础设施重试。
          throw new ReplyReviewError('worker_start', error instanceof Error ? error.message : String(error), true, { cause: error });
        }
        logStage({ stage: 'worker_start', elapsedMs: Date.now() - started, status: 'ok' });
        const result = await reviewReply(client, isolated ? '/workspace' : toAgentPath(this.config, dir), input, signal, {
          corePersona: this.persona.getCore(input.groupId, this.deps.getSelfName()).content,
          guidelines: this.readGuidelines(),
          accountCharacter: this.accountCharacter(),
          timezone: this.config.timezone,
        }, cache, { onStage: logStage, ...(this.config.replyReviewEngine === 'codex' ? { decision: {
          engine: `codex:${this.codexClient.config.model}`,
          run: (text: string, images: AcpContentBlock[], stageSignal: AbortSignal) =>
            this.codexClient.reviewDecision(input.groupId, text, images, stageSignal),
        } } : {}) });
        this.runtimeMemory.observe(input.groupId, { code: 'review_completed', source: 'host' });
        return result;
      } catch (error) {
        const retry = !signal.aborted && attempt < 2 && isRetryableReplyReviewError(error);
        console.warn(`[Chat:${input.groupId}] reply_review ` + JSON.stringify({ reviewId, attempt, retry,
          elapsedMs: Date.now() - started, error: error instanceof Error ? error.message : String(error) }));
        if (!retry) {
          this.runtimeMemory.observe(input.groupId, { code: 'review_failed', source: 'host' });
          throw error;
        }
      } finally {
        const cleanupAt = Date.now();
        await isolated?.dispose();
        logStage({ stage: 'cleanup', elapsedMs: Date.now() - cleanupAt, status: 'ok' });
      }
    }
  }

  private workspaceFor(groupId: number): string {
    return join(this.config.workspaceRoot, String(groupId));
  }

  private writeAgentsMd(groupId: number): string {
    const dir = this.workspaceFor(groupId);
    mkdirSync(join(dir, 'notes'), { recursive: true });
    const group = this.store.getGroup(groupId);
    const botName = this.deps.getSelfName();
    const rules = renderAgentsMd({
      botName,
      selfId: this.deps.getSelfId(),
      groupName: group.groupName,
      groupId,
      corePersona: this.persona.getCore(groupId, botName).content,
      accountCharacter: this.accountCharacter(),
      guidelines: this.readGuidelines(),
    });
    writeFileSync(join(dir, 'AGENTS.md'), rules);
    return rules;
  }

  private readGuidelines(): string {
    try {
      const text = readFileSync(this.config.guidelinesFile, 'utf8').trim();
      return text || defaultGuidelines();
    } catch {
      return defaultGuidelines();
    }
  }

  /** 检测代理端口并重写 devin 专用配置（每次启动 agent 进程前调用，Clash 开关变化后自动生效） */
  private async refreshAgentProxy(): Promise<void> {
    const wanted = this.config.agentProxy;
    this.agentProxy = wanted && await portOpen(wanted) ? wanted : null;
    if (wanted && !this.agentProxy) console.warn(`[Chat] 代理 ${wanted} 不可用（Clash 没开？），agent 使用系统网络设置`);
    writeDevinConfig(this.config, this.agentProxy);
  }

  private async ensureClient(groupId: number, preparedRules?: string): Promise<AcpClient> {
    if (this.isolated) {
      const rules = preparedRules ?? this.writeAgentsMd(groupId);
      const notes = join(this.workspaceFor(groupId), 'notes');
      const seed = readdirSync(notes).filter((name) => /^[\p{L}\p{N} _.-]{1,160}\.(md|txt)$/u.test(name) && !name.includes('..')).slice(0, 16).flatMap((name) => {
        const file = join(notes, name); const stat = lstatSync(file);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 64000) return [];
        const text = readFileSync(file, 'utf8'); return this.guard.checkContent(text) ? [] : [{ path: `notes/${name}`, text }];
      });
      return this.isolated.ensure(groupId, rules, (r) => this.onPermission(r, groupId), {
        seed,
        request: async (message) => {
          const token = this.sessionTokens.get(groupId);
          if (!token || message._scope !== 'chat') throw new Error('聊天会话权限已撤销');
          const { _scope, ...body } = message;
          const url = new URL(`http://127.0.0.1/mcp/chat/${groupId}`);
          const response = await this.mcp.handle(new Request(url.href, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) }), url);
          if (!response.ok) throw new Error('群聊工具权限已撤销');
          return response.status === 202 ? {} : response.json();
        },
      });
    }
    if (this.client?.alive) return this.client;
    if (this.clientStarting) return this.clientStarting;
    if (Date.now() < this.clientBackoffUntil) throw new Error('agent 进程启动失败，退避中');
    this.clientStarting = (async () => {
      await this.refreshAgentProxy();
      const client = new AcpClient({
        command: this.config.command,
        env: this.agentProxy ? proxyEnv(this.agentProxy) : undefined,
        logFile: this.config.agentLogFile,
        onPermission: (req) => this.onPermission(req),
        onDiagnostic: (event) => { this.runtimeMemory.observe(0, event); },
      });
      client.onExit(() => {
        this.runtimeMemory.observe(0, { code: 'agent_failed', source: 'host' });
        this.loadedSessions.clear();
        this.sessionTokens.clear();
        if (this.client === client) this.client = null;
      });
      try {
        await client.start();
        this.runtimeMemory.observe(0, { code: 'agent_ready', source: 'host' });
        this.clientFailures = 0;
        this.client = client;
        return client;
      } catch (err) {
        this.runtimeMemory.observe(0, runtimeFailure(err));
        this.runtimeMemory.observe(0, { code: 'agent_failed', source: 'host' });
        client.stop();
        this.clientFailures++;
        this.clientBackoffUntil = Date.now() + Math.min(10 * 60_000, 15_000 * 2 ** (this.clientFailures - 1));
        throw err;
      }
    })().finally(() => { this.clientStarting = null; });
    return this.clientStarting;
  }

  private onPermission(request: AcpPermissionRequest, scopedGroupId?: number): PermissionDecision {
    let groupId = scopedGroupId;
    if (groupId !== undefined && this.loadedSessions.get(groupId) !== request?.sessionId) return { allow: false, reason: 'retired scoped session' };
    if (groupId === undefined) for (const [gid, sid] of this.loadedSessions) if (sid === request?.sessionId) groupId = gid;
    if (groupId === undefined || !this.runtimes.get(groupId)?.canUseAgentTools) return { allow: false, reason: 'unknown, cancelled or retired session' };
    return decidePermission(request, {
      workspaceRoot: this.isolated ? '/workspace' : toAgentPath(this.config, this.workspaceFor(groupId)),
      execPolicy: this.isolated ? 'allow' : this.config.execPolicy,
      isolatedNetwork: !!this.isolated,
      readOnlyPaths: [this.isolated ? '/workspace/AGENTS.md' : toAgentPath(this.config, join(this.workspaceFor(groupId), 'AGENTS.md'))],
      mcpServerName: this.isolated ? `qq_${groupId}` : `qq_${groupId}_${this.sessionTokens.get(groupId)?.slice(0, 8)}`,
    });
  }

  private async ensureSession(runtime: ChatAgentRuntime, rejectedSessionId?: string): Promise<{ client: AcpClient; sessionId: string; isNew: boolean }> {
    const groupId = runtime.groupId;
    const rules = this.writeAgentsMd(groupId);
    const rulesSha256 = promptSha256(rules);
    // Use exactly the same bytes for the file, isolated process and persisted binding.
    const client = await this.ensureClient(groupId, rules);
    if (rejectedSessionId) {
      if (!runtime.canUseAgentTools || this.loadedSessions.get(groupId) !== rejectedSessionId
        || this.store.getGroup(groupId).sessionId !== rejectedSessionId) throw new Error('输入失败恢复期间会话已关闭或更换');
      await client.releaseSession(rejectedSessionId, false);
      if (!runtime.canUseAgentTools || this.loadedSessions.get(groupId) !== rejectedSessionId) throw new Error('输入失败恢复已取消');
      this.loadedSessions.delete(groupId);
      this.sessionTokens.delete(groupId);
      this.replyReviewSources.delete(groupId);
      this.store.updateGroup(groupId, { sessionId: null, sessionTurns: 0 });
      this.store.clearSessionPromptBinding(groupId);
    }
    const binding = this.store.sessionPromptBinding(groupId);
    const compatible = (sessionId: string) => binding?.sessionId === sessionId
      && binding.contract === CHAT_PROMPT_CONTRACT && binding.rulesSha256 === rulesSha256;
    const loaded = this.loadedSessions.get(groupId);
    if (loaded && compatible(loaded)) return { client, sessionId: loaded, isNew: false };
    if (loaded) {
      const oldToken = this.sessionTokens.get(groupId);
      // Retire only local options/token; keep the old native conversation history.
      await client.releaseSession(loaded, false);
      if (!runtime.isActive || this.loadedSessions.get(groupId) !== loaded || this.sessionTokens.get(groupId) !== oldToken) {
        throw new Error('规则会话更新期间已关闭或重置');
      }
      this.loadedSessions.delete(groupId);
      this.sessionTokens.delete(groupId);
      this.replyReviewSources.delete(groupId);
    }

    const cwd = this.isolated ? '/workspace' : toAgentPath(this.config, this.workspaceFor(groupId));
    const token = randomBytes(24).toString('hex');
    this.sessionTokens.set(groupId, token);
    const ensureCurrent = () => {
      if (!runtime.isActive || this.sessionTokens.get(groupId) !== token) throw new Error('会话准备期间已关闭或重置');
    };
    const mcpServers = this.isolated ? [harnessMcp(`qq_${groupId}`, 'chat')] : [{
      type: 'http' as const, name: `qq_${groupId}_${token.slice(0, 8)}`,
      url: `${this.config.mcpBaseUrl}/mcp/chat/${groupId}`,
      headers: [{ name: 'Authorization', value: `Bearer ${token}` }],
    }];
    const group = this.store.getGroup(groupId);
    if (group.sessionId && compatible(group.sessionId) && !loaded) {
      try {
        await client.loadSession(group.sessionId, cwd, mcpServers);
        ensureCurrent();
        this.loadedSessions.set(groupId, group.sessionId);
        await this.configureSession(client, group.sessionId);
        ensureCurrent();
        console.log(`[Chat:${groupId}] 恢复会话 ${group.sessionId} contract=${CHAT_PROMPT_CONTRACT}`);
        return { client, sessionId: group.sessionId, isNew: false };
      } catch (err) {
        ensureCurrent();
        this.loadedSessions.delete(groupId);
        console.warn(`[Chat:${groupId}] 恢复会话失败，新建会话:`, err instanceof Error ? err.message : err);
      }
    } else if (group.sessionId) {
      console.log(`[Chat:${groupId}] 常驻规则合同未知或变更，轮次边界新建会话；保留历史、记忆与未读`);
    }

    const info = await client.newSession(cwd, mcpServers);
    ensureCurrent();
    this.loadedSessions.set(groupId, info.sessionId);
    await this.configureSession(client, info.sessionId);
    ensureCurrent();
    this.store.db.transaction(() => {
      this.store.updateGroup(groupId, { sessionId: info.sessionId, sessionStartedAt: new Date().toISOString(), sessionTurns: 0 });
      this.store.bindSessionPrompt(groupId, info.sessionId, CHAT_PROMPT_CONTRACT, rulesSha256);
    })();
    console.log(`[Chat:${groupId}] 新会话 ${info.sessionId} ` + JSON.stringify({ contract: CHAT_PROMPT_CONTRACT, rulesSha256, rulesBytes: Buffer.byteLength(rules) }));
    return { client, sessionId: info.sessionId, isNew: true };
  }

  /** 会话模式、免费档（devin 的 speed=fast 是付费 Lightning） */
  private async configureSession(client: AcpClient, sessionId: string): Promise<void> {
    if (this.config.isDevin) {
      const model = advertisedModel(client.getConfigOptions(sessionId), this.config.model, this.config.defaultThinking);
      if (model) await client.setConfigOption(sessionId, 'model', model);
    }
    const options = client.getConfigOptions(sessionId);
    const set = async (id: string, value: string) => {
      const opt = options.find((o) => o.id === id);
      if (!opt || opt.currentValue === value || !opt.options?.some((o) => o.value === value)) return;
      try { await client.setConfigOption(sessionId, id, value); } catch (err) {
        console.warn(`[Chat] 设置 ${id}=${value} 失败:`, err instanceof Error ? err.message : err);
      }
    };
    await set('mode', this.config.agentMode);
    await set('speed', 'standard');
  }

  private dropSession(groupId: number): void {
    this.runtimes.get(groupId)?.cancelCurrentTurn();
    this.sessionTokens.delete(groupId);
    this.loadedSessions.delete(groupId);
    this.replyReviewSources.delete(groupId);
    this.isolated?.stopGroup(groupId);
    this.store.updateGroup(groupId, { sessionId: null, sessionTurns: 0 });
    this.store.clearSessionPromptBinding(groupId);
  }

  private availableThinking(sessionId: string | null, groupId?: number): string[] {
    const client = this.clientForSession(sessionId, groupId);
    return sessionId && client ? advertisedThinking(client.getConfigOptions(sessionId), this.config.model) : [];
  }
  private clientForSession(sessionId: string | null, groupId?: number): AcpClient | null {
    if (!this.isolated) return this.client;
    return groupId !== undefined && this.loadedSessions.get(groupId) === sessionId ? this.isolated.peek(groupId) || null : null;
  }

  /** 抽象档位 → agent 实际档位（不存在时就近取，low 在 SWE-2 上会映射为 medium） */
  private async applyThinking(sessionId: string, level: ThinkingLevel, groupId?: number): Promise<string | null> {
    const client = this.clientForSession(sessionId, groupId);
    if (!client) return null;
    const setting = thinkingSetting(client.getConfigOptions(sessionId), this.config.model, level);
    if (!setting) return null;
    if (setting.current !== setting.value) {
      try {
        await client.setConfigOption(sessionId, setting.id, setting.value);
      } catch (err) {
        console.warn(`[Chat] 切换思考档位失败:`, err instanceof Error ? err.message : err);
        return null;
      }
    }
    return setting.level;
  }

  /* ─── 定时 ─── */

  private async tick(): Promise<void> {
    this.tickCount++;
    const nowIso = new Date().toISOString();

    for (const runtime of this.runtimes.values()) {
      if (!runtime.isActive || runtime.isRunning || this.deps.isCampaignActive(runtime.groupId)) continue;
      if (this.tasks?.store.pending(runtime.groupId).length) runtime.trigger({ type: 'task', detail: '后台任务状态有尚未展示的更新，请核对后决定交付或提问' });
      const [schedule] = this.store.dueSchedules(runtime.groupId, nowIso);
      if (schedule) runtime.trigger({ type: 'schedule', detail: `定时唤醒 #${schedule.id}：${schedule.note}`, scheduleId: schedule.id });
    }

    const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: this.config.timezone, hour: 'numeric', hour12: false }).format(new Date())) % 24;
    if (hour === this.config.sleepHour) {
      for (const runtime of this.runtimes.values()) {
        if (!runtime.isActive) continue;
        const group = this.store.getGroup(runtime.groupId);
        const sinceSleep = group.lastSleepAt ? Date.now() - Date.parse(group.lastSleepAt) : Infinity;
        if (sinceSleep > 20 * 3_600_000 && !runtime.isRunning) {
          runtime.runTurn({ type: 'sleep', detail: '每日睡眠整理' }).catch((err) => console.error(`[Chat:${runtime.groupId}] sleep error:`, err));
        }
      }
    }

    if (this.tickCount % 10 === 0) {
      try { this.audio.cleanup(); } catch (error) { console.error('[Chat] 音频缓存清理失败', error); }
      for (const runtime of this.runtimes.values()) {
        if (runtime.isActive) this.memory.backfillEmbeddings(runtime.groupId).catch(() => undefined);
      }
    }
  }

  /* ─── 状态 ─── */

  statusText(groupId: number): string {
    const group = this.store.getGroup(groupId);
    const enabled = this.isEnabled(groupId);
    const tz = this.config.timezone;
    const turns = this.store.recentTurns(groupId, 3);
    const lines = [
      `聊天模式：${enabled ? '开启' : '关闭'}${this.deps.isCampaignActive(groupId) ? '（跑团中，暂停发言）' : ''}`,
      `agent：${this.config.isDevin ? `devin ${this.config.model}` : this.config.command[0]}｜进程 ${this.isolated ? (this.isolated.peek(groupId) ? '隔离运行中' : '隔离待命') : this.client?.alive ? '运行中' : '未启动'}｜会话 ${group.sessionId ?? '无'}（${group.sessionTurns} 轮）`,
      `上次心情记录：${describeMood(recordedMood(group.mood))}`,
      ...(this.tasks ? [`后台任务：${this.tasks.ready ? '本地沙盒就绪' : this.tasks.unavailable}｜本群 ${this.tasks.store.list(groupId).filter((t) => ['queued', 'running', 'waiting_input'].includes(t.state)).length} 项待办`] : []),
      `记忆：${this.store.countMemories(groupId)} 条｜表情包：${this.store.countStickers()} 个｜语义检索：${this.memory.semanticEnabled ? '开' : '关'}｜Codex：${this.codexReady ? `最近24小时 ${this.codexClient.usedToday()} 次，无本地次数上限` : '不可用'}`,
      `上次发言：${group.lastSpokeAt ? formatTime(group.lastSpokeAt, tz, true) : '无'}｜上次睡眠整理：${group.lastSleepAt ? formatTime(group.lastSleepAt, tz, true) : '无'}`,
    ];
    if (turns.length > 0) {
      lines.push('最近轮次：');
      for (const t of turns) lines.push(`  ${formatTime(t.startedAt, tz, true)} [${t.thinkingLevel}] ${t.trigger.slice(0, 30)} → ${t.error ? `出错: ${t.error.slice(0, 60)}` : `${t.stopReason ?? '进行中'}，发了 ${t.sentCount} 条`}`);
    }
    return lines.join('\n');
  }

  lastInnerThought(groupId: number): string {
    const row = this.store.db.query<{ inner_text: string; started_at: string }, [number]>(
      "SELECT inner_text, started_at FROM chat_turns WHERE group_id = ? AND inner_text != '' ORDER BY id DESC LIMIT 1",
    ).get(groupId);
    return row ? `${formatTime(row.started_at, this.config.timezone, true)} 的内心独白：\n${row.inner_text.slice(0, 800)}` : '还没有内心独白记录。';
  }
}
