# 群聊 Agent 的隔离执行与网页交付专项

调研日期：2026-10-25，当前实现状态更新于2026-10-26。**通用 Agent Harness 的目标、选型与落地顺序以 [chat-agent-harness.md](chat-agent-harness.md) 为准**，网页小游戏是其中一个验收例子。本文保留前一轮执行/网页交付的云方案研究，不作为整个 bot 的功能边界。用户随后选择本地后端；现已实现主聊天/完整SWE及Codex任务隔离、群输入、子任务、浏览器、受控扩展、文件分享和静态/动态公网服务，并完成实际验收。当前部署与边界见[本地沙盒](chat-local-sandbox.md)。下文的“本次核对”是前一轮调研时的历史快照。

## 结论与当前事实

“群里提需求 → Agent 编写小游戏 → 实际运行检查 → 发可玩的临时地址”可以作为通用 harness 的组合能力验收。前一轮评估的 **E2B MicroVM 执行 + 受控预览网关** 保留为候选；当前本地实现使用通用任务监督/产物底座和独立静态预览网关。纯前端游戏通过验收后可发布静态产物；多人同步游戏仍需独立运行服务与房间状态，不能把静态预览说成后端已部署。

这是针对本项目接入成本与用途的工程选择，不是服务商性能排名。E2B 提供 MicroVM、TypeScript SDK、进程/文件操作和端口入口；账号配额、账单及 QQ 内置浏览器/移动网络可达性还需实测。[E2B 官方介绍](https://e2b.dev/)、[公网入口文档](https://docs.e2b.dev/network/public-url)。

本次代码/本机核对：

- `ChatManager.ts` 已通过 ACP 管理 Devin/SWE-2 会话；MCP 按群与会话凭据绑定，不必重写 Agent 框架。
- 生效配置是 `swe-2`，普通轮次 `medium`、睡眠整理 `high`，`CHAT_AGENT_EXEC=deny`、文字复核开启；没有读取或打印凭证。
- `ChatTools.ts` 有 Codex 咨询/画图，没有构建、启动网站、发布、任务状态和回收接口。
- ACP 权限回调、`accept-edits`、Devin 配置黑名单与 Codex `read-only` 不能等同操作系统隔离；已有研究记录原生全局 skills 仍可能被发现。
- 本机有 WSL 和 Docker CLI，但只读 `docker info` 探测表明 Docker daemon 当前未运行；没有启动或调整它们。venv 只隔离依赖，普通 WSL/工作目录不能证明宿主文件、网络与凭证已隔离。

**仅增加远程命令工具不代表现有聊天 Agent 整体隔离。** 目前 ACP 进程仍使用本机 Windows 服务身份；最终目标包括将它移到独立受限 Worker VM，并验证其登录、网络和文件边界。

## 方案比较

| 方案 | 能力及适用处 | 本项目取舍 |
|---|---|---|
| E2B MicroVM | Linux VM、文件/命令接口、端口访问、生命周期；适合由现有 Bun 后端接 SDK | 前一轮云端候选；本轮已按用户选择替换为本地 Worker |
| Cloudflare Sandbox / Workers | Linux 容器 MicroVM 与 Worker 入口；另有轻量 Dynamic Workers | 长期整合候选，适合进一步接静态资源与多人房间服务；需新增平台层，不能把 V8 isolate 当通用 Bun/Linux |
| Daytona **VM 类**沙盒 | VM 与容器是不同隔离类别；可到期、可撤销的单端口签名分享 | 若签名预览与持久开发环境优先，值得实测；明确选择隔离类别 |
| 自管独立 Linux VM 与执行隔离 | 地域/网络/预算更可控；镜像、补丁、配额、网关和回收都需维护 | 有独立服务器和运维能力后再评估，不在现有 bot 身份下直接开放 shell |
| 仅启用 Devin `--sandbox` | 仍需核对版本、平台、挂载、网络、身份与 ACP 组合 | 不单独解决公网发布、任务持久化和资源回收；不能只改 `CHAT_AGENT_EXEC=allow` |

依据：[Cloudflare Sandbox 概览](https://developers.cloudflare.com/sandbox/)、[Daytona 隔离类别](https://www.daytona.io/docs/en/isolation/)、[Daytona 预览认证](https://www.daytona.io/docs/en/preview/)、[Devin CLI 命令](https://docs.devin.ai/cli/reference/commands)。没有对未实测方案承诺费用优势、吞吐或国内可达性。

## 隔离与发布边界

```mermaid
flowchart LR
  QQ[QQ 群聊] --> Bot[Bun：群权限、状态、配额]
  Bot <-->|受控 ACP 通道| Agent[受限 Worker VM：Agent]
  Agent -->|本群 MCP 工具| Broker[任务与发布 Broker]
  Broker --> Build[E2B：无业务密钥的构建 VM]
  Build --> Artifact[带版本的代码与产物]
  Artifact --> Preview[独立游戏 VM / 静态托管]
  Browser[群友浏览器] --> Gateway[独立预览域名：限定任务和端口]
  Gateway --> Preview
  Broker -->|实际状态和验收证据| Bot
```

以上为目标结构。首个执行 MVP 可先保持本机聊天 Agent 禁用 exec，把命令交给远程工具；这一阶段只能称“生成代码的执行已隔离”，不能称整条链路已隔离。

宿主控制面持有 QQ/NapCat、数据库与服务商管理凭据。模型不能指定宿主命令、其他群号、任意云资源 ID 或转发目标；群号由 MCP 路由绑定，只接受本群 task_id。

Agent Worker VM 不挂载宿主盘、个人 HOME、数据库或 `.env`，只接任务所需材料与有范围/时效的权限。专用 ACP/MCP 通道不能暴露整个管理后台或 NapCat。多个群共用同一个进程时，工具策略仍不是进程隔离；更强隔离按群分 Worker/身份。

构建 VM 采用预装 Bun 的固定模板，不含业务或模型登录密钥，限制 CPU/内存/磁盘、输出、命令和整体时长。出网默认限制，包安装经允许的注册源/代理；禁止宿主、内网、元数据与控制面访问。域名允许列表仍有共享 CDN 等局限，应实测绕过路径。[E2B 出网控制与局限](https://docs.e2b.dev/network/internet-access)。

公开运行环境不含 Agent 登录、MCP token、云管理 key 和群聊资料。预览与后台使用不同站点来源，不同任务也隔离 Cookie/存储。依赖安装脚本同样是不可信代码，不能在带个人凭据的开发环境执行。

Devin/Codex CLI 远程登录、账号允许的用法及凭据代理兼容性要实际验证，不能假定个人登录可直接复制。优先短期受限凭据或服务支持的出站注入；若 CLI 做不到，受信任 Agent VM 与不可信构建/预览 VM 必须分开。这个依赖未验证前不声称整体迁移可直接上线。

### 不能直接分享开发沙盒地址

E2B 官方明确提示：默认公网入口能访问知道 URL 的沙盒服务，其中 Code Interpreter 的 `49999` 端口可以执行代码。发游戏端口 URL 不代表其他端口已受保护。开发沙盒应设置 `allowPublicTraffic=false`，流量 token 留在 Broker，不放进页面、链接或群消息。[E2B 公网默认行为](https://docs.e2b.dev/network/public-url)、[限制公网访问](https://docs.e2b.dev/network/restrict-public-access)。

网关从服务端记录查固定运行环境和应用端口，拒绝客户端覆盖 Host、上游、端口及认证头；只转发游戏所需 HTTP/WebSocket，不能成为开放代理。过期/撤销后拒绝访问并关闭已有长连接。分享链接包含独立随机凭证，拿到链接的人均能访问，不能说成只有本群成员可用。

Daytona 普通 preview token 也不是单端口观看权限，官方说明其可以访问整个沙盒及控制端口；分享应使用到期、可撤销的 signed preview URL。[Daytona 预览认证](https://www.daytona.io/docs/en/preview/)。静态产物独立发布更适合单页游戏，可及时销毁构建环境。

## 待实现的交付链路

以下是工具提案，**尚未加入当前工具列表**：

| 工具 | 模型判断 | 程序强制 |
|---|---|---|
| `create_workspace` | 需求、实现方式、是否需要执行 | 任务归属、模板、并发/预算、期限，返回随机 task_id |
| `write_workspace_files` / `read_workspace_files` | 编写与检查代码 | 数量/体积、规范路径、拒绝越界和危险链接、修订号 |
| `run_workspace_command` | 构建/测试步骤、根据报错修正 | 仅远程 VM、超时、取消、输出限额；不回退宿主执行 |
| `inspect_preview` | 玩法是否符合需求 | 受控浏览器实际加载/操作、控制台及截图证据 |
| `publish_preview` | 按已授权临时公开要求交付 | 产物版本、应用端口、秘密检查、公开范围、TTL/费用上限 |
| `get_task` / `cancel_task` | 理解补充、取消与跨轮接续 | 本群所有权、状态/版本、进程和已发布链接回收 |

不为“小游戏”“部署”等词写固定意图分类器。用户已要求临时公开时，在管理员配置的范围/预算内完成，不逐步重复问许可；付费长驻、私密资料或更大权限属于范围变化。

第一版先做单页 HTML/Canvas 或 Bun 构建的静态站点。验收实际点击、开始/重置和手机尺寸，HTTP 200 不证明可玩。多人游戏使用独立权威服务与房间状态，两个客户端验证同步/冲突；各自的 `localStorage` 不能作为共享房间。构建、浏览器验收和发布分别保存真实结果，群链接只能来自发布工具。

### 长任务、取消与到期

现有普通轮次超时为 480 秒。执行任务需独立持久化 task_id、group_id、原消息、源码修订、远程环境 ID、阶段、预算截止、链接期限和验收证据。`work_note` 只是模型接续索引，不能替代任务表或完成证据。

基础设施使用排队/运行/检查/发布/完成/失败/取消/到期等状态，它们不是聊天意图分类。群聊轮次结束不丢任务；完成后内部唤醒一次，正常模型与发送工具决定如何交付。后来的普通闲聊不取消先前委托。模型理解取消对象，程序核对任务归属、修订及活动状态。

副作用前后检查取消/修订；迟到结果不能发布已取消任务，发布幂等键绑定任务和产物版本。重启按本地任务和远程环境对账，不能根据进度文字认定成功。

E2B 当前连续运行上限为 Hobby 1 小时、Pro 24 小时，暂停/恢复不等于免费长驻公共服务。[E2B 生命周期](https://docs.e2b.dev/sandbox)。MVP 可先设全局 2 个运行任务、每群 1 个、构建最多 15 分钟、动态分享 30 分钟；分享期限取策略与远程**剩余运行窗口**较小值。这是待验证起始配置，不是服务商保证。

静态产物可设更长分享期限，按请求检查到期并回收。动态游戏撤销网关、关闭长连接并销毁环境，显式使用销毁策略，避免默认暂停/auto-resume 留下可恢复入口。远程硬期限负责服务崩溃兜底，扫表只作补偿。

成本按“模型调用 + 构建/运行秒数 + 存储/流量/网关”核算。空闲游戏不持续占用高 effort Agent。本轮没有云端账单样本，不承诺每个游戏几分钱；本账号的 SWE-2 优惠也不是公开 API 定价。

## SWE-2 与 Codex 的投入策略

Cognition 官方区分 medium 更快执行与 high/max 对复杂任务投入更多规划、探索和验证；编码评测不能直接证明 QQ 场景最优档位。[SWE-2 官方发布说明](https://cognition.com/blog/swe-2)。OpenAI 也建议按任务和验证收益调整 effort，medium 是交互编码的平衡起点，不同模型支持值不完全相同。[Codex 官方指南](https://developers.openai.com/cookbook/examples/gpt-5/codex_prompting_guide)、[OpenAI 部署指引](https://developers.openai.com/api/docs/guides/deployment-checklist)。

以下是本项目策略，由 `src/chat/prompts/skills/reasoning/SKILL.md` 指导 LLM 判断：

| 选择 | 合适的任务阶段 |
|---|---|
| SWE-2 medium | 日常交流、清楚的局部代码/计算、资料定位、执行已确定步骤 |
| SWE-2 high | 多约束规划、多人状态、跨文件实现、真实错误定位、异步与权限推理 |
| SWE-2 max | 材料足够但仍难解决的关键并发、算法或约束冲突，解决后降档 |
| Codex / GPT medium | 有价值、范围清楚的独立检查或不同解法；无须先用 SWE-2 max |
| Codex / GPT high | 外援要完成复杂设计、根因诊断或多步推导 |
| Codex / GPT xhigh | 极难、材料充分、有明确验收目标且值得等待的部分 |

缺资料就补证据，缺工具/凭证就处理阻塞，不靠 effort 补出事实或权限。按阶段调整，不为每条消息先让另一个模型打难度分，不新增关键词、正则或 max 重试计数器。

GPT 仍走现有 `CHAT_CODEX_MODEL`，本机默认 `gpt-6.2-sol`；没有新增未经验证的模型自动切换列表。Codex CLI 是接入方式，不是模型名称。本轮落地：

- reasoning skill 统一研究与工具说明，明确 now/next_turn 及回到默认的边界。
- `ask_codex` 默认由 high 改为 medium；显式 low/medium/high/xhigh 保留，非法值拒绝，不悄悄变成 high。SWE-2 max 不直接转发给外援。
- 专用咨询提示按问题和证据组织分析，不将问题当访问本机授权；Codex 显式禁用 shell 工具，仍不把这称为 VM 隔离。
- 外援回答标记配置模型、请求 effort 与截断情况，作为模型分析进入发送前复核，不当一手事实或运行证据。
- `chat_codex_calls` 增加可空 model/effort，保留旧记录和最近24小时调用统计；主服务与Broker均不设本地次数上限，旧`CHAT_CODEX_DAILY_LIMIT`不再生效。失败仍计数，未知历史不回填。记录的是配置请求模型，不是服务端实际模型或准确 token 成本；ms 为子进程耗时，不含排队和启动前探测。
- 真实模型样例发现“先承诺再发现不能部署”和停在“要贴源码吗”，已补执行委托的能力检查与直接交付规则。

后续固定样例比较成功率、首个有效结果/完整交付延迟、外援次数及实际用量。现有轮次表只记录最终档位，切档过程看 ACP 工具轨迹；先比较 medium/high，再为真正困难部分评估 max/GPT。一次 PASS、单次成功或厂商分数不是生产收益证明。结果与限制见 [TEST_LOG](../TEST_LOG.md)。

## 落地顺序与未完成项

整体顺序采用 [通用 harness 方案](chat-agent-harness.md#按通用能力落地)：先验证隔离 Worker 的完整上游引擎，再补持久任务、通用执行/浏览器、受控扩展/协作和产物交付。现有限制在验收前保留。

本专项随后复用这些底座接入预览网关，以浏览器、URL、到期/取消及多人同步检查验证服务交付。E2B 是环境后端候选，临时网页是产物类型；它们不替代通用 harness 的其他验收。

上线需实际证明：跨群任务不可互访；生成代码拿不到宿主/Agent 凭据；换 Host/端口碰不到控制口；取消后的迟到结果不能发布；过期链接与长连接失效；bot 重启后可查明资源归属并回收；手机与 QQ 浏览器可玩。这些云端验收本轮尚未执行。

按仓库规则尝试 Claude 第二意见：本地 MCP Agent 工具未提供可用代理类型；无工具 CLI 后备请求等待 120 秒后终止，没有取得可采用的复核结论。本文由 Codex 根据上述一手资料与本地代码核对作出，不声称得到 Claude 认可。
