# 快速开始指南

聊天模式的开关使用 `.chat on/off`。默认人格、自然群聊表达、插话/复读分寸和成长规则采用可编辑 Markdown skill；配置入口、覆盖关系与生效方式见 [群聊人格与提示词维护](architecture/chat-persona.md)。它的外部 ACP agent 配置与下列 AI KP 的 DashScope 配置独立。

目标是让 bot 具备通用 Agent harness：规划、工具循环、文件/代码/浏览器执行、长任务、恢复、受控 skills/MCP、子任务、多模型和产物交付。方案及现有缺口见[通用 harness 架构](architecture/chat-agent-harness.md)，优先复用 Devin/SWE-2 上游引擎，在隔离 Worker 中运行，并由 Bun 管理通道和任务监督。本地底座采用 WSL2 + Bubblewrap + cgroup，支持独立任务、等待/继续/取消、重启对账、交互浏览器、版本化任务技能及实际文件/静态公网预览。部署、浏览器/隧道安装与边界见[本地任务沙盒](architecture/chat-local-sandbox.md)。聊天宿主继续保持 `CHAT_AGENT_EXEC=deny`；动态后端、群附件导入、外部 MCP 授权和完整 GPT Worker 等能力仍待实现。

网页小游戏与临时地址只是跨能力验收的例子，[执行/网页交付专项](architecture/chat-agent-execution.md)保留 E2B 和预览网关的研究；报告、数据文件、代码或其他服务均应复用同一个任务/执行/产物底座。

思考投入由 `src/chat/prompts/skills/reasoning/SKILL.md` 指导模型选择：普通轮次 medium、复杂实现/诊断 high、max 留给证据充分的关键难点；ACP 兼容独立 thought_level 与旧版具体模型项，显式选实际档位，不继承 CLI 默认 high；可直接咨询 Codex，无须先用 SWE-2 max。`ask_codex` 省略 effort 时使用 medium，可显式 high/xhigh；配置模型仍由 `CHAT_CODEX_MODEL` 决定。启动新代码会为 `chat_codex_calls` 自动补充 model/effort 列，保留历史与限额，失败调用仍计数。代码需重启 bot，提示词与工具说明需重置旧会话后完整生效。确定性验证：`bun run chat:test`；模型行为样例使用 `--case=reasoning-calculation,reasoning-sandbox-gap --thinking=medium --review=on`。

群聊长期记忆的语义检索使用本机 Ollama / Qwen3-Embedding 0.6B，不依赖 DashScope 套餐。日常上下文只走关键词与成员关联，需要回忆时由模型调用检索工具；部署、配置及故障回退见[群聊记忆架构](architecture/chat-memory.md)。

启用本地任务后，只读 Codex 外援也通过用户身份的本机 Broker 调用，个人登录文件不复制进 LocalSystem 或任务沙盒；主服务每日额度与失败记录继续生效。独立 effort 策略与完整 GPT 执行 Worker 分开，后者仍待实现。排查及实际限制见[本地部署](architecture/chat-local-sandbox.md#只读-codex-外援)。

查群友通过已有 NapCat 连接读取完整成员名单，不需要新配置；支持昵称、群名片和 QQ 号查询，名单按需缓存 5 分钟并可主动刷新。是否 @ 由表达 skill 指导模型判断，具体行为与数据边界见[查人与提醒](architecture/chat-persona.md#查人与提醒)。

聊天整体研究与本轮实现见[迭代说明](architecture/chat-research-2026-10.md)。开发验证可运行 `bun test scripts/chat/harness.test.ts`；`bun run scripts/chat/eval-chat.ts --live` 用本机 Devin 在合成群和内存库中演练，QQ 发送被替换为本地记录。代码/工具更新需重启 bot，并重置已有聊天会话：可通过管理员 `.chat reset`，或在停服维护窗口备份数据库后重置开启群的会话关联与轮次。记忆保留；默认人格和准则更新不会覆盖已有管理员版本。

复杂委托的临时接续便笺由模型按需维护，重置后仍带入上下文；无需用户学习新指令。首次运行新代码会自动创建`chat_work_notes`表，原有长期记忆保留。便笺不会自动发言或催问。隔离验收可加`--case=handoff,handoff-cancel`，或用`--thinking=high`做对照，后者只改变验收进程的档位，不改生产配置。

文字发送前默认进行独立上下文复核，检查编造安排、多余追问与人设反馈。先不看草稿整理来源，再核对正文，通常增加两次模型调用；来源不变的返修可复用简报。未通过的草稿不会先发到群里，作者收到内部意见后重新提交。此步骤增加延迟；`CHAT_REPLY_REVIEW=false`可关闭，需重启服务。复核不是正确性保证，不回滚此前其他工具动作；不可用时不会静默跳过并发出文字。

多人连续发言时，bot 不必等全群完全安静才回应。发送工具发现新对话会先交给模型一次并提供一次性`context_token`，模型决定继续、改写或放弃；发送成功后，期间的新消息会附在工具结果里继续处理。这个凭证是内部并发协议，不需要群友或管理员使用。模型可以按语境合并回复、分别引用或先短答再补充，短答本身不会提前把整批请求标为完成。**发送成功只代表那一条已经交付，不代表还要继续接话；普通闲聊和旁人互动仍可由模型选择安静。**

多人活动注入验收：`bun run scripts/chat/eval-chat.ts --live --case=multi-party-independent,multi-party-live-followup,research-cancelled,incremental-research-delivery --review=on`。覆盖同批多人、复核期间新增提问、发送后追加问题、研究取消和短答后补完整结果；仍是合成群与模拟 QQ 传输。

针对性实测：`bun run scripts/chat/eval-chat.ts --live --suite=quality --repeat=2 --label=candidate`；`--suite=quality-holdout`测试不同措辞与领域，`--suite=quality-transfer`包含共同回忆、普通知识、条件改写、标题误导和创意方案。`--review=off`与`--review=on`只改变隔离验收的复核开关，可在同一提示词下对照。报告保存原始输入、外发、工具轨迹、草稿/复核意见、提示词快照和哈希；评审标准不提供给被测模型，语义结果需要阅读上下文检查，程序不会按问号数量判定质量。

聊天连续反馈验收可用`bun run scripts/chat/eval-chat.ts --live --suite=quality-persona --repeat=2`：含蓄反馈、明确边界、旁人起哄、话题切换和管理员自定义人设。下一轮在上一轮真实完成后才注入，默认复用ACP会话；报告中的`conversationTurns`保留每轮用户输入和外发，不能只看最终一条或复核的PASS判断是否改善。全部使用隔离合成资料，不发送到真实QQ。

## 环境要求

- [Bun](https://bun.sh) >= 1.1
- NapCatQQ（已启动，配置 WebSocket + HTTP）
- 阿里云百炼 API Key（DashScope）

---

## 1. 安装依赖

```bash
bun install
```

---

## 2. 配置环境变量

```bash
cp .env.example .env
```

编辑 `.env`：

```env
DASHSCOPE_API_KEY=sk-xxxx        # 阿里云百炼 API Key（AI KP 必须）
NAPCAT_WS_URL=ws://127.0.0.1:3003
NAPCAT_HTTP_URL=http://127.0.0.1:3002
NAPCAT_TOKEN=                    # NapCat 鉴权 Token（可留空）
SERVER_PORT=28765                # HTTP 管理接口端口
DATABASE_PATH=./data/storage/coc-bot.db  # SQLite 路径（可选）
DASHSCOPE_STREAM_TIMEOUT_MS=120000       # AI 流式调用超时（可选，默认 120 秒）
ROOM_REVIEW_TIMEOUT_MS=1200000           # 房间审卡超时（可选，默认 20 分钟）
```

### 聊天模式与 Windows 服务

管理员账户运行的普通终端仍可能使用非提升令牌，直接控制服务被拒不代表账户没有管理员启动能力。已获维护授权时，可按本机现有策略用`Start-Process -Verb RunAs -WindowStyle Hidden`启动维护脚本，并通过结果文件、服务状态及新进程核实执行结果；这是本机2026-10-22实际完成重启的方式。参数用法见[PowerShell官方说明](https://github.com/MicrosoftDocs/PowerShell-Docs/blob/main/reference/7.7/Microsoft.PowerShell.Management/Start-Process.md)。

批量重置会话应在服务完全停止、旧bot进程退出后进行：先保存可验证的SQLite备份和原会话字段，再仅重置`enabled=1`群的`session_id`与`session_turns`（并记录更新时间），随后启动服务。这与`.chat reset`一样保留消息、记忆、人设、成员、便笺、提醒和已读游标；新会话在下一次唤醒时创建。不要为了验证而向群里注入测试发言。重启后核对`/api/health`、NapCat连接及`[Chat] 聊天模式已就绪`。

以 LocalSystem 运行的服务不共享个人账户的 PATH 和 Devin 登录。此时在 `.env` 的 `CHAT_AGENT_COMMAND` 数组中指定 `devin.exe` 的绝对路径，并保留 `--config` 指向项目的 `data/chat/devin-config.json`。通过未提交的 `.env` 提供现有登录的 `WINDSURF_API_KEY`；不要把凭证写进命令参数或日志。ACP 优先读取该环境变量，详见 [Devin ACP 命令说明](https://docs.devin.ai/cli/reference/commands)。Bun 会展开 `.env` 中的 `$`，凭证中的字面量 `$` 要写成 `\$`，详见 [Bun 环境变量说明](https://bun.com/docs/runtime/environment-variables)。

`CHAT_AGENT_PROXY=off` 明确禁用 Devin 代理；填写代理 URL 时使用该代理，端口不可达才回退系统设置。若当前代理可连接但模型请求失败，应先验证直连能否成功，再选择配置。修改环境变量后重启服务。

`.chat on` 成功只说明群开关已保存；`/api/health` 正常也不代表外部模型已连通。无回应时检查服务日志中的 `[Chat]` 与 `[Chat:<群号>]`：`uv_spawn 'devin'` / `ENOENT` 表示启动程序找不到；实际轮次结束的 `sent` 才能确认是否发出了回复。服务恢复后会重新调度已开启群的未读消息，是否需要补答仍由模型判断，不清除长期记忆或成长记录。

---

## 3. 导入知识库（可选，AI KP 需要）

将 CoC7 规则书 PDF、模组 PDF 放到项目根目录，然后：

```bash
# 提取文字并切片
bun run import-pdfs

# 构建向量索引（推荐加 --embed 使用真实语义向量）
bun run build-indexes:rules    # 规则书索引
bun run build-indexes:scenario # 模组索引

# 或一键全部构建
bun run build-indexes:all
```

> **注意**：`--embed` 需要 `DASHSCOPE_API_KEY`。不加则使用哈希伪向量（检索精度低，适合测试）。

---

## 4. 启动 Bot

```bash
bun run dev
```

成功后控制台会显示：

```
=== CoC Bot 启动 ===
[Bot] logged in as <昵称> (<QQ号>)
[Server] HTTP on http://localhost:28765
=== CoC Bot 就绪 ===
```

---

## 5. Web 控制台

Bot 内置 Web 控制台，分为**玩家端**和**管理端**，通过浏览器访问 `http://localhost:28765`。

### 玩家端登录

**私聊机器人**发：

```
.web login
```

机器人回复一个带 24h 有效 token 的直达链接，点击即可登录玩家端。

> ⚠️ `.web login` 只在私聊有效，群内发送会提示去私聊。

### 玩家端功能

| 页面 | 功能 |
|------|------|
| 我的角色卡 | 查看/新建/编辑角色卡（两步车卡向导），支持导入 Excel 和下载空白卡模板 |
| 可用模组 | 浏览已导入模组（简介/时代/职业约束/主属性总点要求） |
| 房间 | 创建/加入房间，选 PC，从 Web 触发开团；房间详情支持在“房间信息 / 消息历史”标签间切换，查看完整跑团记录，并可在开团前直接切换模组 |

### Web 车卡流程（推荐）

1. 进入「我的角色卡」→「新建角色卡」
2. **Step 1**：点「🎲 掷骰（4组）」生成 4 组属性对比表，选一组
3. **Step 2**：填姓名/职业/时代，分配职业技能点和兴趣点，填写背景故事
4. 点「💾 保存」→ 自动同步到 bot，无需发任何 QQ 命令

### 管理端登录

在 `.env` 中设置 `ADMIN_SECRET`，然后在管理端登录页输入密码。

### 管理端功能

| 页面 | 功能 |
|------|------|
| 会话监控 | 查看所有群的跑团状态，实时消息流 |
| 跑团管理 | start/pause/resume/stop，手动切换场景，线索管理 |
| KP Studio | KP 人格模板管理——五维滑块调节（基调/灵活度/引导度/致命度/节奏）+ 自定义设定语 |
| 模组管理 | 创建模组，上传文档/图片，AI 生成图片 |
| 房间管理 | 查看所有房间、消息历史、运行态、KP 设定和强制删除 |
| 知识库 | 上传规则书 PDF，查看导入状态 |

---

## 6. 骰子模式命令（随时可用）

| 命令 | 示例 | 说明 |
|------|------|------|
| `.r` | `.r 3d6+2` | 掷骰（无参数用 .set 设置的默认骰，默认D100） |
| `.r#N` | `.r#3 1d100` | 多轮掷骰 |
| `.rb` / `.rp` | `.rb 侦查` | 奖励骰 / 惩罚骰 |
| `.rh` | `.rh 心理学` | 暗骰（结果私聊，群内只显示提示） |
| `.ra` | `.ra 侦查` | 技能检定（自动读卡） |
| `.rc` | `.rc 60` | 直接指定技能值检定 |
| `.sc` | `.sc 1d6/1d10` | 理智检定 |
| `.ti` / `.li` | `.ti` | 临时/总结疯狂症状 |
| `.ri` | `.ri +2 独眼怪` | 先攻掷骰（D20），自动加入并显示顺序列表 |
| `.init` | `.init` | 查看当前先攻顺序列表 |
| `.init clr` | `.init clr` | 清空先攻列表 |
| `.set` | `.set 20` | 设置个人默认骰子面数（`.set` 重置为D100） |
| `.coc` | `.coc` | 随机生成人物属性 |
| `.st` | `.st 力量:60 侦查:70` | 录入角色属性/技能 |
| `.pc new 李明` | `.pc new 李明` | 新建角色卡 |
| `.pc show` | `.pc show` | 查看当前角色卡 |
| `.pc list` | `.pc list` | 列出所有角色卡 |
| `.en 侦查` | `.en 侦查` | 技能成长 |
| `.setcoc` | `.setcoc 1` | 设置房规 |
| `.name cn 3` | `.name en` | 随机中/日/英文姓名（最多10个） |
| `.nn 卡特` | `.nn del` | 设置/删除骰子对你的称呼（AI KP 会用） |
| `.jrrp [话题]` | `.jrrp 跑团` | 今日人品（可追加话题作评语参考） |
| `.help` | `.help` | 查看所有命令 |

---

## 7. AI KP 跑团模式

### 典型流程

```
# ── 准备阶段（在 QQ 群） ──────────────────────────────

# 查看可用模组（含模组 ID）
.mod list

# KP 创建跑团房间（可选绑定模组 ID）
.room create 与苏珊共进晚餐 abc12345

# 玩家加入房间，机器人私发 Web 车卡链接
.room join f3a9c1b2

# ── 车卡阶段（在 Web 控制台） ────────────────────────
# 1. 私聊机器人发 .web login 获取登录链接
# 2. 打开链接 → 「我的角色卡」→「新建角色卡」掷骰车卡
# 3. 进入「房间」→ 选择本次跑团使用的角色卡
# 4. 房间创建者可在房间详情里切换模组，系统会自动覆盖为新模组默认筛卡条件
# 5. 房间创建者也可继续微调主属性总点要求；默认继承模组值 460，也可留空

# ── 开团（在 QQ 群） ─────────────────────────────────

# KP 在目标群内开团
.room start f3a9c1b2

# 正常跑团... 玩家发言，AI KP 自动判断是否接话
# 需要投骰时玩家自行 .ra 或 .r，KP AI 自动接话

# 中途需要暂停（保存所有进度）
.room pause

# 下次继续（AI 生成回顾摘要）
.room resume

# 彻底结束
.room stop
```

### 房间命令

| 命令 | 说明 |
|------|------|
| `.mod list` | 列出可用模组（每页 5 个） |
| `.mod info <ID>` | 查看模组详情 |
| `.room create <名称> [模组ID]` | 创建房间 |
| `.room join <房间ID>` | 加入房间，私发 Web 车卡链接 |
| `.room pc <角色卡名或ID>` | 在目标群里为当前房间绑定自己的 PC |
| Web 房间详情 → 人物关系 | 在房间详情页里多选当前已绑定的 PC 卡，填写中文关系名与备注 |
| `.room start <房间ID>` | 在当前群开始跑团（仅创建者） |
| `.room pause` | 暂停跑团，保存所有对话/线索/场景进度 |
| `.room resume` | 继续最近暂停的跑团，AI 生成回顾摘要 |
| `.room stop` | 彻底结束跑团 |
| `.room list` | 查看我参与的活跃房间 |
| `.room info <房间ID>` | 查看房间成员和状态 |

> 房主可在 Web 房间详情页里直接修改模组。切换后会自动覆盖当前房间的筛卡条件，但不会清除成员、已绑定角色卡或人物关系。

### 场景频道命令

用于手动分线、秘密团或需要显式调度频道的高级场景：

| 命令 | 说明 |
|------|------|
| `.scene list` | 查看当前焦点频道、活跃频道、频道内调查员、待结算检定 |
| `.scene focus <频道名>` | 将处理焦点切到指定频道，并立刻处理该频道积压消息 |
| `.scene join <频道名>` | 把自己切换到指定频道 |
| `.scene move <QQ号> <频道名>` | 将指定玩家移动到某个频道 |
| `.scene merge <来源频道> [目标频道]` | 合并频道，默认并回 `main` |
| `.scene clear [频道名]` | 清除频道的紧急标记 |

> 普通公开团默认统一在群里公开推进，不会自动创建分线频道。只有手动 `.scene` 分线或秘密团时，频道机制才会真正进入主流程。
>
> 当非焦点频道出现战斗、追逐、理智冲击、陷阱等高危情况时，bot 会在群里提示切换 `focus`。

### 开场导演与关系预设

- 房间支持预设**人物关系**，请在房间详情页中选择当前已绑定的 PC 卡后配置；AI KP 开场会优先参考这些信息。
- 开场导演使用**系统内部全局策略**：默认允许分头开场、自动根据职业/背景/人物关系判断同场或分头进场、允许高强度模组内扩写，私密引子维持轻量。
- 没有显式关系时，开场导演会根据职业、人设和模组入口做轻量推断，但不会回写数据库。
- 默认所有团按**公开团**处理：即使某位调查员暂时单独行动，也仍然在群里公开叙事，其他玩家作为桌边旁观者听见 KP 的描述。
- 只有模组规则包明确标记为**秘密团**时，AI 才会启用私聊推进、秘密分线和更严格的个人秘密处理。
- 开场现在允许：
  - 不同调查员在不同地点、不同时间分批入场
  - 适度补充模组内合理的连接场景、路人和个人化引子
  - 最终给出自然汇合目标，而不是强行把所有人瞬间拉到一起
- 导演策略不会作为房间配置暴露给用户；如果后续需要调整，应视为系统级行为策略，而不是某个房间的手动参数。

### AI KP 介入逻辑

| 触发条件 | KP 行为 |
|----------|---------|
| 骰子结果出现 | 立即基于结果叙述后果 |
| `(...)` / `OOC:` 开头 | 跳出叙事直接答疑 |
| `KP,` / `守秘人,` 开头 | 直接回应 |
| 玩家描述行动（「我想/我要/我试...」） | 判断是否需要检定，告知技能名 |
| 玩家对 NPC 说话 | 以 NPC 身份回应 |
| 玩家互 RP 超过 5 条 | 插入一句氛围描写 |
| 纯玩家互 RP | 静默观察 |

---

## 8. 模组管理

通过管理端 Web UI 进行，无需命令行：

1. 管理端登录 → 进入「模组管理」
2. 点「＋ 新建模组」，填写名称/简介/时代/职业限制/主属性总点要求（默认 460，可留空）
3. 展开模组卡片 → 「文档」区上传 PDF/TXT，后台自动建索引
4. 「图片」区上传地图/道具图，或点「🤖 AI 生成图片」输入描述生成
5. 玩家端「可用模组」页即可看到，创建房间时可选择绑定

---

## 9. 数据存储

所有数据存储在 `data/storage/coc-bot.db`（SQLite）：

- `characters` — 角色卡
- `active_cards` — 激活绑定（userId:groupId → characterId）
- `kp_sessions` — 跑团会话（status: running / paused / ended）
- `kp_events` — 跑团事件流（canonical runtime history）
- `kp_scenes` — 当前场景
- `kp_clues` — 线索
- `kp_messages` — 对话历史（含摘要压缩标记）
- `kp_summaries` — 历史摘要
- `kp_pending_rolls` — 等待玩家投骰
- `kp_templates` — 自定义 KP 人格模板（五维参数 + 自定义设定语）
- `scenario_modules` — 模组（名称/简介/时代/职业限制/主属性总点要求）
- `scenario_module_files` — 模组文档和图片（含导入状态）
- `campaign_rooms` — 跑团房间（含 module_id / kp_template_id / kp_custom_prompts）
- `campaign_room_members` — 房间成员与 PC 绑定
- `player_tokens` — 玩家 Web 登录 token
- `user_settings` — 用户设置（默认骰面数/昵称）

知识库存储在 `data/knowledge/`：

```
data/knowledge/
├── manifest.json                      # 文件索引
├── raw/                               # 提取的纯文本
├── chunks/                            # 切片 JSON
├── indexes/                           # 向量索引（.bin）
└── images/modules/{moduleId}/        # 模组图片
```

---

## 10. 常见问题

### Q: AI KP 没有回复？

检查：
1. `DASHSCOPE_API_KEY` 是否已配置
2. 是否已使用 `.room start` 开团
3. 消息是否触发了介入逻辑（见上表）

### Q: AI KP 思考中继续发消息会怎样？

消息会自动排队。KP 回复当前消息后会把排队的消息合并为一条，再进行一次 AI 回复。不会出现多条"正在思考"或回复交叉。

### Q: AI 调用超时或出错？

`DashScopeClient` 有 60 秒超时保护。AI 生成失败后自动重试一次，仍然失败会返回"⚠️ KP 暂时无法回应，请稍后再试"。

### Q: 群里非房间成员说话会触发 KP 吗？

不会。开团后只有房间成员（`campaign_room_members`）的消息和骰子结果会触发 AI KP。无关联房间的独立 session 不限制。

### Q: 如何加载模组？

通过管理端 Web UI 上传：管理端 → 模组管理 → 新建模组 → 上传 PDF/DOCX。上传后自动建索引，玩家端和 `.mod list` 即可看到。

### Q: 多次跑团如何区分？

每次 `.room start` 创建新 session，数据独立。`.room pause` 后 `.room resume` 会自动恢复最近一次暂停的 session。

### Q: 如何添加新命令？

在 `src/commands` 下创建命令处理器，实现 `CommandHandler` 接口，然后在 `src/server/index.ts` 的 `registry.register(...)` 中注册。

---

## 参考文档

- [开发计划（已完成 / 待办）](ROADMAP.md)
- [架构文档](architecture/)
- [NapCat 配置](ops/napcat-setup.md)
