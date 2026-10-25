# 实际仓库结构

## 目录树

```
coc-bot/
├── src/
│   ├── server/
│   │   └── index.ts             # 服务入口（HTTP + WebSocket + 命令路由）
│   │
│   ├── api/                     # REST API 路由
│   │   ├── PlayerRoutes.ts      # /api/player/* （玩家端 + token 认证）
│   │   └── AdminRoutes.ts       # /api/admin/* （管理端 + secret 认证）
│   │
│   ├── storage/
│   │   ├── Database.ts          # SQLite schema / 迁移
│   │   ├── ModuleAssetStore.ts  # 模组资产与规则包的行映射 / 查询辅助
│   │   └── RoomDirectorStore.ts # 房间关系存取（兼容旧 director_prefs_json 解析）
│   │
│   ├── runtime/                 # 消息路由、模式切换、Campaign 管理
│   │   ├── ModeResolver.ts
│   │   ├── CampaignHandler.ts   # Campaign 模式处理（焦点频道 + per-channel 队列 + 成员过滤）
│   │   ├── CampaignOutputDelivery.ts # 跑团输出统一投递（群聊/图片/私聊 sidecar）
│   │   ├── OpeningDirector.ts   # 开场导演（opening skeleton + beat 文本生成）
│   │   ├── SessionState.ts      # 会话状态管理（kp_events 回放 + SceneChannel + 模组资产 overlay）
│   │   ├── SessionDirector.ts   # 持续推进导演（DirectorCue 生成）
│   │   ├── MessageRouter.ts
│   │   └── VisibilityPlanner.ts
│   │
│   ├── adapters/                # NapCat/OneBot 适配层
│   │   └── napcat/
│   │       ├── NapCatTransport.ts
│   │       ├── NapCatEventNormalizer.ts
│   │       └── NapCatActionClient.ts
│   │
│   ├── chat/                    # 聊天模式（AI 自由聊天 agent）
│   │   ├── ChatManager.ts       # 总控：agent 进程/会话、MCP 端点、入站先入库、启动恢复、开关、定时
│   │   ├── ChatAgentRuntime.ts  # 单群运行时：唤醒/合批、观察快照与一次性发送凭证、发送后接续、工具副作用
│   │   ├── ChatTools.ts         # 暴露给 agent 的 MCP 工具
│   │   ├── ChatMemberDirectory.ts # 本群完整成员名单：按需读取、短期缓存与刷新，不写交流档案
│   │   ├── PromptBuilder.ts     # AGENTS.md（稳定前缀）+ 最近对话/新消息/待办 prompt
│   │   ├── ChatPrompts.ts       # Markdown 提示词加载，不判断语义
│   │   ├── prompts/            # 核心/默认准则/轮次/睡眠 + skills（参与、表达、研究、记忆、成长）
│   │   ├── ChatStore.ts         # chat_* 表、FTS 索引
│   │   ├── ChatMemory.ts        # 长期记忆写入与混合检索
│   │   ├── ChatEmbedding.ts     # 群聊独立的本地向量后端（Ollama / Qwen3）
│   │   ├── ChatPersona.ts       # 人设版本 + 原始情绪记录（由 LLM 判断变化）
│   │   ├── ChatMedia.ts         # 图片/表情包下载与收藏
│   │   ├── CodexClient.ts       # Codex CLI 外援（推理/画图、额度、只读用户 Broker 桥接）
│   │   ├── EgressGuard.ts       # 外发拦截与频率熔断
│   │   ├── MessageRenderer.ts   # OneBot 消息段 → 模型可读文本
│   │   ├── TextTokens.ts        # 中文二元组分词（FTS）
│   │   ├── QQFaces.ts           # QQ 系统表情 id ↔ 名称
│   │   ├── ChatConfig.ts / ChatTypes.ts
│   │   ├── harness/             # 本地 Worker Broker/Client、持久任务监督/事件/产物与 MCP 工具
│   │   ├── acp/                 # ACP 客户端 + 模型/effort 配置兼容 + 权限裁决
│   │   └── mcp/                 # 最小 MCP Streamable-HTTP 服务端
│   │
│   ├── commands/                # 骰子/角色卡命令体系
│   │   ├── CommandRegistry.ts
│   │   ├── CommandParser.ts
│   │   ├── HelpCommand.ts
│   │   ├── dice/               # .r .rd .ri .init 等
│   │   ├── sheet/              # .pc .st .set .nn
│   │   ├── coc7/               # .ra .rc .sc .coc .setcoc .en .ti .li
│   │   ├── fun/                # .jrrp .regen .name .gugu .v50
│   │   ├── room/               # .room（跑团房间生命周期）
│   │   ├── module/             # .mod（模组列表/详情）
│   │   ├── chat/               # .chat（聊天模式）
│   │   └── web/                # .web（登录/房间链接）
│   │
│   ├── domain/                  # 领域策略
│   │   ├── policy/KPGuardrails.ts
│   │   └── visibility/KnowledgeVisibility.ts
│   │
│   ├── ai/                      # AI 客户端、Prompt、KP 流水线
│   │   ├── client/DashScopeClient.ts
│   │   ├── client/OpenCodeClient.ts   # OpenCode serve HTTP 客户端（百炼 Coding Plan）
│   │   ├── client/HybridAiClient.ts   # OpenCode 优先 + DashScope 回退混合客户端
│   │   ├── config/
│   │   │   ├── KPTemplateRegistry.ts    # 内置 + 自定义模板管理（DB 集成）
│   │   │   ├── DimensionDescriptors.ts  # 五维行为描述表（基调/灵活度/引导度/致命度/节奏 × 5 档位）
│   │   │   └── PromptComposer.ts
│   │   ├── context/
│   │   │   └── ContextBuilder.ts        # 7 层上下文组装（含 Layer 1.5 模组规则包 / 结构化资产）
│   │   └── pipeline/
│   │       └── KPPipeline.ts            # AI KP 主流水线（生成 + 指令抽取 + guardrail + overlay）
│   │
│   ├── memory/                  # 事件日志、摘要
│   │   ├── events/
│   │   │   ├── EventLog.ts
│   │   │   └── EventTypes.ts
│   │   └── summaries/SummaryService.ts
│   │
│   ├── knowledge/               # PDF 抽取、切片、索引、RAG
│   │   ├── pdf/PdfTextExtractor.ts
│   │   ├── chunking/ChunkPipeline.ts
│   │   ├── indexing/KnowledgeIndexer.ts
│   │   └── retrieval/           # RAG 检索服务
│   │
│   ├── rules/                   # CoC7 规则解析
│   │   ├── coc7/
│   │   │   ├── CheckResolver.ts
│   │   │   ├── SanityResolver.ts
│   │   │   └── CombatResolver.ts
│   │   └── dice/DiceEngine.ts
│   │
│   ├── storage/
│   │   ├── Database.ts          # SQLite 单实例，含所有表定义和迁移
│   │   ├── TokenStore.ts        # 玩家 Web 登录 token 管理
│   │   └── UserSettingsStore.ts # 用户设置（默认骰/昵称）
│   │
│   ├── import/                    # Excel 导入
│   │   └── ExcelCharacterParser.ts  # Excel 角色卡解析（人物卡 sheet → CharacterPayload）
│   │
│   └── shared/                  # 内部共享类型（非 web 用）
│       ├── contracts/
│       │   ├── AIContracts.ts
│       │   ├── CampaignContracts.ts
│       │   └── RuntimeContracts.ts
│       └── types/
│           ├── Campaign.ts
│           ├── Character.ts
│           ├── StoryDirector.ts # 房间关系 / 系统导演策略 / OpeningPlan / DirectorCue 类型
│           └── Session.ts
│
├── web/                         # SolidJS Web 控制台（独立子项目）
│   ├── src/
│   │   ├── pages/
│   │   │   ├── player/          # 玩家端页面
│   │   │   │   ├── Player.tsx
│   │   │   │   ├── Characters.tsx
│   │   │   │   ├── CharacterForm.tsx   # 7-Tab 车卡（基本/技能/资产/战斗/背景/法术/同伴 + 武器库选择器）
│   │   │   │   ├── Reference.tsx       # 参考资料页面（武器/防具/载具/疯狂/属性）
│   │   │   │   ├── Scenarios.tsx
│   │   │   │   ├── Rooms.tsx
│   │   │   │   └── RoomDetail.tsx
│   │   │   └── admin/           # 管理端页面
│   │   │       ├── Admin.tsx
│   │   │       ├── Sessions.tsx
│   │   │       ├── ScenarioManager.tsx
│   │   │       ├── KnowledgeManager.tsx
│   │   │       ├── KPStudio.tsx          # KP 人格模板管理（五维滑块 + CRUD）
│   │   │       └── RoomManager.tsx
│   │   ├── app.css              # Tailwind CSS 入口 + 自定义暗色主题（@theme 12 色）
│   │   ├── api.ts               # 统一 API 客户端（playerApi / adminApi）
│   │   └── index.tsx            # 应用入口 + 路由
│   ├── package.json             # SolidJS + Tailwind CSS v4 + Vite 6
│
├── scripts/                     # 离线 Bun 脚本
│   ├── import-pdfs.ts           # PDF/TXT/DOCX 导入 + 切片
│   ├── extract-excel-data.ts    # Excel → JSON 参考数据提取
│   ├── build-indexes.ts         # 构建向量索引
│   ├── rebuild-summaries.ts
│   └── replay-events.ts
│
├── docs/                        # 文档
│   ├── architecture/
│   ├── ops/
│   ├── web/
│   ├── GETTING_STARTED.md
│   ├── ROADMAP.md
│   └── TEST_LOG.md
│
├── data/                        # 运行时数据（git 忽略）
│   ├── reference/               # CoC7 参考数据 JSON（从 Excel 提取）
│   │   ├── weapons.json         # 武器表（104 件，已过滤术语解释行）
│   │   ├── armor.json           # 防具表（85 件）
│   │   ├── vehicles.json        # 载具表（85 辆）
│   │   ├── phobias.json         # 恐惧症 D100（100 条）
│   │   ├── manias.json          # 狂躁症 D100（100 条）
│   │   ├── insanity-symptoms.json # 疯狂即时/总结症状 + 规则
│   │   ├── occupations.json     # 职业表（230 个）
│   │   ├── branch-skills.json   # 分支技能 + 技能等级说明
│   │   └── attribute-descriptions.json # 属性值段说明
│   ├── knowledge/
│   │   ├── manifest.json        # 文件索引
│   │   ├── raw/                 # 纯文本
│   │   ├── chunks/              # 切片 JSON
│   │   ├── indexes/             # 向量索引（.bin）
│   │   └── images/modules/      # 模组图片
│   └── storage/
│       └── coc-bot.db           # SQLite 数据库
│
├── package.json
├── tsconfig.json
├── .env.example
└── .gitignore
```

## 模块职责

### src/server + src/api

Bun HTTP 服务层，负责：
- HTTP API 路由（`PlayerRoutes.ts` / `AdminRoutes.ts`）
- WebSocket 连接 NapCat
- SSE 实时消息推送
- 静态资源托管（`web/dist/` 构建产物）

### src/runtime

运行时路由层，负责：
- 消息路由（群聊/私聊）
- Dice Mode / Campaign Mode 切换
- 可见性规划

### src/adapters

外部系统适配层，负责：
- NapCat/OneBot 协议适配
- 事件归一化
- 发消息/发图片（`NapCatActionClient`）

### src/chat

草稿复核的管理员人设由`ChatManager`按现有覆盖优先级选取，与历史/草稿资料分开传入；事实、追问和人设反馈仍由Markdown规则及模型判断。`scripts/chat/eval-chat.ts`支持同一ACP会话的连续合成对话、复核/发送/研究完成阶段的活动消息注入，以及自动后续轮次静止检查，逐轮保存输入、外发及错误。

`reply-basis`先整理不含待审草稿的来源，`reply-review`再对照正文。`ChatManager`持有每群一份临时简报，`ChatReplyReview`按来源、配置及规则哈希检查复用；群会话重置/关闭、服务停止时清理。程序验证流程与资料有效性，不自行分类意图或重写回复。

聊天模式，负责：
- 通过 ACP 驱动外部 agent（默认 devin SWE-2），每群一个长会话；通过 MCP 给 agent 提供 QQ 动作、记忆、心情、人设等工具
- 每批新消息都交给 agent；是否说话、说什么由提示词里的说话准则（`data/chat/guidelines.md`）决定，程序不做判断
- 查人工具按昵称/群名片检索 NapCat 完整名单并分页返回候选；群隔离、缓存和协议转换由程序保证，辨认指代与是否 @ 由表达 skill 和 LLM 判断
- 默认核心与参与/表达/记忆/成长/研究/推理投入 skill 维护在 `src/chat/prompts/`，全文组装进会话规则；插话、复读、回答长短、冷笑话、成长、情绪与 effort/外援选择由 LLM 结合上下文判断，维护说明见 [chat-persona.md](chat-persona.md)
- `CodexClient.ts` 使用专用咨询提示，禁用 shell；`chat_codex_calls` 保留配置模型/effort、耗时和额度，外援回答以模型分析身份进入文字复核。这条只读咨询路径不代表已接入完整 GPT 任务 Worker
- 通用目标与缺口见 [chat-agent-harness.md](chat-agent-harness.md)。`harness/TaskStore` 自迁移 tasks/events/artifacts，`TaskSupervisor` 管队列/等待/继续/取消/预算/对账，用户 Broker 在 WSL 隔离完整 CLI；`sandbox/browser.ts` 提供同一隔离环境内的 Playwright/Chrome 控制，`TaskSkillCatalog` 按 `task-skills/catalog.json` 校验版本/哈希并只读挂载，运行事件记录目录快照。`TaskPublications` 维护 previews 表、来源授权/幂等/期限，`PreviewBroker` 为每次发布创建独立静态网关与隧道；`PreviewTls`、`preview-tunnel.ts` 和 `PreviewNetwork` 负责本地证书绑定、父进程租约/期限、公开入口实际字节验收。操作与剩余范围见[本地部署](chat-local-sandbox.md)；动态后端、附件导入、外部 MCP 权限与完整多模型子任务仍缺。
- 定时观察复用持久化唤醒工具（秒/分钟/绝对时间）；每轮提供连续最近对话与待办，唤醒不自动发送，相关性与是否取消由 LLM 判断
- 永久聊天记录与长期记忆（`chat_messages` / `chat_memories` / `chat_members` / `chat_persona_versions` 等表）
- 临时接续便笺`chat_work_notes`与读写工具：本群来源、修订冲突检查、历史保留；每轮自动提供内容与有界原话摘录，独立于人格/向量检索，不自动调度或外发
- 未读按顺序分批，分别维护最新观察窗口和连续确认位置；允许基于当前窗口先回应，未展示缺口不确认。正常轮次结束才消费已观察前缀，短答/进度不提前完成整批请求
- 多人连续对话使用一次性 `context_token` 绑定已读快照与单次外发，避免持续新消息反复撤销；发送成功结果可携带增量原话，由 LLM 决定合并、分条、补充或停止，不使用语义分类器
- `ChatReplyReview.ts`及独立reply-review skill：同模型新上下文核对实际待发文字，无QQ工具；`PASS`/`REVISE`协议、取消/证据更新检查、资源上限和会话缓存清理。语义判断由LLM完成，错误草稿退回修改，不自动裁剪正文
- 自动上下文仅关键词/成员召回，LLM 按需调用本地语义检索；SQLite 保存按模型隔离的向量，不引入独立向量数据库，见 [chat-memory.md](chat-memory.md)
- 精确原话与邻接记录、时间/游标分页、记忆取代链核对；外发串行及上下文刷新、有效轮次/会话凭据撤销；ACP增量工具信息合并后判权限。研究与验收取舍见 [chat-research-2026-10.md](chat-research-2026-10.md)，隔离回归与真实ACP样例位于 `scripts/chat/`。
- 代码层护栏：外发拦截、频率熔断、文件/网络/shell 权限裁决

### src/commands

命令处理层，负责：
- 命令注册和解析（`.r` `.ra` `.sc` `.st` `.pc` 等）
- CoC7 规则命令、趣味命令

### src/ai

AI 系统层，负责：
- DashScope 客户端封装（chat / 图像生成 / 60s 超时保护）
- KP 人格模板注册（5 个内置 + 自定义 CRUD，五维行为描述表：基调/灵活度/引导度/致命度/节奏）
- 7 层上下文组装（ContextBuilder）— 含 PC 自主性边界、公开团/秘密团隐私模式、守密一致性等硬约束
- KP Pipeline：介入判断 → RAG 检索 → 草稿生成（含重试）→ 守密过滤 → 公开/秘密模式下的 PRIVATE_TO 分流 → 检定增强（自动附 PC 技能值）→ 图片解析

### src/storage / Database.ts

存储层，单文件管理所有 SQLite 表定义和内联迁移：
- `characters` / `active_cards` — 角色卡
- `kp_sessions` / `kp_events` — AI KP canonical state
- `kp_scenes` / `kp_clues` / `kp_messages` / `kp_summaries` / `kp_pending_rolls` — legacy compatibility + cache
- `kp_templates` — 自定义 KP 人格模板
- `scenario_modules` / `scenario_module_files` — 模组管理
- `module_entities` / `module_items` / `module_rule_packs` — 模组资产层（关键 NPC/怪物、关键物品、模组规则包）
- `campaign_rooms` / `campaign_room_members` / `campaign_room_relation_groups` / `campaign_room_relation_participants` — 房间（用户侧 canonical aggregate）、成员、按当前房间 PC 卡建立的人物关系组；`director_prefs_json` 仅兼容保留
- `player_tokens` — 玩家 Web 登录
- `user_settings` — 用户设置（默认骰/昵称）

### web/

SolidJS + Tailwind CSS v4 Web 控制台（独立子项目），负责：
- 玩家端：7-Tab 车卡（含武器库选择器）、模组浏览、房间详情（消息历史与运行态统一挂在房间下）、参考资料（武器/防具/载具/疯狂/属性）
- 管理端：会话监控、模组管理、知识库
- 样式：Tailwind CSS v4 内联类，自定义暗色主题（`app.css`），无 CSS Modules

## 数据流

1. **QQ 消息流**：NapCat → adapters → server/index → commands/ai → storage
2. **Web API 流**：HTTP → api/PlayerRoutes|AdminRoutes → storage → JSON 响应
3. **实时流**（SSE）：kp_messages → `/admin/sessions/:groupId/messages/stream`
4. **AI KP 流**：消息 → KP判断 → RAG检索 + 上下文组装 → DashScope → 过滤 → 回复
