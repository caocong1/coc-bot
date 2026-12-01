# 本地 Agent 沙盒

更新：2026-11-03。使用 WSL2 + Bubblewrap + systemd cgroup + FUSE ext4 硬配额 + 受控出网/凭据转发。无需 E2B 或 Docker daemon。[完整能力与工作流](chat-agent-harness.md)。

2026-11-13：宿主 Broker 的 helper 由 `WorkerProcess.ts`统一管理租期、stdin队列和输出读取器。写入按顺序等待write/flush，最多1024个待写块、112MiB编码后输入；保留单次48MiB ACP输入及16MiB控制结果。一次性helper最多16个，所有helper合计48个，过载明确返回503，不再无限启动WSL。HTTP取消、WebSocket关闭、解析失败、到期和Broker停止均关闭stdin、取消两条输出流并释放读取锁，3秒后终止未退出的helper；长聊天既有两小时租约不变。输出按UTF-8流解码，等待WebSocket drain后继续读取，传输队列32MiB封顶、连续背压30秒明确失败；不会静默截断为成功结果。`/health`仅在原Bearer鉴权后提供进程/请求计数及内存数字，诊断中不含聊天正文或凭据。无需修改bot配置，重启用户Broker加载；长文本/图片原有预算和人格、记忆、外发规则不变。专项入口：`bun test ./scripts/chat/worker-lifecycle.test.ts`，也已纳入`chat:test`。

2026-10-27补充：独立聊天复核的进程退出与工作区解锁不是同时发生。回收遇`WORKSPACE_BUSY`时作有限短重试，其他错误保留诊断；purge不再通过`paths()`创建/挂载待删目录，防止启动失败时反而尝试新建FUSE进程。原有路径、符号链接与活跃runner锁检查保持。曾发现空闲挂载积累使`coc-storage.slice`达到1003/1024 tasks；维护仅正常卸载确认无活跃锁的172个挂载，保留文件和两个活跃挂载，降到21 tasks，未提高资源限制。测量和最终复测见[测试日志](../TEST_LOG.md)。

独立完成验证使用权限更小的completion-v1 profile：单次GPT请求、空tools，外层网关限制唯一responses调用。Python probe实际报告支持情况；wire-v2通过既有review类型接入，可更新控制面而保留Broker持有的公网分享。原话日志、跨轮证据、预算、外部MCP回执及实际验收见[Skill Lab迭代](chat-harness-skill-lab-2026-10.md)。

ACP stdin为字节流：客户端按64Ki字符拆帧、保护Unicode代理对，单次请求先校验48MiB上限，模型网关的压缩/解压输入也限48MiB；写入被拒立即结束该请求，不空等整轮超时。图片工具控制结果经WebSocket、Python控制帧及Unix HTTP统一有界至16MiB。识图原文件最多30MiB/6000万像素，宿主`ChatImage`经Sharp生成压缩预览、重叠分块或局部裁切；单视图默认768KiB，每次最多预览与4块，多图自动附图共享16MiB视图预算，原文件不覆盖。模型按画面和问题决定进一步读哪里，实际视图和坐标交给独立复核，详见[聊天图片](chat-images.md)。累计模型输入边界与原有无副作用的一次文字接续保留。持久主聊天累计输出上限64MiB，任务仍使用原配额，`WorkerLimits.ts`维护客户端/Broker限制。更新先`bun install`再重启bot，Broker的16/48/64MiB边界未变，无需重启Broker。原始大帧验收仍可用`bun run scripts/chat/smoke-transport.ts --live --image-mib=10`及`--codex`，自适应/自主裁切用聊天图片文档中的隔离验收，无QQ外发。

Codex app-server的`imageGeneration`完成事件包含base64图片；隔离适配器按单条JSONL有界读取至32Mi字符，输入限48Mi字符，与外层48MiB字节预算配合，避免10MiB图片被旧8Mi字符限制截断。`userMessage`是用户输入，不作为工具进度重复回传图片。生图的ACP工具进度只传状态、修订提示词、保存路径、失败资料及结果长度，不转发base64，避免触发Broker帧/总输出限额。实际PNG由Codex保存、专家复制到`output/generated.png`，再经既有20MiB文件通道校验交付。相关适配器及协议模块在每个新Codex进程启动时只读挂载，输入修复对新启动的Codex进程生效，无需重启Broker。

## 本机方案

当前 Windows bot/NapCat 服务仍由 LocalSystem 运行，用户 WSL 由当前 Windows 用户拥有。本机 Broker 以普通用户启动，仅监听127.0.0.1，Bearer token/ACL 鉴权，拒绝浏览器 Origin，无任意宿主 shell 接口。它接受结构化群/UUID/期限/规则/固定入口请求。

整个主聊天 ACP、SWE/Codex 任务、子任务、浏览器、专家咨询和图片生成都进入独立 namespace。主聊天每群持久工作区；任务按群/任务UUID隔离。只读系统和规则、独立 HOME/workspace、临时 tmpfs、清空 capabilities，没有 Windows挂载、个人 HOME、Docker socket、NapCat、数据库或 bot 密钥。

普通 WSL目录、venv 或仅启用 Devin exec sandbox 都不能隔离整个 Agent；本机 Docker daemon 未运行，选用已具备的 WSL2/bwrap。独立 Hyper-V VM 可提供更独立的内核，当前 Provider 接口可替换环境。[WSL 配置](https://learn.microsoft.com/en-us/windows/wsl/wsl-config)、[Bubblewrap](https://github.com/containers/bubblewrap)。

## 认证和网络

真实模型凭据在沙盒外。SWE 的 WINDSURF_API_KEY 在沙盒内是随机等长占位符；外层固定 RPC 网关注入真实 key，仅允许模型/必要状态接口，屏蔽账户插件自动加载及遥测上传。Codex 的 auth.json 是仅本次运行有效的虚拟元数据，不是个人登录副本；真正认证从外层独立通道读取，必要时调用官方认证流程刷新。认证帧和工具控制帧不能互换，响应会移除真实 token。

QQ工具经本次进程绑定的 Unix MCP 通道转发，仍经过群、活动轮次、来源、外发快照和传输校验；关闭/重置回收旧进程。没有放开沙盒内网。公开出网仅80/443。默认对所有DNS结果拒绝私网/回环/保留/多播/mapped IPv6并固定解析地址连接；配置 `CHAT_WORKER_EGRESS_PROXY` 后，先通过 DNSPod DoH 校验所有 A/AAAA 结果，再把原始域名交给无凭据的本机 SOCKS5 上行，保留代理的域名路由，不借上行放开私网。模型 API 仍走独立网关，`CHAT_AGENT_PROXY` 的模型线路配置不因此改变。任务内 localhost 仅用于开发服务。

主聊天另有 `web_fetch`：原生 webfetch/搜索失败时，使用空白隔离 Chrome 读取公开网页，返回实际状态、标题、正文/可访问性树及最多12个DOM图片候选（地址、标签、来源页、原图/页面图/预览类型），不携带登录状态。候选标签不证明画面已核实，搜索页占位图也不当作目标。`scripts/chat/sandbox/browser-fetch.ts`是固定入口；超时后的错误页或部分DOM会明确标注，不能冒充完整核实。模型网关仅补齐原生搜索所需的`GetWebSearchResults`，不开放其他账户接口。

Windows 的固定系统 curl 只用于可信网络转发/公开入口验收，不接受任意命令；模型不能执行宿主命令。控制面本身需要读数据库、取认证、管理虚拟环境，这与给模型宿主 shell 权限不同。

Windows 上 SWE/Windsurf 的可信模型转发同样使用原生 HTTPS 适配器，并与聊天客户端共用 `CHAT_AGENT_PROXY` 配置；`off` 显式直连，不继承 `CHAT_WORKER_EGRESS_PROXY` 的网页 SOCKS5。模型流的总时限来自本次 Worker 剩余租期，连接限15秒、连续无有效传输限90秒；非 Windows 连接也显式更新实际 socket 的读取期限。curl 非零退出不能当作正常 EOF，已经开始的 HTTP 响应中不追加第二个502响应。故障审计仅记录固定路径、状态、耗时、是否已开始响应及错误类型/退出码，不记录请求正文、凭据或原始异常文本。更新路由需要重启用户身份 Broker；HTTP健康检查不能代替真实模型请求验收。

## 配额和持久化

| 范围 | 限制 |
|---|---|
| 全体 Agent | coc-agent.slice：8GiB、swap0、4CPU、4096 tasks；不影响其他用户服务 |
| 任务/子任务 | 每进程树4GiB、2CPU、512 tasks；每群1个主任务，全局主任务默认2个，另保留2个子任务槽；每主任务最多4个子任务、深度1 |
| 主聊天/专家复核 | 每群/每次独立进程树1GiB，2CPU、512 tasks；最长2小时进程租约，在聊天轮次边界续租并恢复原会话 |
| 公开后端 | 独立进程树512MiB，无模型/QQ控制通道；只读代码，APP_DATA_DIR 可写，最长24小时 |
| 持久磁盘 | 每工作区10GiB稀疏ext4镜像，FUSE用户态挂载，实际ENOSPC硬限制；内部运行文件RLIMIT_FSIZE=8GiB，交付文件仍限20MiB；临时/tmp计入内存 |
| 磁盘服务 | coc-storage.slice 总1GiB/1CPU/1024 tasks；每挂载128MiB/半CPU/32 tasks；未挂载镜像先e2fsck，不丢弃检查点重建 |
| 总任务预算 | 默认30分钟，最多2小时；父子时间合计，waiting_input停止消耗；默认100万供应商token，响应报告后停止后续工作；缓存token包含在统计中，货币成本不猜测 |
| 留存/产物 | 默认24小时、最多7天；64文件、单文件20MiB；到期回收工作区/挂载/宿主产物，保留审计记录 |

文件系统和 cgroup 的实际限制在启动时核对，失败不退化到宿主执行。重启遗留运行记中断，原会话/目录保留，用户显式继续；运行中补充先回收旧进程再恢复。等待子任务与输入副本也保留。[systemd 资源控制](https://www.freedesktop.org/software/systemd/man/latest/systemd.resource-control.html)。

### 长期记忆与运行盘留存

`data/storage/coc-bot.db`中的QQ历史、长期记忆、成员档案、人设版本、便笺及其索引不属于沙盒运行盘，不参与滚动清理。`workspace/notes`、输入、输出和应用数据同样不在清理范围。引擎的`home/.local/share/devin/cli/sessions.db`只是原生CLI会话状态，不能当作长期记忆库。

`storage.py`在持有runner及storage两把锁、确认工作区空闲后正常卸载旧FUSE挂载，强制`e2fsck -p -f`检查，先增长稀疏镜像再运行`resize2fs`并复查。不会缩小、格式化或丢弃旧检查点；镜像已长大但文件系统尚未扩容时可重试。活动旧挂载允许继续读取，下一次空闲启动才扩容，不强制中断。[resize2fs上游手册](https://www.man7.org/linux/man-pages/man8/resize2fs.8.html)。

`maintenance.py`只在启动/退出边界、持有runner排他锁且整个进程树已停止时处理固定HOME子目录，常规间隔6小时，剩余空间低于30%或WAL超过64MiB时提前检查：

| 数据 | 滚动规则 |
|---|---|
| `.cache/devin/cli` | 14天、512MiB；先删最旧的可再生成缓存 |
| `.local/share/devin/cli/logs` | 7天、128MiB；先删最旧日志 |
| 原生CLI会话 | 至少保留最近活跃的4个；其余超过7天或总数32个时删除；引擎库达到2GiB软预算时收紧至最近4个，保留完整会话及关联行 |

数据库先只读完整性检查，仅识别的原生表结构才允许事务删除旧会话；有新增表/触发器时跳过删除，有外键问题则回滚。WAL用SQLite的`wal_checkpoint(TRUNCATE)`正常合并，绝不直接删除活跃WAL。仅当空闲页足够且剩余空间大于原库两倍加64MiB时才`VACUUM`，数据库操作有15秒预算；遇忙/损坏/超时只记录类型，原库保留。最近4个会话仍超过软预算时记录压力，不为达标删除它们。符号链接、硬链接和目录逃逸均不清理。[SQLite checkpoint](https://sqlite.org/pragma.html#pragma_wal_checkpoint)、[VACUUM空间要求](https://sqlite.org/lang_vacuum.html)。

旧512MiB单文件上限叠加满盘可能使引擎库损坏。运营恢复必须先确认runner空闲；健康库可生成包含WAL的一致性备份并检查，损坏库则完整保存原始db/wal/shm及逐文件SHA256，不能宣称其一致性检查通过。归档放在模型不可见的`~/.local/share/coc-bot-sandbox/archives/`，核对后才重建损坏的引擎状态；长期记忆库和工作区笔记保留。本次故障归档不参与自动清理。实测见[测试日志](../TEST_LOG.md)。

## 输入、扩展和交付

group_upload 仅登记元数据；list_task_inputs 按群查询，input_ids 选择后才通过 NapCat 固定 get_group_file_url 下载。逐跳校验公开地址、限制大小、记录哈希并只读挂载。已经导入的文件在恢复时不重新下载，新反馈可补新ID。

task-skills/catalog.json 维护版本和LF规范化内容哈希，只读挂载；task-tools/catalog.json 维护外部 MCP HTTPS端点、显式群授权和工具清单SHA256，凭据只允许 CHAT_MCP_* 专用环境变量。远端工具发现不扩大名单，未配置目录不提供个人账户权限。

产物经过真实字节/路径/普通文件/硬链接/大小/哈希检查，支持文本预览、QQ群文件和临时公开单文件下载。公开发布需原话授权；单文件不分享旁边文件。

## 公网服务

使用固定校验版本 cloudflared 的 Cloudflare Quick Tunnel，每次独立域名/本地TLS证书。支持静态不可变目录、单文件下载，以及隔离 Bun/Python 后端（HTTP API/WebSocket）。应用需要已打包依赖，监听 PORT/127.0.0.1，并提供健康路径。网关无控制/任意代理路由；拒绝跨Origin请求，限制消息/连接/请求体，代码不含模型认证，数据写 APP_DATA_DIR。

实际公网哈希或后端健康检查及唯一网关检查通过后才返回 URL；默认60分钟、最多24小时/4个同时活动。撤销、群关闭、期限和父进程EOF会关闭网关、隧道和应用。Broker 重启后关闭旧发布，不自动重新公开。知道链接的人可以访问；无法擦除访问者保存的副本。

Quick Tunnel 无账户、无固定域名/SLA，不提供SSE；主机与Broker需保持在线，适合临时分享。[Cloudflare 官方说明](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/)。

## 安装和运行

Windows 侧保持 Bun 项目运行。WSL Ubuntu 需要 Python3、bubblewrap、systemd用户管理器、fuse2fs、fusermount3、e2fsprogs/OpenSSL；Devin 位于用户 ~/.local/bin/devin。浏览器需要系统 Google Chrome。示例：

~~~powershell
wsl -d Ubuntu-26.04 -- sudo apt-get install -y bubblewrap fuse2fs fuse3 e2fsprogs openssl
wsl -d Ubuntu-26.04 -- python3 /mnt/c/Users/sorawatcher/workspace/coc-bot/scripts/chat/sandbox/prepare.py
wsl -d Ubuntu-26.04 -- python3 /mnt/c/Users/sorawatcher/workspace/coc-bot/scripts/chat/sandbox/prepare-browser.py --version 1.64.1
wsl -d Ubuntu-26.04 -- python3 /mnt/c/Users/sorawatcher/workspace/coc-bot/scripts/chat/sandbox/prepare-codex.py --version 0.172.0
bun run chat:preview:install
powershell -NoProfile -File scripts/chat/start-worker.ps1 -InstallStartup
bun run chat:worker:probe
~~~

Codex 安装在独立版本目录，校验可执行文件后原子更新运行清单。新 Worker 读取更新后的清单，现有进程继续使用已挂载的版本。Devin 3000.14 的推理请求使用 gzip Connect 帧，转发器在原有请求体限额内解压、替换运行凭据并重写帧长度。

prepare.py 安装bot专用Bun1.3.10和资源slice；Codex使用精确官方包/锁文件/二进制哈希，实际版本进入运行记录；不复制个人profile。cloudflared固定官方2026.10.3及发布SHA256。凭据仅放未提交.env，不发群聊：

~~~dotenv
CHAT_TASKS_ENABLED=true
CHAT_AGENT_EXEC=deny
CHAT_TASK_MODEL=swe-2
CHAT_TASK_CONCURRENCY=2
CHAT_TASK_BUDGET_MS=1800000
CHAT_TASK_TOKEN_BUDGET=1000000
CHAT_TASK_RETENTION_MS=86400000
CHAT_WORKER_URL=http://127.0.0.1:18276
CHAT_WORKER_DISTRO=Ubuntu-26.04
# 可选：公开网页的独立上行，不改变模型 API 代理
CHAT_WORKER_EGRESS_PROXY=socks5://127.0.0.1:7897
~~~

Broker使用 CHAT_WORKER_API_KEY，省略取 WINDSURF_API_KEY。Codex个人认证只由当前Windows用户的可信控制面使用；不复制给LocalSystem或沙盒。更新代码后重启Broker和bot；主聊天自动走隔离池，旧宿主会话首次迁移会重建关联，聊天/记忆/人格不删除。

## 验证入口

~~~powershell
bun tsc --noEmit
$env:COC_LOCAL_SANDBOX_TESTS='1'; bun run chat:test
wsl -d Ubuntu-26.04 -- python3 /mnt/c/Users/sorawatcher/workspace/coc-bot/scripts/chat/sandbox/worker_test.py
wsl -d Ubuntu-26.04 -- python3 /mnt/c/Users/sorawatcher/workspace/coc-bot/scripts/chat/sandbox/quota_probe.py
bun run scripts/chat/smoke-task.ts --live --codex --resume
bun run scripts/chat/smoke-task.ts --live --subtask
bun run scripts/chat/smoke-input.ts --live
bun run scripts/chat/smoke-chat-sandbox.ts --live
bun run scripts/chat/smoke-expert.ts --live --image
bun run scripts/chat/smoke-codex-broker.ts --live --image
bun run scripts/chat/smoke-task.ts --live --service --publish
~~~

模型smoke使用真实额度，合成群/内存库/录制传输，无真实QQ测试外发；公开测试结束即撤销。日志、报告、图片和凭据均留在被忽略的tmp/data中，不提交。详细证据见TEST_LOG。
