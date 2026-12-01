# Agent Harness：Skill Lab 审查与落地

日期：2026-10-26～27。来源固定为 [AI Agent Skill Lab / de3381c](https://github.com/caocong1/ai-agent-skill-lab/tree/de3381c9ea66ebfbf0af6fab9267097b03031476)。按 build-ai-agents 的 extend/review 流程，读取 design-ai-agent、review-ai-agents、implement-ts-agents、design-agent-tools、test-ai-agents。Context7未收录此仓库，本轮直接读取固定提交。采用其工程方法，不把整套学习资料加载进bot提示词，不自动导入个人技能。

## 审查报告与处理计划

下列处理均已实现。证据位置为修改后的代码；变更前行为分列，便于复查。

| ID | 变更前关注点 | 风险 | 代码证据 | 处理和验证 |
|---|---|---|---|---|
| A1 | Worker自报completed后直接标succeeded | P1 正确性 | TaskCompletion.ts:12、TaskSupervisor.ts:474 | 独立无工具GPT只看要求和实际证据；met/not_met/impossible封闭结果、证据ID校验、有界同会话返工。完整CSV/JSON通过，缺行CSV/无公网URL被拒 |
| A2 | 补充超过24k后截掉初始材料 | P1 连续性 | TaskJournal.ts:9、TaskStore.ts:176 | 原话/补充单独追加，带来源和修订；子任务继承根约束。128000字上限原子拒绝，不覆盖旧要求；多次补充回归覆盖旧窗口 |
| A3 | Codex线程累计和任务跨run消耗混用，SWE同请求更新可重复入账 | P1 成本 | TaskStore.ts:126、TaskSupervisor.ts:436 | 按run保存基数，同请求修正最大值、不同请求累加；评审计入根预算。旧账本补足历史下界，旧回调不写新账；真实SWE/Codex原会话恢复核对 |
| A4 | MCP只记调用事件，无提交意图及不确定结果回执 | P1 副作用 | ToolEffects.ts:13、TaskControl.ts | 修改默认为never，必须稳定键；先写intent，再调用，再存实际回执。并发/重试复用结果；中断或丢失响应为unknown，禁止自动重放 |
| A5 | tools/list和执行重新读目录，显示与权限可能漂移 | P1 权限 | ApprovedMcp.ts:54、TaskControl.ts | 同run固定目录、名称稳定排序；发请求前复核群、URL、版本、schema/工具哈希及活动运行。变化拒绝旧调用，不借恢复扩大权限 |
| A6 | 事件静默截断到12000字，无恢复路径 | P2 证据 | TaskJournal.ts:34、TaskStore.ts:226 | 完整有界记录、宿主签发ID/哈希、按群/任务/期限分页；上下文快照记录实际rules/prompt、配置、技能版本及harness工具定义 |
| A7 | MCP取第一个SSE事件，各块独立解码UTF8 | P2 可靠性 | ApprovedMcp.ts:91 | 流式UTF8、多行data/CRLF、忽略心跳、匹配请求ID；未知原始异常不回传模型，返回封闭分类和incident_id |
| A8 | 每次ensure重写相同规则，reset可与ACP启动竞态 | P2 性能/权限 | IsolatedChatWorkers.ts:20 | 相同规则哈希跳过跨进程写入；启动世代号撤销初始化期间的旧进程并清理资源，两项回归覆盖 |
| A9 | 大图文ACP请求超过1MiB单帧上限被断开，启动后的Broker错误只剩code1 | P1 可靠性 | LocalWorkerClient.ts:114 | 保持原始ACP字节，按64Ki字符拆成有界流帧并保护Unicode代理对；单请求8MiB上限先检查，再发送。保留控制错误及异常关闭诊断。真实1MiB以上PNG经原生产Broker传入完整Codex，正确观察蓝色圆形 |
| A10 | 空队列每秒BEGIN IMMEDIATE抢写锁，SQLite锁冲突从定时器逃逸并使整个bot退出 | P1 可用性 | TaskStore.ts:98、TaskSupervisor.ts:223 | 空队列先做索引只读查询；调度锁冲突1秒退避，未知故障隔离；异常结算保留为中断而非自动重放。真实双连接持写锁注入证明空队列可读、排队任务解锁后只领取一次 |
| A11 | 将20MiB交付限制同时用作整个进程的文件上限，长期聊天的sessions.db达到上限后被SIGXFSZ终止 | P1 可用性 | scripts/chat/sandbox/worker.py:39、worker_test.py:51 | 内部文件限制改为512MiB，仍受1GiB工作区硬配额；交付文件保持20MiB。启动探测实际创建32MiB文件，内核边界测试同时确认运行文件上限与超限交付拒绝；保留原会话库 |

除特别注明外，代码路径位于 `src/chat/harness/`。实施顺序：基线→连续性/计量→完成门禁→工具边界→记录/协议→生命周期→真实组合验收→生产更新。不引入新Agent框架，不重写上游工具循环。

## 运行合同与可见内容

最多3轮执行/评审，两轮观察相同则提前停止。比较文件内容及去除易变ID、耗时后的工具观察；重复同一结果不算新进展。评审超时、无效JSON、引用不存在的证据或依赖失败均不能放行。waiting_input保留进度，不假装完成；服务重启仍标interrupted，需新的真实控制消息恢复，自动返工不跨重启自行续跑。

评审不接收worker_report、最终summary或隐藏思考。跨轮证据投影保留命令、结果、退出码和宿主waiting_input/continued事实。真实恢复测试曾暴露初版只看当前轮，误判先前检查点/等待阶段缺失；失败报告保留在 `tmp/harness-smoke-m8z4Tf/report.json`。修正跨轮投影和元数据增量合并后，SWE的 `tmp/harness-smoke-IE5eUW/report.json` 与Codex的 `tmp/harness-smoke-xxrDkY/report.json` 均通过，不把失败记成通过。

| 机制 | 模型可见内容 | 执行权限 | token/缓存影响 |
|---|---|---|---|
| 要求/补充 | 本任务及根任务来源记录，作为材料 | 当前群、有效原委托、新消息、revision/runId重新校验；补充原话消费一次 | 追加到会话尾部，不改旧历史；删除重复的material副本 |
| 工具目录 | 同run固定定义、稳定排序 | 运营者清单和每次调用前的当前权限检查 | 避免无意义顺序变化；目录变更拒绝旧调用，新授权运行再使用新目录 |
| 完成门禁 | 要求、工具观察、宿主状态、当前文件SHA/字节/有界文本 | Supervisor校验结果及证据ID，评审没有执行工具 | 通常多一次medium调用，最多3轮；时间/token算入原预算，未报告费用仍为null |
| 大结果 | 预览、opaque record_id、哈希和分页提示 | 任务/群/期限检查，不接受路径 | 全文留宿主，按需追加读取 |
| 主聊天规则 | 相同内容使用原文件，运营者变更才更新 | ChatManager及群启动世代号 | 相同规则不再跨进程重写；不宣称实际修改时仍命中供应商缓存 |

记录单条最多2MiB，每任务合计32MiB，分页1至12000字；原话不做有损截断。评审视图有界，保留早期检查点与近期观察，省略内容不等于验证通过。主助手可按ID读完整记录。这里记录Bun实际提供的ACP输入及接收的观察；原生CLI内部提示/压缩历史由上游维护，不宣称重建供应商内部请求。

## 范围边界

- 评审判断已有证据是否支持目标；实际验证仍靠工具，不把模型判断当形式化证明或视觉质量保证。
- 根预算仍限制全任务树；供应商回报后才有精确token，可能超过一个在途批次，取消/清理也有有界延迟。
- 外部MCP由运营者安装授权，本地预检常用schema约束，完整schema由远端实现。远端描述不能声明本地read_only；不通用推断任意服务的撤销操作，unknown需核对外部状态。
- 公网保持本机沙盒＋Cloudflare临时隧道，不改变既有分享期限，不提供永久云托管。

## 兼容与部署

Wire-v2继续使用review类型。宿主规则中的固定completion-v1 profile标识让Python选择权限更小的单次无工具客户端；不是用户文本分类或授权。Python probe实际报告客户端存在，旧helper不支持时不回退到有工具Agent。普通专家/图片review没有此标识，行为保留。

因此可更新helper并重载Bun控制面，保留现有Broker和公网隧道。部署前后核对Broker PID、分享ID/地址及实际HTTP状态。维护前备份，最终限额修复保留所有会话关联及原CLI数据库，消息/记忆/人格不删除。新增instructions、records、run_tokens、effects表，旧任务迁移现存材料及账本，不伪造已丢失历史。

## 假设登记与验收口径

| 组件 | 分类/理由 | 升级时的处理 |
|---|---|---|
| 来源、隔离、预算、回执、只读输入 | 持久基础设施；权限、成本和非事务外部系统不随模型变强消失 | 持续边界回归，不按模型升级删除 |
| 完成门禁与证据记录 | 持久基础设施，评审措辞可迭代 | 校准误放行/误拒绝和额外成本，不用Worker自评替代 |
| task-worker证据/阶段提醒 | 2026-10-26 SWE-2/GPT下的可变提示策略，曾出现只留行数/进度自述 | 同预算、多次成对、留出任务比较；无收益提醒可删，不扩权限 |
| 三轮及无进展停止 | 成本/停止规则 | 实验可调上限，但不能取消预算或无限循环 |

基线 `tmp/lab-baseline-tests.log`：122 pass/2 skip。新增确定性故障注入、4项真实评审样本及真实SWE/Codex恢复。它们证明机制接通，**不是**同预算、多次成对质量实验，不据此宣称成功率或成本百分比提升。命令和生产核对见TEST_LOG。

部署后发现原定时领取路径的SQLite锁异常会退出整个bot，已实际修正并做双连接注入；不是把服务自动重启当修复。图文传输用 `bun run chat:transport:smoke` 验证，fixture在本机程序化生成，不依赖个人图片或历史tmp文件。隧道生命周期旧fixture的800ms期限可能先于Windows冷启动，保留失败日志后只调整测试启动窗口，EOF和期限仍断言实际子进程退出，生产租约不变。

长期群会话另暴露内部文件限额误用：CLI的sessions.db恰好20,971,520字节，工作区仅使用约10%，隔离进程退出231，对应SIGXFSZ；并非内存或总磁盘用尽。内部状态和交付限额分开后，不清空会话来绕过增长问题；512MiB内部单文件与1GiB总配额仍会真实执行。实际模型目录暂时缺少配置模型时仍拒绝静默切换。

方法来源：[架构/完成判断/副作用](https://github.com/caocong1/ai-agent-skill-lab/blob/de3381c9ea66ebfbf0af6fab9267097b03031476/skills/design-ai-agent/SKILL.md)、[工具与上下文](https://github.com/caocong1/ai-agent-skill-lab/blob/de3381c9ea66ebfbf0af6fab9267097b03031476/skills/design-agent-tools/SKILL.md)、[验证与噪声](https://github.com/caocong1/ai-agent-skill-lab/blob/de3381c9ea66ebfbf0af6fab9267097b03031476/skills/test-ai-agents/SKILL.md)。Responses参数核对[OpenAI官方文档](https://developers.openai.com/api/reference/cli/resources/responses/methods/create)，实际ChatGPT通道另做真实请求验收。
