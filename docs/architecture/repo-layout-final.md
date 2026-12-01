# 实际仓库结构

2026-11-16：`scripts/ops/napcat-video-compat.ts`预演/备份/修补本机NapCat的NTV2COMPAT主视频句柄，`scripts/chat/fixtures/napcat-video-method.mjs`保存对应原方法片段；兼容和跨realm字节数组回归在`video.test.ts`，部署边界见[配置指南](../ops/napcat-setup.md#ntv2compat-转发视频兼容修补2026-11-16)。

2026-11-13：`src/chat/harness/WorkerProcess.ts`管理宿主helper的写入背压、两条输出流、截止和回收；`LocalWorkerBroker.ts`绑定HTTP/WS取消、并发容量与鉴权诊断。`scripts/chat/worker-lifecycle.test.ts`覆盖真实子进程、UTF-8拆块、取消/异常/关停、并发和Windows连续进程资源回收。

2026-11-08：`waiting`使用投影内短编号、两次候选返修与独立Codex high复核，`WaitingModelClient`隔离可选备用；`time`/`combat`/`chase`共享有来源的NPC游戏时间再生。`chaseActionBudget`与追逐验证共用攻击上限，`transaction`向作者/复核提供一致的回执职责和预算，`validation.transactionObject`只恢复有限末尾封装错误并保留原件审计。`CodexReviewBridge`允许无正文的明确上游重试，仍保留截止、取消和部分稿拒绝。专项来源、真实分钟/长局与故障记录见[11月8日研究](../research/keeper-reliability-pressure-2026-11-08.md)。

2026-11-07质量优先：`src/keeper/policy.ts`集中保存长调用边界与读取/候选预算；旧快速防御仅显式启用。`WaitingModelClient.ts`使用独立快速模型、进程与会话，只复用认证传输；`waiting.ts`投影当前读者材料、生成并独立复核临时片段，`WaitingStore.ts`单存审计和回执，不写世界事件/骰子。`runtime.ts`绑定回合取消与交付屏障，`CampaignOutputDelivery.ts`接QQ纯文本与确认撤回，`prompts/waiting*.md`约束事实和时间权限。Broker只给无工具review角色放行配置的等待模型。`scripts/keeper/probe-waiting-live.ts`保存隔离检查点、QQ替身、真实调用和原件/实现哈希。

`transaction`将待定追逐攻击的原批准队列、当前全语义哈希和精确后缀绑定，纯防御可复用小上下文意图/独立复核；新方法或状态改变回完整主持。`scripts/keeper/chase-response.test.ts`覆盖授权/故障/重放，`probe-weapon-live.ts`在真实检查点副本验证一条操作者持物动作并保存原件哈希、实际模型与规则结果，不作为盲测质量分。

`chase-route`将有来源的新路段在骰前追加到当前追逐窗口，保留原绝对位置、障碍、出口、耐久和行动点；模组包不变，延伸记录归入团状态。登记窗口末尾不等于道路终点或自动脱逃。`chase`保存随机结果已改变后续资格时的合法行动前缀，不向玩家虚构延误或披露未执行预案。

`aftermath`还判断追逐中的宿主NPC先攻，`store`原子排队、`runtime`有界接管，不靠玩家重复发言推进。`transaction`支持近战结果正文与已冻结追逐接续；不完整预案不会回滚合法防御，而交新宿主事务作后续决策。追逐全员失能保留真实位置，复杂分线/载具仍有边界。

`chase-rescue`处理同位置实际失能同伴的托住/拖行/放下，保存固定费用、检定与未付清的移动进度；`chase`按真实回合推进医疗、支持双向步行，并在结束回执保留参与者位置/状态。复杂搬运越障、多人合抬、载具装卸仍未覆盖。

`melee-equipment`维护有来源的近战类别和当前玩家实物登记；`reducer`只接受骰前准备，`combat`核对登记物仍在手。`combat`/`chase`在新遭遇保存同轮防御计数，临时接触交锋共享计数。`rule-evidence`同时保留备团固定依据与本地原件哈希/段落核验；`time.parallelJourneys`为上下文与提交共用并行行程资格，历史记录不删除。

同日后续：`transaction`包含经原计划授权的快速防御与原文有界复用，`combat-intent*.md`只判断防御意图；`advanced`用宿主顺序子回执在治疗后结算行动和整轮医疗，保持同一随机流及原子提交。`aftermath`/`prompts/aftermath.md`处理同场全员物理失能后的宿主NPC事务，队列与伤势原子提交，不能伪造PC选择或知觉。演练统计在`evaluation-metrics`，区分预检拒绝与真正进入Keeper的失败；`long-evaluate`支持在输出目录写`checkpoint.request`后于回合边界保存退出，并按实现/提示词哈希检查实跑期间未发生变更。

2026-11-07 Keeper扩展：`transaction`是默认掷骰前冻结/复核/执行协议；`world/{types,validation,kernel,read}`维护实体、因果反应、知识和计划，事件由`store`原子归档；`chase`/`vehicles`处理追逐与基础载具，`advanced`/`time`处理医疗、疯狂和实际游戏时间，`maneuvers`处理战技。`AgentKeeperClient`/`CodexReviewBridge`只复用聊天认证传输，`codex-catalog`提供版本限定的静态模型目录；不存在共享聊天会话、人格或QQ群工具。`scripts/keeper/{prepare-live,long-evaluate,chapters,inspect-evaluation,summarize-evaluation,probe-latency}`保存隔离真实演练与故障诊断，范围见[世界合同](keeper-world.md)与[迭代](../keeper/ITERATION-2026-11-07.md)。

2026-11-06 跑团以 `src/keeper/` 为当前实现：`scenario` 备团/来源复核，`context` 按需上下文，`harness` 工具循环/叙述/审阅，`rules`/`combat`/`reducer` 确定性判定，`store`/`runtime` 持久队列、检查点与交付，`handouts` 已批准图像，`prompts/*.md` 主持模块。`src/runtime/CampaignHandler.ts` 是兼容入口；旧 `KPPipeline`、`ContextBuilder`、`KPGuardrails`、`OpeningDirector`、`SessionDirector` 和空置路由/可见性规划器已删除。`SessionState` 留作历史读取和事件重放。新增 `TrpgCommand`、`src/shared/types/Keeper.ts`、`scripts/keeper/`、`docs/keeper/` 与研究档案；不复用或改写 `src/chat` 的人格/记忆。见[设计](keeper-harness.md)。

长期语境教学方案见[chat-social-learning.md](chat-social-learning.md)。`scripts/chat/collect-coaching.ts`直接只读采集有界历史片段，`collect-coaching.test.ts`验证群隔离、前后证据分开等边界。私有案例、用户教学版本、派生经验、待答状态和采样批次放在被忽略的`data/chat/coaching/`，独立于生产长期记忆；本聊天的定时回顾不是QQ群定时消息。

聊天理解链新增`src/chat/ChatImageSearch.ts`（真实反搜）、`CodexVisualInput.ts`（外援实际图像校验）、`scripts/chat/image-search.test.ts`、`smoke-image-search.ts`和同场景HTML生成/隔离复放脚本。行为仍在`src/chat/prompts/`维护，[设计与证据范围](chat-understanding.md)另述；运行报告及群图只存`tmp/`，不提交。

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
│   │   ├── CampaignHandler.ts   # KeeperRuntime 的兼容入口
│   │   ├── CampaignOutputDelivery.ts # 公开/私密/图片交付及逐项回执
│   │   └── SessionState.ts      # 旧事件读取与历史重放
│   │
│   ├── keeper/                  # 新团主链：备团、模型、规则、审阅与事务
│   │   ├── AgentKeeperClient.ts # 隔离SWE2主用，Codex CLI备用/复核
│   │   ├── scenario.ts          # 原文编译、来源复核与版本哈希
│   │   ├── harness.ts           # 有界工具循环与检定前准备审查
│   │   ├── review.ts            # 严格复核及按读者原句返修
│   │   ├── presentation.ts      # 数值回执与模型叙述分开交付
│   │   ├── rules.ts / combat.ts # 可信骰子、CoC基础规则与交锋
│   │   ├── reducer.ts           # 受限提案、现场读者与准备顺序
│   │   ├── store.ts / runtime.ts# 持久队列、事务、重试及交付记录
│   │   ├── context.ts / handouts.ts
│   │   └── prompts/             # 主持、调查、节奏、叙述与审阅
│   │
│   ├── adapters/                # NapCat/OneBot 适配层
│   │   └── napcat/
│   │       ├── NapCatTransport.ts
│   │       ├── NapCatEventNormalizer.ts
│   │       └── NapCatActionClient.ts
│   │
│   ├── chat/                    # 聊天模式（AI 自由聊天 agent）
│   │   ├── ChatManager.ts       # 总控：agent 进程/会话、MCP 端点、入站先入库、启动恢复、开关、定时
│   │   ├── ChatAgentRuntime.ts  # 单群运行时：唤醒/合批、全部附图与复核证据、观察快照与一次性发送凭证、持久交付回执与发送后接续
│   │   ├── ChatTools.ts         # 暴露给 agent 的 MCP 工具
│   │   ├── ChatMemberDirectory.ts # 本群完整成员名单：按需读取、短期缓存与刷新，不写交流档案
│   │   ├── PromptBuilder.ts     # ≤12KiB常驻人格/边界与模块目录 + 动态对话/心得/待办
│   │   ├── ChatPrompts.ts       # 固定Markdown目录、UTF-8预算与版本/哈希；不判断语义
│   │   ├── prompts/            # 核心/bootstrap/短轮次/独立复核 + 按需skills（含交付与后台任务）
│   │   ├── ChatStore.ts         # chat_* 表、FTS索引、chat_session_prompts原生会话规则绑定、chat_delivery_receipts成功回执
│   │   ├── ChatMemory.ts        # 长期记忆写入与混合检索
│   │   ├── ChatEmbedding.ts     # 群聊独立的本地向量后端（Ollama / Qwen3）
│   │   ├── ChatPersona.ts       # 人设版本 + 原始情绪记录（由 LLM 判断变化）
│   │   ├── ChatCharacter.ts     # 运营者按bot QQ号配置角色，每轮/复核读取，不从昵称或群消息推断
│   │   ├── ChatMedia.ts         # 图片/表情包、递归刷新QQ链接、按公网与流式边界读取候选图
│   │   ├── ChatImage.ts         # 本地Sharp压缩预览、重叠分块、方向/坐标与局部读取
│   │   ├── ChatImageAuthenticity.ts / ImageAuthenticityModel.ts # 本群原文件取证、固定模型/信任快照、离线进程与证据校验
│   │   ├── ChatAudio.ts / ChatAudioConfig.ts / ChatAudioTypes.ts # 受控音频、离线/可选云TTS、真实素材与限额
│   │   ├── ChatAudioStore.ts / ChatAudioTools.ts # 群属资产/字符预算与准备/导入/发送工具
│   │   ├── LocalChatTts.ts      # 默认CosyVoice3 B轻微提亮/限峰与参考校验；可选Qwen/VoiceDesign，离线协议和取消回收
│   │   ├── ChatVideo.ts         # 本群视频按需下载、QQ链接刷新、FFmpeg有界抽帧
│   │   ├── ChatTranscription.ts # 本地离线ASR进程、语音时间点/结果校验、串行资源与取消回收
│   │   ├── CodexClient.ts       # Codex CLI 外援（推理/画图、调用审计、只读用户 Broker 桥接）
│   │   ├── EgressGuard.ts       # 外发拦截与频率熔断
│   │   ├── MessageRenderer.ts   # OneBot 消息段 → 模型可读文本
│   │   ├── TextTokens.ts        # 中文二元组分词（FTS）
│   │   ├── QQFaces.ts           # QQ 系统表情 id ↔ 名称
│   │   ├── ChatConfig.ts / ChatTypes.ts
│   │   ├── harness/             # Worker、持久监督、TaskJournal/Evidence/Completion、ToolEffects及MCP/交付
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
│   │   └── visibility/KnowledgeVisibility.ts
│   │
│   ├── ai/                      # AI 客户端、Prompt、KP 流水线
│   │   ├── client/DashScopeClient.ts
│   │   ├── client/OpenCodeClient.ts   # OpenCode serve HTTP 客户端（百炼 Coding Plan）
│   │   ├── client/HybridAiClient.ts   # OpenCode 优先 + DashScope 回退混合客户端
│   │   ├── config/
│   │   │   ├── KPTemplateRegistry.ts    # 内置 + 自定义模板管理（DB 集成）
│   │   │   ├── DimensionDescriptors.ts  # 五维行为描述表（基调/灵活度/引导度/致命度/节奏 × 5 档位）
│   │   │   └── PromptComposer.ts        # 历史模板兼容；新团使用keeper/prompts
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
│   ├── chat/install-image-authenticity-runtime.ts # 固定MIT ONNX/官方信任快照和独立CPU Python安装器
│   ├── chat/image-authenticity/inspect.py # 本地像素检测、C2PA验签与低分辨率退出；无远端清单/OCSP
│   ├── chat/smoke-image-authenticity.ts # 不连接QQ的真实本地工具推理验证
│   ├── chat/benchmark-image-authenticity.ts # Bun研究入口，独立解释器、来源冻结与校准/保留分开
│   ├── chat/image-authenticity/benchmark.py # 公开配对图/历史来源采集、压缩模拟、完整混淆计数与模型选择
│   ├── chat/install-cosyvoice-runtime.ts # 固定CosyVoice3源码/模型/参考安装与校验
│   ├── chat/tts/cosyvoice.py     # B参考台词zero_shot协议，拒绝联网、限制成品与退出回收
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

`reply-basis`先整理不含待审草稿的来源，`reply-review`再对照正文及同一消息实际携带的图片。候选图预览只进入最终裁决，不进入来源简报或其缓存键；预览失败仍明确报告附件。`ChatManager`持有每群一份临时简报并传入群聊时区，`ChatReplyReview`向两阶段提供宿主当前本地日期，按来源、配置、日期/时区及规则哈希检查复用，同日返修可复用、跨本地午夜重建；群会话重置/关闭、服务停止时清理。研究/图片/表达规则与复核共同检查时效肯否断言和间接纠正，旧回复不证明当前事实。程序验证流程与资料有效性，不自行分类意图或重写回复。

`prompts/skills/vision/SKILL.md`维护整图/出处/梗意的证据区分与主动玩梗门槛；`view_image`支持本群引用或公开HTTPS候选URL二选一，候选实际画面与最终来源URL进入两阶段复核，失败留证。文字搜索加看图对比不冒充自动反向搜图，未知来源不推断AI生成；读取/重定向/大小/取消仍由代码校验。

当前事实优先由现有`web_fetch`取得实际正文供独立复核，原生网页工具的结果/字符计数不当作正文。`ChatAgentRuntime`按工具名及调用ID排除文字/音频发送的ACP反馈，旧草稿与评审意见不回流为来源，真实成功回执单独保留。`eval-chat.ts --sandbox`另启临时Broker与隔离Worker验证这条正文证据路径，结束后回收本次Worker，不使用生产QQ或存储。

`harness/WorkerLimits.ts`维护ACP输入48MiB、控制消息16MiB和持久聊天输出64MiB边界；Python控制帧/Unix HTTP及模型网关使用对应上限，超限写入立即失败。`ChatMedia`按流读取最多30MiB识图原文件，`ChatImage`限制6000万像素并生成最多768KiB的预览/重叠分块，返回方向纠正后的坐标、原图摘要和分页；`view_image`支持模型按需局部读取，多图共享16MiB预览预算，作者/复核共用实际视图，原图不被覆盖。详见[聊天图片](chat-images.md)。`sandbox/codex-protocol.ts`输入限48Mi字符，配合外层字节预算，避免旧帧限制和输入图片进度回显。`sandbox/transport.py`仅补齐原生搜索的`GetWebSearchResults`，其余账户接口不扩大；`browser-fetch.ts`和`PublicPage.images`保留有界的实际DOM图片候选地址与来源，图片标签不当成看图证据。

`ProxyUtil.configuredAgentProxy()`统一原生聊天与Windows隔离SWE模型线路配置；`LocalWorkerBroker.sweModelRoutes()`将模型代理与公开网页上行分离。`sandbox/transport.py`约束实际socket/原生curl时限，识别截断退出，避免在已开始的流中拼接第二个HTTP错误；`LocalWorkerClient`只输出允许字段的故障审计，凭据和请求正文不进入诊断。

`ChatAgentRuntime`在图片/输入大小被拒后，仅在无工具/发送副作用时调用`ChatManager.ensureSession`的被拒会话替换路径，创建新ACP会话后做一次文字回退。原有资料/图片引用、账号规则和数据库历史保留，旧ACP历史不删除；被拒图片不会混入独立复核的看图证据，取消与未读确认沿用原门禁。

`ChatReplyReview`还维护分阶段期限、首段输出/最终停止耗时和基础设施错误类型；`ChatManager`最多重试一次完整复核，已完成简报可复用，裁决始终重做。`ChatStore.chat_reply_recoveries`保留故障后未交付草稿、资料及成功回执；`ChatAgentRuntime`阻止未结清记录被静默消费，`send_message(recovery_id)`真实交付或`dismiss_unsent_reply`记录模型的结束依据后结清。`scripts/chat/smoke-reply-review.ts`复用真实隔离路径进行有界故障注入，无真实QQ发送。

`scripts/chat/smoke-mention.ts --live`从真实OneBot `at`段经`ChatManager.observeGroupMessage`自动调度，使用真实模型、正常独立复核、内存主库及QQ替身验证文字、同会话接续与带图提问。支持只读复制指定群已生成的核心/角色/准则，显式调用与轮次预算；逐轮保存工具轨迹、实际外发、持久回执和复核，并核对原生规则完整注入，不把内部答案或`end_turn`当成交付。

`IsolatedChatWorkers`对ACP退出后的WORKSPACE_BUSY作有限短重试回收；`sandbox/worker.py`把根目录验证与挂载分开，purge既有目录时不创建或挂载文件系统，保持活跃锁和路径校验。异常回收留诊断，防止临时复核FUSE挂载持续积累。

聊天模式，负责：
- 通过 ACP 驱动外部 agent（默认 devin SWE-2），每群一个长会话；通过 MCP 给 agent 提供 QQ 动作、记忆、心情、人设等工具
- 每批新消息都交给 agent；是否说话、说什么由提示词里的说话准则（`data/chat/guidelines.md`）决定，程序不做判断
- 查人工具按昵称/群名片检索 NapCat 完整名单并分页返回候选；群隔离、缓存和协议转换由程序保证，辨认指代与是否 @ 由表达 skill 和 LLM 判断
- 默认核心与参与/表达/记忆/成长/研究/推理投入 skill 维护在 `src/chat/prompts/`，全文组装进会话规则；插话、复读、回答长短、冷笑话、成长、情绪与 effort/外援选择由 LLM 结合上下文判断，维护说明见 [chat-persona.md](chat-persona.md)
- CodexClient保留咨询/图片的串行调用、审计及交付职责，不设本地调用次数上限；LocalWorkerBroker调用IsolatedCodexExpert，codex-acp.ts将完整Codex app-server接入同一任务Supervisor，真实认证由独立外层帧通道管理。
- `scripts/chat/sandbox/codex-protocol.ts`负责Codex JSONL逐帧/UTF8读取和图片事件元数据提取；只读挂载到Codex沙盒。图片base64不进入ACP进度，实际文件仍由产物接口读取；`smoke-codex-broker.ts --live --image`覆盖聊天生图工具和图片引用交付。
- 通用机制见[chat-agent-harness.md](chat-agent-harness.md)。harness目录含TaskStore/Supervisor/Control（父子任务、供应商usage账本、预算、恢复/steering）、TaskInputs（群文件/只读副本）、IsolatedChatWorkers（每群主聊天）、ApprovedMcp/TaskSkillCatalog（版本/群授权）、TaskPublications/PreviewBroker/AppRuntime/AppGateway（静态、文件和动态应用分享），以及独立认证网关。HarnessTools/LocalWorkerClient/LocalWorkerBroker提供`web_fetch`公开网页回退；sandbox/browser-fetch.ts读取有界页面快照，browser.ts支持只读公开模式，worker.py可选DoH校验的本机SOCKS5上行。sandbox/storage.py实现FUSE硬配额，transport.py实现外层认证与控制分离。操作见[本地部署](chat-local-sandbox.md)。
- 定时观察复用持久化唤醒工具（秒/分钟/绝对时间）；每轮提供连续最近对话与待办，唤醒不自动发送，相关性与是否取消由 LLM 判断
- 永久聊天记录与长期记忆（`chat_messages` / `chat_memories` / `chat_members` / `chat_persona_versions` 等表）
- `MessageRenderer` 通过 `get_forward_msg` 递归展开直接或被引用的合并转发，兼容内联 `content` / `node` 和深层图片；`ChatManager` 以每群队列保持异步展开期间的入库顺序，循环引用与读取失败不会中断整条消息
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
- 新跑团实现移至 `src/keeper`；旧上下文与KP流水线已移除。
- 供应商API继续服务知识索引、模组管理和其他功能，新团模型使用聊天同源CLI隔离通道。

### src/storage / Database.ts

`src/chat/RuntimeMemory.ts`管理独立的`chat_runtime_events`/`chat_runtime_state`运行参考表；ACP诊断、ChatManager/ChatAgentRuntime及QQ连接写入白名单观察。`ChatTools.read_runtime_status`只读本群及共享服务，`PromptBuilder`和独立复核接收脱敏资料；`prompts/skills/runtime/SKILL.md`决定如何理解和选择表达，不操作原长期记忆库。

本地沙盒的`scripts/chat/sandbox/storage.py`管理10GiB稀疏ext4镜像与空闲扩容，`maintenance.py`在runner锁内整理固定HOME路径的缓存、日志和旧CLI会话，`maintenance_test.py`验证留存、WAL和路径边界。这里的引擎运行状态与下述bot业务数据库分开；长期记忆、群聊原文、成员、人设和便笺不进入沙盒清理路径。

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
4. **Keeper 流**：消息 → 持久输入队列 → 来源/规则工具 → 检定前审查与回执 → 受限提案 → 按读者叙述 → 独立复核 → 原子提交 → 可恢复交付。


2026-11-07规则依据补充：`keeper/rule-evidence`保留备团转换/派生依据，并为已支持的零HP合同核验本地完整原件与段落边界；`harness`按实际机械状态预载、`store`按团冻结原件，作者与复核共享依据。来源不会决定NPC意图或玩家情绪。失能/追逐与来源边界见`docs/research/keeper-rule-audit-2026-11-07.md`及`keeper-chase-followup-2026-11-07.md`。

2026-11-11补充：`keeper/aftermath`调度普通交锋的清醒/分线NPC先攻，`transaction`限定观察受众与先SAN后攻击的顺序，原子队列仍由`store`提交；`harness`为action/world共同预载真实规则原件。`combat`付费个人移动、`reducer`同步唯一位置并阻断免费NPC转场；`read_clue`保存公开媒体实际读到的部分。`combat`回执独立保留攻击档案计数供`chase`同步，不因临时交锋结束丢失额度。327项Keeper回归与类型检查通过；实测结果及范围见`docs/research/keeper-npc-continuation-2026-11-11.md`，不表示支持独立多场并行交锋或完整模组验收。
