# AI Keeper 重做：研究记录

研究日期：2026-11-06。先完成资料阅读和旧链路审计，再形成架构和实现。本文保存可复查的来源和独立归纳，不归档他人的剧本全文。网页访问日期均为本日。项目 README 的功能描述属于作者主张，不等于本项目验证过的效果。

## 需求与研究问题

玩家主要负责扮演自己的调查员；Keeper 承担场景呈现、NPC、判定、时间、压力、规则和记录。新手应能用自然语言行动。自由选择必须改变世界，失败必须有意义；固定的是主持工作的可靠流程，而非玩家经过场景的顺序。不能以明显提示、无条件成功或连续惊吓代替主持能力。

研究问题：如何把剧本转成可运行资料；如何维护真相与玩家知识的边界；如何在多路线调查中保留难度；如何判断何时推进、停留和缓和；如何在长会话、并发、模型故障和服务重启时保持裁定一致。

## 同日追加：复用聊天的模型通道

运营者指定“主用 Devin SWE2，副用 Codex CLI”。先核对本地 `LocalWorkerClient`、`AcpClient`、`ModelConfig`、`LocalCodexBridge` 和 `CodexClient.reviewDecision`，再查官方资料：

| ID | 来源 | 学习与落地 |
| --- | --- | --- |
| R17 | [Devin CLI 官方说明](https://devin.ai/cli)，访问2026-11-06 | 官方列出 SWE-2、ACP、MCP 和自动加载项目规则等能力。采用现有 ACP/Broker，实际模型及思考档位从会话公布的配置选择；不能把“可以调用 CLI”当成默认可以加载宿主项目、个人插件和聊天上下文。 |
| R18 | [Codex 官方 Non-interactive mode](https://learn.chatgpt.com/docs/non-interactive-mode)，访问2026-11-06 | 核对机器可读事件、短暂会话、配置/规则隔离及复用已登录身份。实现复用仓库已有鉴权 Bridge 与固定最终复核入口，不另复制凭据，也不把中间 reasoning 当作最终结果。会话权限继续由本地隔离层强制。 |

这里的模型职责是本项目的设计选择：SWE2 执行备团、裁定与按读者写作，Codex 单独检查来源、权限和最终交付。每次请求新建会话和工作区；JSON 工具只能由 Keeper 宿主执行，CLI 原生工具没有跑团或QQ权限。主持与复核不可用时保留未完成输入，不偷偷改用未经复核的正文。

首批真实请求证实，仅靠“不得代演PC”仍会生成手持公文、推门、受潮包装等未经声明的行为或道具状态；仅靠引用ID存在也会把即兴、尚需检查的证据和保证成功的结局混进原文。独立复核确实能拦截部分错误，但返修若只给叙述模型一句泛化要求，会重复原句。因此新增按读者验证的原句修正合同、完整原文备团返修，以及当前场景原文预取。以上是具体失败中得到的工程结论，不代表复核能发现所有错误，详细成功与失败均见[验证记录](../keeper/VALIDATION.md)。

另用现有Codex CLI做了聚焦架构第二意见：比较“每个物件必须登记”与“有界现场表演”。原问和JSON回答保存在本机 `tmp/keeper-design-review-20261106.json`，模型建议采用后者，同时强调暗示也会泄密、历史会把润色洗成权威、物件后来被利用时需明确裁定。它没有检查全部代码或真人效果，属于有边界的模型意见。实现据此取消 `improvised:false` 的逐字承诺，保留原文线索/运行时观察/对话记录的权限区别，按实质后果审阅自由表演。

真实短团还暴露两类设计问题：只有一名PC进屋时，公开叙述者会因不知道私人成功而编出失败；现在没有公共变化就不让它猜，独处PC的回复按地点定向。其次，“先去房间再查找”的失败不能抹去已完成的移动，也不能在看到骰子后补写准备；现在用先于骰子的持久准备回执解决。原创示例的预知纸带也改为对照玩家已经实际说过的话，避免由剧本替PC预定将来的台词；旧评估存档保持原版本，不回写结果。

后续C/D实际失败说明：只在最终叙述阶段检查，可能太晚才发现准备罚时或风险参数错误，而骰子已经锁定。最终采用“候选准备/规则参数先独立审查，批准后才生成回执与骰子”；拒绝候选可以更正，不需重掷。[Chaosium官方规则](https://callofcthulhuwiki.chaosium.com/rules/game-system.html)要求检定前约定目标，并允许在孤注一掷前预告风险；前置模型审查是本项目的工程设计，不是官方要求的AI流程。

E虽然通过模型审查，逐段检查仍出现过度建议：失败后默认列出读资料、找NPC等路线，或把隐藏抄本当风险提示。最终明确将玩家可见代价与KP隐藏补救分开；只在显式hint时整理已知剧情选项，机制选择仍清楚说明。经前置审查的风险由宿主定向显示，不依赖叙述者是否漏写。F在全新会话中复测，通过了先修正、后只掷一次80/40、接受前不扣十分钟、接受后洪水推进一格、无隐藏抄本和路线菜单的组合检查。失败、误放行、修正与最终样例都保存在[演练报告](../keeper/PLAYTEST-2026-11-06.md)，不把这一个成功样本当作普遍质量证明。

## 来源登记与学习卡

| ID | 来源、类型与定位 | 学到什么 | 采用范围与限制 |
| --- | --- | --- | --- |
| R01 | [Anthropic: Building effective agents](https://www.anthropic.com/research/building-effective-agents)，厂商工程文章，2024-12-19 | 清晰工具契约、可组合流程、环境反馈比无限增加代理更重要。 | 使用一个有边界的 Keeper 工具循环；不为每个 NPC 启动持续运行的代理。不是 TRPG 体验的实验结论。 |
| R02 | [Effective harnesses for long-running agents](https://www.anthropic.com/research/effective-harnesses-for-long-running-agents)，工程文章，2025-11-26 | 初始化、持续进度记录、可检查状态和跨上下文交接必须成为环境的一部分。 | 剧本备团与现场主持分开；状态、工具回执和未交付输出持久化。编码代理经验迁移到主持，是本项目的推论。 |
| R03 | [Chaosium: The Game System](https://callofcthulhuwiki.chaosium.com/rules/game-system.html)，官方规则摘要 | Keeper 决定何时检定及普通/困难/极限；孤注一掷需要新的行动依据并提高后果；奖惩骰是额外十位骰。 | 数字和骰子交给代码；难度必须有虚构世界依据。不能声称摘要涵盖所有规则。 |
| R04 | [Chaosium Quickstart](https://www.chaosium.com/cthulhu-quickstart/)，官方入门资源 | 官方以规则摘要、预设调查员和入门场景降低入门成本。 | 提供原创可运行示例、预设卡和随用解释；不复制《The Haunting》正文。 |
| R05 | [Justin Alexander: Three Clue Rule](https://thealexandrian.net/wordpress/1118/roleplaying-games/three-clue-rule)，作者方法文章，2008 | 单线索可能在寻找、检定、注意和解释等多个环节形成瓶颈；重要结论应有独立证据路线。 | 备团检查关键结论的线索覆盖；三条是设计检查项，不是每回合自动发三条提示。玩家仍负责推理。 |
| R06 | [Node-Based Scenario Design, Part 1](https://thealexandrian.net/wordpress/7949/roleplaying-games/node-based-scenario-design-part-1-the-plotted-approach)，作者方法系列 | 把情境与相互连接的节点准备好，比预写固定事件顺序更能接纳玩家选择。 | 场景图、入口、可行动对象、线索关联和结局条件；不把图的下一节点当推荐路线。 |
| R07 | [Mike Shea: Improving Pacing](https://slyflourish.com/pacing.html)，主持人文章，2022-04-21 | 节奏包括推进和留白，单向顺利或连续挫败都削弱体验；尽快把行动权交还玩家。 | 记录每次主持的节拍、压力依据、聚光灯和未完成行动，由 LLM 判断下一拍。不同步数强制切换。 |
| R08 | [Secrets and Clues](https://slyflourish.com/sharing_secrets.html)，作者文章，2016-03-28 | 可揭露信息可以与某一种获取方式解耦。 | 允许合理替代调查方法，但真实证据的位置、来源和已发生事实不能事后移动来迎合玩家。 |
| R09 | [Blades in the Dark: Progress Clocks](https://bladesinthedark.com/progress-clocks)，设计者规则文档 | 时钟记录虚构世界中的障碍或危险进展，不能反过来规定玩家方法。 | 借用为 Keeper 内部威胁记录；只因实际时间/行动/后果推进，聊天条数不触发倒计时。这是主持辅助，不替换 CoC 核心判定。 |
| R10 | [CALYPSO](https://arxiv.org/abs/2308.07540)，Zhu 等，2023，论文 | 研究 LLM 为真人 DM 提供情境信息与灵感，关注创造过程与负担。 | 支持把检索和灵感变成工具；它没有证明全自动 CoC Keeper 的质量。 |
| R11 | [Generative Agents](https://arxiv.org/abs/2304.03442)，Park 等，2023，论文；[作者代码](https://github.com/joonspk-research/generative_agents) | 事件、反思与计划分层有助于维持人物行为连续性。 | 区分既成事实、NPC 信念和主持计划，反思不能覆盖事实。社会模拟结果不能等同悬疑主持效果。 |
| R12 | [作者仓库 associative_memory.py](https://github.com/joonspk-research/generative_agents/blob/main/reverie/backend_server/persona/memory_structures/associative_memory.py)，开源代码，读取 1–100 行，blob `49c496d7f1a3345336b0ce72ccefa2b2635cff14` | 事件/思考/聊天节点具有来源、时间、深度等独立字段，而非只有一段总摘要。 | 采用有序事件和来源引用；不引入该项目的 Python 世界模拟或复制其代码。 |
| R13 | [MyGameMaster README](https://github.com/tibs245/mygamemaster/blob/main/README.md)，开源项目，blob `3f6fd5c164b2db170eb8d904b523e90930757689` | 项目描述了状态注入、事务校验、分团隔离与输出审阅；也描述了审阅多次失败后放行。 | 借鉴状态/叙述分离，明确拒绝审阅失败后强行发送和默认离线世界自动推进。README 不能证明其生产可靠性。 |
| R14 | [Agentic RPG Game Master README](https://github.com/christopherellis01/Agentic_RPG_Game_Master/blob/main/README.md)，课程项目，blob `de92e38d62e680ccad83d57b5318f5062dceee17` | 提案、校验、单写入者、叙述分离；有结构校验与语义审阅两类职责。 | 采用延迟提交；不照搬代理数量与 d10 规则。项目的自述不作为 CoC 有效性证据。 |
| R15 | [Push the Roll 第 1 期文字稿](https://pushtheroll.com/transcript-episode-1-what-is-push-the-roll)，实际节目/创作者自媒体；[Chaosium 对节目的介绍](https://www.chaosium.com/blogsignificant-streams-13-call-of-cthulhu-and-you-push-the-roll-with-ross-bryant-/) | 即兴需要接受角色带来的变化；冒险风险、虚弱的人类与戏剧变化可以共存。 | 作为主持观察素材，不从一档节目推导普遍成功率；不模仿固定主播口癖。 |
| R16 | [Bun SQLite 官方文档](https://bun.sh/docs/api/sqlite)，技术文档；Context7 `/oven-sh/bun` 检索 | SQLite 事务回调必须同步，异步模型调用应在事务外完成，提交时再检查版本。 | 本项目沿用 Bun 与 SQLite；版本校验、事件、状态与可交付文本在同步事务内一起写入。 |

## 对需求的独立归纳

1. **剧本发挥**：保存不可随意修改的真相、NPC 目标、线索证据、可选入口与威胁。允许发展新情境，但新增内容必须标记为即兴，不能伪称原文规定或改写凶手。
2. **自由与流程**：可靠流程是读取事实→理解行动→必要时查规则/掷骰→形成提案→机械校验→玩家视角叙述→审阅→原子提交→发送。玩家行动不进入固定剧情状态机。
3. **难度**：关键证据有多条取得路径，仍需合理接触；自动获得的是无风险且显见的信息，不是关键结论。失败可以拒绝目标、消耗资源、耗时或引发风险，不能一律变成带糖成功。
4. **有张有弛**：区别世界危险与叙事紧张。危险保持真实，缓和可以来自安全空间、普通交谈、处理伤势与自选调查；不能偷偷降低敌人能力保送。
5. **提示**：默认不主动解谜。卡顿先回顾玩家已知事实，或让世界作出符合原因的反应；玩家明确请求时才逐层提供已有信息的组织方式，不披露未发现真相。
6. **新手**：解释眼下需要做的事和风险，让玩家自然描述意图/方法，自动读卡并掷骰。孤注一掷、消耗幸运、不可逆危险等选择必须由玩家作出。
7. **多人**：保留发言者身份与各自地点，不能把一批消息合并成第一个人的行动。讨论、角色扮演、等队友和规则问答不当然消耗游戏时间。
8. **长期运行**：每次判定有输入、工具回执、版本和输出记录。重试不能重掷骰，恢复不能靠总摘要重造世界；私密内容不能因私信失败转发群里。

## 旧实现审计

- `CampaignHandler` 约 1,400 行，管理开始/暂停、全文导入、开场导演、分线队列、节拍与输出；`KPPipeline` 约 1,300 行又承担意图、叙述、审阅、正则指令和状态写入。
- 旧流程存在先写状态后审阅、从正文抽取控制指令、多消息归给首位玩家，以及队列合并只保留最后文字的风险。此处为代码审计发现，需要回归用例验证新路径避免这些问题。
- 旧事件/人物卡/房间/Web 具有保留价值；现有存档必须能只读查看。新内核不应继续调用旧 `OpeningDirector`、`SessionDirector` 与 `KPPipeline` 来主持新团。
- 当前工作树包含大量聊天系统改动。跑团代码独立于 `src/chat`，不重置聊天记忆，不操作生产团或向真实 QQ 群发送研究测试。

## 验收依据

机械验收与叙事质量分开。离线测试必须覆盖：权限/跨团、事实来源、隐藏信息、检定与奖惩骰边界、孤注一掷限制、失败不重掷、并发与重启、审阅拒绝、发送失败恢复和旧记录保留。另需原创场景多回合演练，按事实一致、玩家自主、证据推理、风险公平、节奏、新手可用性评分；脚本模型通过不能冒充真人团体验。真实模型演练单独标注模型、费用边界、结果与未覆盖项。

## 补充阅读与具体落点

- [CALYPSO 作者 PDF](https://www.cis.upenn.edu/~ccb/publications/calypso-llms-for-dms.pdf)的设计动机/实现部分强调临场理解负担、简明信息和人类最终裁定。本项目自动主持，必须额外补出原方法由真人承担的过滤职责；不能从“真人辅助”直接推出“自动 Keeper 已有效”。
- [Generative Agents 正文](https://arxiv.org/html/2304.03442)的反思以具体记忆为证据；[检索实现](https://github.com/joonspk-research/generative_agents/blob/main/reverie/backend_server/persona/cognitive_modules/retrieve.py)读取 1–145 行，blob `ab97a4f175664bc813840418afe140b7463b674f`。借鉴按需取回原记录；未照搬其分数阈值，关键事实不因近期性或“重要性评分”被删除。
- [Chaosium Combat](https://callofcthulhuwiki.chaosium.com/rules/combat.html)支持基础 DEX、近战平级、防御、极限伤害与枪械处理；[Sanity](https://callofcthulhuwiki.chaosium.com/rules/sanity.html)用于校对一次大额损失后的理解检定。内核把这些数值职责交给代码，复杂未覆盖规则明确保留，不冒称全书自动化。
- 研究转化为验收：防卡关→多证据路线检查；自由度→可登记图外即兴地点；公平风险→真实回执与失败选择；张弛→带因果的主持节拍而非轮数导演；长期一致→不可变剧本、持久队列、上下文目录与按需原文；秘密→按读者单独叙述和认证视图。

实现和真实测试失败均见[验证记录](../keeper/VALIDATION.md)。当前缺可用模型鉴权，不能凭本地机械测试反推主持质量。
