# 本地任务沙盒

更新于 2026-10-26。用户选择本地方案后，首个 Worker 后端采用 **WSL2 + Bubblewrap + systemd cgroup + 受控出网代理**。通用目标和剩余能力见 [Agent harness](chat-agent-harness.md)。不需要 E2B 账号、云沙盒或 Docker daemon。

## 选择依据

| 方案 | 本机情况与取舍 |
|---|---|
| WSL2 + Bubblewrap + cgroup | 当前 Ubuntu-26.04、Devin、Bubblewrap 和 systemd 已可用；能隔离整个 CLI 及其子进程，接现有 ACP，启动成本低，首版采用 |
| Docker Desktop / rootless 容器 | 本机只有 CLI，daemon 未运行。可作为后续模板/镜像后端；Docker socket 和宿主 HOME 不能交给任务。普通容器仍共享 Linux 内核 |
| 独立 Hyper-V Linux VM | 需要更强边界、独立内核或长驻服务时优先评估，需额外镜像、维护和代理接入；保留相同 Provider 契约 |
| venv、普通 WSL 目录、只开 Devin exec sandbox | 不能隔离整个 harness、凭据和网络，不作为执行边界 |

这是结合当前机器的工程选择，不是通用性能排名。Bubblewrap 的安全性取决于实际 namespace、挂载及权限参数，不能由安装了工具就推定隔离。[Bubblewrap 官方说明](https://github.com/containers/bubblewrap)。WSL2 的虚拟化、自动挂载与互通设置需分别理解；任务内部仍须隔离挂载与网络。[WSL 配置](https://learn.microsoft.com/en-us/windows/wsl/wsl-config)。

## 信任边界与当前实现

现有 Windows bot 服务使用 LocalSystem，用户的 WSL 发行版属于当前 Windows 用户。因此增加本机 Broker，由用户身份启动；bot 经仅绑定 `127.0.0.1` 的鉴权 HTTP/WebSocket 连接它。Broker 没有任意宿主 shell 接口，只接受经校验的群号、任务/运行 UUID、期限、规则和限定产物路径。浏览器 Origin 请求被拒绝，token 不进入沙盒。

可信 Python 父进程启动 Unix 出网代理及 cgroup，再将**完整 Devin ACP 进程树**放进 Bubblewrap。新 mount/user/pid/net 等 namespace、只读系统与规则、干净 HOME、独立 `/workspace`、临时 `/tmp`、丢弃 capabilities；没有 `/mnt/c`、个人 HOME、Docker socket、宿主 QQ 或数据库。系统目录 `/usr` 只读，任务依赖装到自身 HOME/工作区；不授予 apt/root 或任意个人插件。

沙盒网络只有 loopback relay，经绑定的 Unix socket 请求外部可信代理。代理仅连接公开地址的 80/443；解析出的每个 IP 均检查，拒绝私网、回环、链路本地、保留、多播和 IPv4-mapped IPv6，拒绝混合公私 DNS，连接固定解析地址，避免重新解析导致的内网访问。它不是域名允许列表，公开互联网仍可访问。

模型凭据只传 `CHAT_WORKER_API_KEY`，省略则用 `WINDSURF_API_KEY`；其他 bot 环境变量不继承。**同一沙盒中的命令仍可能读取这份模型凭据。** 当前没有将模型认证再隔离成代理，也没有硬磁盘配额，不能声称可安全运行任意恶意代码。个人资料或高权限任务需要更强的独立 VM/认证分隔。这里没有自动迁移聊天主进程；主聊天仍使用受限本机 ACP，`CHAT_AGENT_EXEC=deny`。

| 限制 | 实际行为 |
|---|---|
| CPU / 内存 / 进程 | 每个 Worker 200% CPU、4 GiB、swap=0、512 tasks（包括浏览器线程），启动时读取实际 cgroup 值核对，失败拒绝执行 |
| 并发 | 默认全局 2、每群 1；Supervisor 和 Broker 同时检查 |
| 计算期限 | 默认每任务累计 30 分钟，可配，最多 2 小时；包括启动/恢复/执行；超时清理进程树 |
| 留存 | 默认 24 小时，最多 7 天；到期立即拒绝文件访问，周期回收任务工作区和宿主产物；Broker 离线则恢复后重试 |
| 磁盘 | 单文件 20 MiB 的 RLIMIT_FSIZE；工作区和 HOME 总量 1 GiB 的周期监视，**软限制**，存在采样窗口；临时 tmpfs 消耗计入内存 |
| 输出 | 运行 ACP/stderr 合计 4 MiB；单次导入最多 64 个文件，每个最多 20 MiB，保留相对路径；超限明确失败，不能静默截去依赖 |
| 网络 | 公开 HTTP/HTTPS；可访问同一任务内的 loopback 开发服务，无宿主/内网访问；公网静态产物经独立网关分享 |

资源限制的语义见 [systemd resource-control](https://www.freedesktop.org/software/systemd/man/latest/systemd.resource-control.html)。没有把 wall time 当成准确的费用/token 预算；原生 usage 事件有则保存，原生子代理在同一进程/cgroup 下继承限制，尚无独立的子任务成本账本。

## 只读 Codex 外援

开启本地任务后，`ask_codex` / 画图经同一鉴权 Broker 调用用户身份的 Codex CLI，解决 LocalSystem 找不到个人登录的问题；不复制个人认证文件或将其挂到任务沙盒。该咨询子进程不继承 bot 凭据，继续禁用 shell、hooks、个人配置/规则，保持只读；主服务 SQLite 额度与失败记录仍为权威，Broker 另有保守的串行上限。

它仍是受限的本机咨询进程，不能称为完整隔离 GPT 执行 Worker。模型和 effort 由结构化请求传递，模型必须与 Broker 配置相同，不接受可执行命令或任意 flags。验收用 `bun run scripts/chat/smoke-codex-broker.ts --live`，会真实使用账户额度，使用内存库，无 QQ 传输。

## 任务与交付

`TaskStore` 保存任务、run UUID、修订、会话、累计时间、事件和产物。原群/来源消息/发起人绑定，创建幂等，继续/取消需当前修订和发起人或管理员的真实原话。代码管权限和状态；是否创建任务、补充什么、如何规划和验证交由模型。

任务从 queued 到 running，最终 succeeded / failed / waiting_input；取消、到期和服务中断分别记录。服务恢复时只把遗留 running 标为 interrupted 并清理旧 scope，不自动重放未知副作用。显式继续使用原任务 HOME/工作区及 ACP session/load；不支持恢复或加载失败时如实失败，不悄悄从头执行。正在运行的会话不能并发第二个 prompt。

Worker 写 `progress.md` 和 `output/`，返回 completed/waiting_input JSON；ACP 会合并进度与最终消息，因此只解析末尾实际 JSON 对象，不根据普通进度判断完成。Supervisor 在结束 Worker 后读取限定目录，拒绝路径穿越、符号链接、硬链接、特殊文件及超限文件，将真实字节以随机产物 ID 保存并计算 SHA-256。协议成功意味着 Worker 的完成报告与现存文件/运行轨迹已入库，不是对所有业务结果的独立正确性保证。

结果进入本群后续上下文，主聊天可用 `inspect_agent_task`、`read_task_file` 核对，用 `send_task_file` 上传 QQ 群文件。上传前重新检查群/到期/哈希/外发内容及一次性对话快照，OneBot 成功后才保存交付事件。任务成功、结果被主助手观察、文件已交付分别记录；没有严格 exactly-once 的外部上传回执保证。

当前验收包括真实 CSV/等待恢复任务，以及 SWE-2 制作静态网页、真实浏览器点击/读取 DOM/截图并导入产物。尚未实现群附件选择性导入、动态服务、外部 MCP 的细粒度授权、完整 GPT Worker 和独立子任务账本；这些属于同一个通用平台的后续能力，不通过网页游戏专用流程代替。

## 隔离浏览器与受控任务技能

Linux 系统的 Chrome 和独立固定版本 `playwright-core` 只读挂载到任务；不使用个人 profile。`browser` 命令延迟启动控制进程，通过本任务 HOME 中鉴权 Unix socket 操作页面，浏览器自身 sandbox 保持开启，不开放 CDP 网络端口。网络仍由 namespace 和公开出网代理约束，loopback 仅指本任务的开发服务。支持页面/无障碍树、点击/输入/按键/选择、页面求值、页签、真实截图与下载，文件留在 `/workspace`。任务结束会终止整个进程树；恢复时重新启动空白浏览器，不假定登录状态保留。

运营者维护 `src/chat/task-skills/catalog.json` 及 `<id>/<version>/SKILL.md`。加载时检查路径、版本和按 UTF-8/LF 规范化的 SHA-256，未登记或被修改的包不加载；每次 run 记录版本/哈希。Broker 只读挂载这一批已审核包到 `/opt/agent-skills/`，模型按任务读取方法，不导入个人 skills/连接器，也不把工作区草稿自动升级成全局扩展。更新包需维护版本和哈希；恢复 run 使用当时已审核目录，并留下新快照。`list_agent_capabilities` 返回实际探测能力、限制与目录。

```powershell
wsl -d Ubuntu-26.04 --exec python3 /mnt/c/Users/sorawatcher/workspace/coc-bot/scripts/chat/sandbox/prepare-browser.py --version 1.64.1
```

需要 Linux 已安装官方 Google Chrome。安装脚本只管理 bot runtime 中的精确 Playwright 版本与锁文件，不改个人包或 profile。实际 Chrome 版本进入本机 runtime 清单；缺少浏览器时普通任务仍可运行，能力查询如实返回 false。

## 静态临时公网预览

用户已要求公开部署/分享时，主助手对已完成任务调用 `publish_task_preview`，携带本群发起人/管理员的实际来源消息和稳定请求键，选择相对 `output/` 的目录与 HTML 入口。已具备的公开部署委托无需重复确认；私人文件不因做完就自动公开。默认 60 分钟，最多 24 小时且不超过任务留存，最多 4 个同时活动、64 个文件、总计 64 MiB。知道 URL 的人都能访问。

独立 loopback Bun 网关只提供选中清单的不可变字节，无控制路由、目录列表、任意路径或转发目标。每个预览使用独立 Quick Tunnel 域名，避免不同群的网页共用 origin；CSP 限制同源静态资源，禁止外部 API/iframe/Service Worker，设置不缓存、无 referrer、noindex 和设备权限限制。模型/QQ/管理员凭据不进入网页或隧道进程环境。

网关到隧道采用每预览不同的本地 TLS 根证书/名称，保持证书验证；Broker 异常退出后端口被其他服务复用也不能冒充旧入口。专用 Bun 隧道子进程通过 stdin 租约及独立期限监控 cloudflared，父进程 EOF、撤销或超时会终止实际隧道；网关同时按期限拒绝访问。已有预览在 bot 单独重启时由用户 Broker 继续持有，对账只核查现状，不自动重新发布；Broker 停止则链接失效。

发布前重新检查实际文件、哈希和外发内容；仅在从公网读取入口且哈希相符后返回地址。数据库区分 provisioning/active/failed/revoked/expired/closed，失败不返回猜测 URL，任务状态与链接已交付分别记录。`revoke_task_preview` 需要发起人/管理员的新原话；`.chat off` 撤销本群预览。外界已保存的副本不因撤销而消失。

```powershell
bun run chat:preview:install
bun run chat:preview:smoke
bun run chat:preview:test:local
```

Windows installer 固定 Cloudflare 官方 2026.10.3 与发布 SHA-256；TLS 证书由 WSL OpenSSL 在专用 runtime 生成，私钥加载后立即删除。验收网络沿用本机聊天 HTTP 代理，可用 `CHAT_PREVIEW_PROXY` 指定回环代理或 `off`；Windows 使用有界、无 shell、无凭据的系统 curl 读取公开入口，避免本机 Bun 的 HTTPS 代理连接异常。测试仅发布脚本内合成页面，结束立即撤销，不访问 QQ。Quick Tunnel 无账户、无固定域名和可用性保证，不提供 SSE；这是临时开发分享，长期生产部署需另行配置。[Cloudflare 官方说明](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/)。

目前提供静态网页，不启动产物里的服务端代码、不代理开发服务器；后端 API、实时多人状态、数据库和外部账户授权需单独实现。

## 本机安装与运行

在仓库根目录，用拥有该 WSL 的 Windows 用户运行。Linux 侧需要 `python3`、`bubblewrap`、systemd 用户管理器和可用的 Devin CLI；缺失时先安装官方组件，不关闭探测绕过。Devin 位于该 Linux 用户的 `~/.local/bin/devin`，登录密钥不写命令行。Bun 从[官方固定版本发布](https://bun.sh/docs/installation)下载到 bot 自身 runtime，保留版本/来源/哈希，不改个人 profile。

```powershell
wsl -d Ubuntu-26.04 -- python3 /mnt/c/Users/sorawatcher/workspace/coc-bot/scripts/chat/sandbox/prepare.py --bun-version 1.3.10
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/chat/start-worker.ps1 -InstallStartup
bun run chat:worker:probe
```

上面的 WSL 路径按实际仓库修改，发行版通过 `CHAT_WORKER_DISTRO` 配置。启动脚本隐藏运行 Broker，并在当前用户 Startup 目录安装 `coc-bot-local-worker.lnk` 隐藏启动快捷方式，不改变现有 bot/NapCat 服务账户。token Windows ACL 仅授予当前用户读写及 SYSTEM 读取。日志位于 `data/logs/worker-*.log`，PID/token/产物位于忽略的 `data/chat/`；不提交。启动快捷方式需要该用户登录；未登录或 WSL 不可用时普通聊天继续，任务拒绝执行并说明原因。

需要前台排查可直接 `bun run chat:worker`。`CHAT_WORKER_PORT` 和 `CHAT_WORKER_URL` 必须对应，控制端口只在回环监听，不开放防火墙/路由器端口。`.env` 配置：

```dotenv
CHAT_TASKS_ENABLED=true
CHAT_WORKER_DISTRO=Ubuntu-26.04
CHAT_WORKER_URL=http://127.0.0.1:18276
CHAT_TASK_MODEL=swe-2
CHAT_AGENT_EXEC=deny
```

现有 `WINDSURF_API_KEY` 可供 Broker 使用；也可只给 Broker 单独的 `CHAT_WORKER_API_KEY`。不要把密钥发到聊天或提交。启用后重启 bot，既有群会话通过 `.chat reset` 或停服备份后的维护重置加载新工具；这不会删除聊天、记忆和任务数据。`chat:worker:probe` 不调用模型或发送 QQ，失败时不要开放宿主 exec。

停用时将 `CHAT_TASKS_ENABLED=false` 并重启 bot；停用自动启动时删除当前用户 Startup 目录中的 `coc-bot-local-worker.lnk`。停止 Broker 前先取消/停止任务；按 `data/chat/worker-broker.pid` 核对实际进程命令后停止它，不按通用 bun/wsl 进程名批量终止。Worker 断连/超时也会回收 cgroup。

## 验证入口

```powershell
bun tsc --noEmit
bun run chat:test
wsl -d Ubuntu-26.04 -- env PYTHONDONTWRITEBYTECODE=1 python3 /mnt/c/Users/sorawatcher/workspace/coc-bot/scripts/chat/sandbox/worker_test.py
bun run chat:worker:probe
bun run chat:task:smoke
bun run scripts/chat/smoke-task.ts --live --resume
bun run scripts/chat/smoke-task.ts --live --web
bun run scripts/chat/smoke-task.ts --live --web --publish
```

任务 smoke 会真实调用模型；使用合成群、内存库、独立任务目录，无 QQ 传输。报告保存于忽略的 `tmp/harness-smoke-*/report.json`；验收读取实际产物，不只检查模型说完成。固定 `worker.py --mode browser-probe` 可独立检查浏览器交互/下载/公网与私网拒绝，不调用模型。`chat:test` 的证书生成验收需显式本机开关，`chat:preview:test:local` 单独启用。群文件交付仍使用模拟 OneBot；未经真实群文件端到端验收，不把它写成已对真实群上传。
