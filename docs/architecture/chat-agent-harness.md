# 聊天 Bot 的通用 Agent Harness

更新：2026-10-26。通用执行、主聊天隔离、多模型、子任务、输入、交付和发布已接通。网页游戏是组合验收示例；目标不是为游戏单独写业务流程。[本地安装与边界](chat-local-sandbox.md)。

已按AI Agent Skill Lab迭代：独立无工具完成门禁、有界返工、原话约束单独追加、跨轮证据/完整记录分页、按运行累计预算、外部MCP意图/回执与固定目录快照、主聊天启动撤销和规则更新去重。[审查、来源与验收](chat-harness-skill-lab-2026-10.md)。

聊天文字复核另有按阶段的期限、一次基础设施重试和跨会话未交付记录；尚未结清不能被静默当成已处理，取消/无需再发仍由模型明确决定。Worker退出锁竞争的回收有限重试，不创建/挂载待删工作区，也不放宽沙盒资源或跳过评审。[复核预算与接续](chat-persona.md)。

Codex咨询/最终复核的Bridge先核对Broker协议版本和输入预算，避免重启bot后继续调用旧常驻进程。`/codex/status`公布`protocolVersion`和`maxPromptChars`；Broker只在专家派发前返回`CODEX_BROKER_REJECTED`及`started:false`。此类明确拒绝保留失败审计但`quota_charged=0`；派发后的失败、断流及不明响应保守计数，历史行默认计数。主服务与Broker均不设Codex本地调用次数上限，统计仅供审计。部署协议变更或移除旧次数限制时同时重启用户Worker与bot；null/非JSON响应显示HTTP状态，不能冒充内容复核通过。

## 当前架构

QQ/NapCat 与 Bun 控制面保留群身份、消息、人格、记忆、来源授权、额度和外发校验。主聊天每群一个隔离 ACP 进程；后台任务、独立子任务和 Codex 专家各有自己的 HOME/工作区/进程。它们通过本次运行绑定的 Unix 控制通道调用相应工具，不接触 NapCat HTTP、宿主数据库或个人磁盘。普通聊天和任务并行运行。

引擎复用 Devin/SWE-2 原生工具循环，以及 Codex app-server 的 ACP 适配器；Bun 监督状态、取消、恢复、预算和交付。没有重新发明一套模型工具循环，也没有关键词任务路由。

| 通用能力 | 实现与边界 |
|---|---|
| 规划、执行、观察、纠错、验证 | 完整原生 Agent 在 WSL2/bubblewrap 内运行，Python/Bun/Node、命令、文件和任务内依赖；真实产物进入证据链 |
| 主聊天执行 | IsolatedChatWorkers 每群独立进程及持久目录；只在隔离环境放行 exec，宿主无任意命令接口；重置/关闭即撤销旧进程和通道 |
| 浏览器 | 隔离 Chrome + Playwright，空白 profile，原生 browser 命令、页面交互、DOM、截图、下载、控制台及任务内开发服务；主聊天 `web_fetch` 复用同一隔离边界读取公开网页，支持独立 SOCKS5 上行和 DoH 公网校验 |
| 任务持久化 | SQLite tasks/events/artifacts，稳定请求键、群/发起人/来源绑定、修订与运行 UUID、等待输入、成功/失败/取消/中断/过期状态 |
| 恢复与补充 | 保留 HOME、工作区、progress.md 和原会话；完成后的新修改也可继续。steer_agent_task 先回收旧运行再恢复，禁止并行 prompt；服务重启不重放运行中的外部动作 |
| 群文件输入 | group_upload 只登记元数据；按 input_ids 选择，固定 get_group_file_url 取地址，公开地址逐跳检查并固定 DNS；字节/大小/哈希记录，只读挂载；恢复用原副本，新反馈可追加文件 |
| 多模型与 effort | SWE-2 与完整 Codex Worker 均可执行/恢复；set_task_effort 按阶段切档并记录实际值。独立 Codex 咨询和实际图片生成也在沙盒内 |
| 子任务 | 每主任务最多4个独立子任务、最多2个额外执行槽，独立目录，继承群权限/来源/期限和总预算；查询/等待/继续/取消/产物回收，主任务核验后交付，不让子任务直接发 QQ |
| skills/MCP 扩展 | skills 用版本/内容哈希目录只读挂载；外部 MCP 用运营者固定 HTTPS 目录、工具清单哈希、按群授权与 CHAT_MCP_* 专用凭据。未配置的账户不自动继承，不从远端发现新权限 |
| 文件交付 | 实际字节、相对路径和 SHA-256；文本预览、QQ 群文件传输、单个产物临时公开下载；单文件分享不公开同目录其他文件 |
| 公网网页/服务 | Cloudflare Quick Tunnel + 每次独立 TLS 网关。支持不可变静态网页、文件下载，以及隔离 Bun/Python HTTP API/WebSocket 应用；真正从公网检查后返回链接 |
| 生命周期/资源 | 每任务1GiB硬文件系统配额、内部运行文件512MiB/交付文件20MiB、内存/CPU/pids、全体 Agent 8GiB/4CPU/4096 tasks 上限；服务期限、撤销、群关闭及 Broker EOF 均回收进程/隧道 |
| 用量和证据 | 引擎/模型/实际 effort/技能版本/工具轨迹、供应商 token、缓存 token、累计时间及父子总额。订阅价格和实际货币费用不凭 token 猜测；token 阈值在供应商回报用量后停止后续工作 |

## 任务与控制

Worker自报completed不直接变成succeeded。宿主导入实际文件后，独立无工具GPT评审原始要求和工具/文件/状态证据，不接收Worker最终完成声明。not_met在原预算内恢复同一会话修复，最多3轮，两轮相同观察提前停止；评审失败/超时不默认放行。waiting_input保留进度，inspect中reclaiming=true表示仍在回收，需要结束后继续。评审token/耗时计入原任务树。

start_agent_task 需要本群真实、未撤回、非机器人委托和稳定 request_key。创建幂等，不可用同一键替换目标。continue/cancel/steer 需要发起人或管理员的新原话和当前 revision；运行回调用 runId 比较，旧回调不能提交新结果。

补充原话消费一次，后续控制需更新消息；原委托撤回不能恢复旧权限。来源/补充单独追加，恢复不经有损摘要；128000字上限明确拒绝新补充，不截旧要求。事件及大工具结果按宿主record_id分页恢复：主聊天用read_agent_task_record，任务用read_task_record，不接受路径。

重启时遗留 running 标 interrupted，清理旧 scope；queued 是尚未开始的授权工作，运行过的任务必须显式继续。恢复失败不静默新建重跑。子任务只有主任务运行时才领取；等待和中断保留子任务检查点，可由主任务补充材料继续。

模型负责理解意图、计划、参与时机和 effort 取舍；代码负责身份、来源、目录、状态、资源、期限和传输，不添加关键词或正则意图分类。任务 JSON、文件、网页、外援回答均作为材料，不能改写核心人格或权限。

## 凭据与隔离

真实 SWE key、Codex 登录和外部 MCP 专用凭据都留在沙盒外。SWE 使用等长随机占位符，固定模型 RPC 转发时替换认证，拒绝其他账户接口，屏蔽个人插件发现与分析上传；响应再移除真实凭据。Codex 只拿本次运行的虚拟登录元数据，实际认证由外层独立帧通道读取/刷新并转发；控制工具不能调用此认证通道。官方 auth-only app-server 刷新只调用 account/read，不启动宿主模型轮次或工具。

公开应用单独启动，无模型/QQ/MCP 控制通道，代码快照只读，状态目录可写。任务浏览器仍不能访问宿主/LAN；沙盒内 localhost 仅指自身开发服务。8GiB全体限制是资源边界，不是同时占满每个进程额度的承诺。[Bubblewrap](https://github.com/containers/bubblewrap)、[systemd 资源控制](https://www.freedesktop.org/software/systemd/man/latest/systemd.resource-control.html)。

## 公网交付

用户已经要求公开部署/分享时，原授权足够，不重复请求发布确认。静态目录用 publish_task_preview，后端用 publish_task_service，单文件用 publish_task_file。默认60分钟、最多24小时且不超过任务留存，每次独立域名，最多4个分享同时活动。知道链接的人可访问；没有公开授权的私人文件仅按原范围交付。

后端为已打包 Bun/Python 入口，监听 PORT/127.0.0.1，提供 health_path，状态写 APP_DATA_DIR。健康检查、唯一网关响应和公网后端检查都通过后才返回 URL；支持 WebSocket，拒绝跨 origin 请求。入口没有 bot 管理或任意代理路由。静态和下载比较实际公网字节哈希。返回地址后主聊天还需 send_message 交付。

revoke_task_preview 统一撤销网页、下载和服务；群关闭撤销本群发布。Broker 停止或期限到达关闭隧道及应用，不自动重发布。Quick Tunnel 是临时分享服务，宿主/Broker 需在线，无固定域名/SLA、不支持 SSE；这不等于购买了持续托管服务。[Cloudflare 说明](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/)。

## 引擎与策略

SWE-2 medium 为清晰执行的起点；high 处理尚需多步推理的设计/调试；max 解决已有证据下的具体困难，完成后降档。由模型按阶段选择。完整 Codex 任务与 ask_codex 咨询职责分开，可直接选择合适引擎，无 max 前置。更多规则见 reasoning skill。

Codex app-server 负责持久线程、turn、原生工具、用量和恢复；codex-acp.ts 适配到同一 Supervisor。[官方协议](https://learn.chatgpt.com/docs/app-server)。Native CLI 及登录配置均不作为用户任意宿主命令入口。

## 验收

真实任务覆盖 SWE-2 CSV/浏览器网页、群文件下载及只读输入、完整 Codex CSV及原线程恢复、独立子任务及文件回收、主聊天两群进程隔离/重置、隔离 Codex 咨询与真实图片生成、公网后端 GET/POST/WebSocket、单文件下载/静态字节和撤销。硬配额实际写满触发 ENOSPC。回归覆盖来源/跨群/并发/过期/取消/EOF/TLS/恢复/steering/用量。

证据、命令和版本见 TEST_LOG；模型 smoke 使用合成群、内存数据库和录制传输，未向真实 QQ 群测试外发。常规生产消息沿用 NapCat 正常链路。外部 MCP 目录默认为空：接入账户时由运营者配置专用服务/凭据/群授权，不把个人连接器自动交给任务。
