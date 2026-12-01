# 快速开始指南

2026-11-11：327项Keeper回归及类型检查通过。个人撤离用自己的行动保留同伴交锋；普通交锋分线后NPC继续按真实先攻行动，到玩家或新防御选择停下。公开报道只登记实际读到的部分，仍需来源和接触依据；不会自动给队友整包资料。高压原档进展与当前代理故障见[验证](research/keeper-npc-continuation-2026-11-11.md)。

2026-11-08：等待短句使用独立Flash生成/备用、独立Codex high复核及来源返修；没有可靠内容就暂不发送，真实等待不推进游戏。判定会明确成功等级，无法执行的追逐声明可先澄清而不自动花掉行动。306项Keeper回归及类型检查通过；跨剧本高压续跑、仍待复核的输入和当前代理故障见[本轮验证](research/keeper-reliability-pressure-2026-11-08.md)。

## 新 Keeper 跑团（2026-11-06）

首次体验在群里 `.trpg demo`；正式团先在 Web 选择模组、绑定各自角色卡，`.trpg start 房间ID` 后全员 `.trpg ready`。开始后直接 RP，Keeper 负责读卡、检定、记录与主持。`.trpg recap/hint` 只整理已知信息，`.trpg accept/push/luck` 明确处理失败选择；房主/管理员 `.trpg pause/resume/end`，故障用 `.trpg retry`。完整步骤与机制边界见[跑团指南](keeper/USER_GUIDE.md)。

战斗急救占用本人的行动，不能治疗后再免费攻击；步行追逐中可在本人行动、与患者同位置原地急救，占本轮剩余AP。失败时按当次提示接受或使用即时幸运，车内并行尚未支持。普通交锋轮到NPC时自动接续，包括清醒或分线；全员同场追逐也按实际NPC先攻继续。失能者的濒死照常结算，不自动等于死亡或获救，超过一批的后续可`.trpg retry`。独立多场交锋、追逐分线、敌方捕获/多人搬运和长期后续仍有缺口。当前以主持质量优先，复杂回合可等待数分钟；约一分钟后会尝试给出有依据的场景短句，等待不推进游戏时间。`.trpg pause/end`会停止在途处理及提示，测试范围见[验证记录](keeper/VALIDATION.md)。

用随身物件攻击时直接描述实物和方法，Keeper先确定适合的近战类别并保存，不能因为卡上缺档案就把道具砸击改成徒手。同轮多次近战防御的奖励骰由新遭遇自动记录，枪械另按枪械规则处理；无需玩家记内部计数。

步行追逐可折返，也可在同位置托住实际失能同伴再拖行；按骰前固定负重费用消耗行动点，付清前不移动，濒死照常推进。多人搬运、搬运越障和车辆装卸仍有范围限制，不能把救援愿望当已救出。

追逐中遇到攻击，直接描述你的应对；敌方会按实际先攻继续，直到下一次需要玩家选择，不必重复发“继续跑”来推进同一轮敌人。照明、用手中道具、折返或救人仍可用自然语言提出，由Keeper按实际处境分别裁定。

新团复用聊天已登录的隔离通道：Devin SWE2 主持、Codex CLI 独立复核。启动聊天使用的 Worker Broker 并确保两种模型可用，配置沿用 `CHAT_WORKER_*`、`CHAT_AGENT_MODEL` 与 `CHAT_CODEX_MODEL`；无需配置旧 `kp.*` API 绑定。先运行 `bun run keeper:test`、`bun tsc --noEmit`，再用 `bun run keeper:eval --live --turns=10 --max-calls=110` 做隔离演练。新表增量迁移，旧团历史保留，旧团不自动猜测迁入新状态。当前实测、故障记录与尚未验收项见[验证记录](keeper/VALIDATION.md)。

2026-11-07 新增持续世界、基础追逐/载具、伤口治疗/濒死及战斗非攻击行动，玩家仍直接RP，不需管理世界数据库。新遇到的普通物理细节会固定保存，时间、物件、NPC认知与计划保留因果依据。默认每个完整交锋轮6秒是项目KP估时，可在开战前冻结其他时长；不会按发消息计时。CLI进程预热需要Worker Broker加载当前代码，静态模型目录仅匹配已验证的Codex版本；未重启生产。分钟级尾延迟与通道故障仍未消除，见[当前实测](keeper/ITERATION-2026-11-07.md)。

AI图辅助鉴别采用本地开源模型：先 `bun run chat:image-authenticity:install` 安装固定通用约43.8MB、二次元约88.9MB ONNX权重、官方C2PA信任快照和独立Python CPU环境，再重启bot。群友引用图片提问时，模型按实际画面调用 `inspect_image_authenticity(domain=anime|general)`，不会逐图自动鉴别。二次元已用独立保留集和本地JPEG/缩图模拟评测，真实QQ往返仍未验证；局部AI改绘漏检严重，未检出不能证明手绘/实拍。低分辨率会跳过像素检测。工具不上传图片、不检查SynthID、不回退付费服务；`CHAT_IMAGE_AUTHENTICITY=off`可关闭，未安装会明确返回不可用。`bun run chat:image-authenticity:smoke --domain=anime --image=C:/path/to/image.png`验证本地接入；来源、误报和局限见[专项评测](architecture/chat-ai-image-benchmark-20261106.md)。

群聊长期教学回顾在当前Codex聊天内进行，用户已选择每日北京时间20:30、每次最多三例。初始教学和待答状态位于本机忽略目录`data/chat/coaching/`；不要求群友填写性格表，不会自动改生产人设/记忆或发送实验消息。方案、实验边界和后续缺口见[语境学习](architecture/chat-social-learning.md)。此本地定时任务需要机器及桌面应用保持运行，见[官方定时任务说明](https://learn.chatgpt.com/docs/automations?surface=app)。

图片理解现可用`reverse_image_search`向固定Yandex入口提交必要预览/局部，再比较候选和读来源；没有匹配或仍不理解时放弃可选点评。`ask_codex`支持本群`image_refs`实际附图，@也不能靠猜测硬答。需bot与用户身份Worker Broker加载新代码，无需新增搜图API密钥。纯图回复同样复核，局限及本地对照见[聊天理解](architecture/chat-understanding.md)。

最终回复复核默认由Codex完成（`CHAT_REPLY_REVIEW_ENGINE=codex`），SWE只作不看草稿的来源简报。主服务与Worker Broker均不设Codex咨询、最终复核及画图的本地调用次数上限，旧`CHAT_CODEX_DAILY_LIMIT`不再生效；保留串行调用和审计，状态仅显示最近24小时调用次数。模型不可用或复核失败时保持未交付，不退回SWE自动通过。实际图像仍受外援8MiB/20视图预算，超限明确失败，不丢图冒充完整复核。`swe`仅保留旧方案对照，曾在真实复放中放过错位反馈回复。

聊天提示词现分为≤12KiB的常驻人格/必要边界、约1KiB的轮次提醒，以及`read_chat_guidance(module)`按需读取的完整细则。固定目录、UTF-8预算与哈希由宿主校验，不再把所有skill拼进会被16KiB截断的文件。本次代码升级需重启bot；之后未知旧合同或规则变化会在轮次边界自动换新原生会话，保留QQ历史、记忆、人设版本、便笺和未读。管理员自定义核心/准则/账号角色不被默认模板覆盖。维护入口与实际输入验收见[分层加载](architecture/chat-prompt-loading.md)。

bot可读取自己的脱敏运行参考：记住影响对话的故障、恢复及实际发送观察，由模型按语境决定是否说明，不自动汇报或复制日志。`read_runtime_status`只查询本群及共享服务，不暴露密钥、地址、本机路径或其他群信息；原长期记忆和聊天记录保留。首次加载需重启bot，常驻规则合同与工具随会话加载，细则按需读取。[记录范围与生效方式](architecture/chat-runtime-memory.md)。

QQ表情回应和戳一戳也会保存成功回执，bot与独立复核共享操作对象、消息号、表情和时间，避免“确实点过却被要求否认”。旧操作可用`recall_qq_interactions`按消息/QQ查询；本人点过与是否第一个分别判断。重启bot后自动创建新表、加载新工具，不需重启QQ或清空记忆；升级前的旧操作不根据猜测补写。[回执与复核范围](architecture/chat-persona.md)。

本地隔离运行盘现为每工作区10GiB，旧1GiB镜像在空闲边界原地扩容。运行盘的Devin缓存、日志和旧引擎会话按容量/时间滚动整理，至少保留最近4个引擎会话；`data/storage/coc-bot.db`中的长期记忆、群聊历史、成员档案、人设和便笺永久记录不参与清理，工作区笔记和产物也保留。策略、损坏库归档及安全边界见[运行盘留存](architecture/chat-local-sandbox.md#长期记忆与运行盘留存)。Python runner在下次启动读取更新；已有空闲群可维护扩容，无需清空记忆或重启QQ。

聊天模式从当前批次及套娃转发正文恢复全部图片引用，同一引用只附一次。现在支持原图最多30MiB、6000万像素的本地自适应识图：普通小图保留原字节，大图提供压缩预览，狭长图自动附重叠分块；模型看不清小字或需要后续区域时，自主用`view_image(mode=tiles,tile_start=...)`翻页或用`region`放大局部。多图先附各自预览，共享总量预算，未附图片及范围明确列出，不能当成已经看过；作者与独立复核收到同一实际视图、原图来源和坐标。原文件不被覆盖，QQ过期地址仍校验本群原消息后刷新。新增Sharp依赖，先`bun install`，重启bot加载新代码和工具参数；无需清空聊天、记忆、原图或重启Broker。尺寸、预算与验收见[图片处理](architecture/chat-images.md)。

图片理解会结合整图、配文和群聊反应区分画面、出处与梗意；没把握接稳时减少主动吐槽，明确识图委托则尽力检索。`view_image` 可用本群 `image_ref`，或用 `url` 实际查看公开HTTPS候选图，与原图比较；标题/标签不当成看过，没有自动以图搜图或群图上传。新代码重启bot生效，常驻合同更新后自动换新会话，细则按需读取，新工具参数需更新运行时，长期聊天和记忆保留；说明见[图片理解与参与分寸](architecture/chat-persona.md#图片理解梗语境与主动接话)。

聊天时效事实会对照当前日期核实，未发售/未官宣等否定说法同样需要依据；被指出知识过时时回查原断言，不只接身份玩笑。短提醒和复核规则下一轮读取；复核的宿主日期/时区与跨午夜缓存修复需重启bot，常驻合同自动比较，细则按需加载，历史和记忆保留。详见[时效事实核验与纠错](architecture/chat-persona.md#时效事实核验与纠错)。

事实回答优先用`web_fetch`把实际正文交给复核，原生抓取工具的字符/结果计数不当作正文；网页正文按单页40K/全部工具资料64K有界保留，防止中段日期被首尾摘录删掉。文字发送的旧复核反馈也不再作为下一次来源；该运行时修复需重启bot。`eval-chat.ts --live --sandbox`可用独立临时Broker验证与生产相同的受控网页证据路径，所有QQ发送仍是本地替身。

聊天模式的开关使用 `.chat on/off`。默认人格、自然群聊表达、插话/复读分寸和成长规则采用可编辑 Markdown skill；配置入口、覆盖关系与生效方式见 [群聊人格与提示词维护](architecture/chat-persona.md)。它的外部 ACP agent 配置与下列 AI KP 的 DashScope 配置独立。

聊天模式支持独立语音气泡与音频文件。安装uv和git后执行 `bun run chat:tts:cosyvoice:install`，准备约5.1GiB官方CosyVoice3模型、固定源码、参考音频和独立Python 3.10/CUDA 12.1环境；仅CPU机器加 `--cpu`。默认`tianjin_male`采用B版参考音频zero_shot加用户选定的第一档轻微提亮（音高×1.08、语速保持、限峰0.98），无需语音API Key、无收费回退。需FFmpeg、FFprobe和正常NapCat转码，路径可用CHAT_FFMPEG_BIN/CHAT_FFPROBE_BIN指定；处理失败不返回原声。Dylan/Serena另用 `bun run chat:tts:install` 安装Qwen模型。重启bot加载新配方，保留历史和记忆，详见[聊天音频](architecture/chat-audio.md)。

Doge发人声语音前，先把实际 `text` 台本改写成评书、相声口吻，保留原意、事实、数字、名字、条件和承诺，再合成和独立复核。风格放在台本里，由LLM按语境选择自然铺陈和包袱，认真内容收住逗趣；B版不接受方言/情感instruct控制，`instruction`只记录文案意图。该偏好维护在对应账号characters.json和delivery/reply-review规则中，不改变文字聊天风格。旧Dylan降调配方和A版方言指令均不作为默认或失败回退。

真实语音链路可用 `bun run scripts/chat/smoke-audio-agent.ts --live --tianjin --character-account=<已配置账号QQ>` 验收：复制该账号角色到隔离合成群，真实作者/独立复核/离线TTS，OneBot仅本地模拟、不向QQ外发。覆盖轻松、安慰、原样朗读、明确女声和纯文字，报告保留真实回执和源码哈希；`--case=tianjin-casual,tianjin-comfort`可只复测两例。语气和隐藏背景的语义结果仍需阅读上下文，ASR不能证明情感或方言地道程度。

聊天文字复核按阶段计时，基础设施超时最多自动重试一次，未通过不会发到群里。仍失败的回复保存在本群`chat_reply_recoveries`，后续接续时重新复核，不能因静默结束就吞掉问题；对话已取消或确实无需再发时由模型记录依据结束。此升级需重启bot并重建旧聊天会话，表结构自动补齐、不清空历史。`bun run scripts/chat/smoke-reply-review.ts --live`以真实作者/隔离复核验证正常、超时重试、取消及失败接续；QQ传输始终为替身，包含明确标注的故障注入。

@交付专项实测：`bun run scripts/chat/smoke-mention.ts --live --max-calls=18 --timeout-ms=240000`。使用实际OneBot `at`消息段、真实作者及正常独立复核，分别验证首次提问、同会话再次@、先发图片再@提问；QQ始终是本地发送替身。可加`--source-group=<群号>`只读复制该群工作区已生成的管理员核心、账号角色与准则，群聊历史和记忆不复制。报告在`tmp/chat-mention-live-*/report.json`，保留实际外发、持久回执、每轮复核、调用预算及原生常驻规则审计；调用上限按ACP prompt及宿主Codex裁决入口计数，服务商内部重试/工具迭代不另计。程序通过仍需核对回答内容，也不证明真实NapCat/QQ网络已测通。

账号可有持续的日常角色，例如Doge扮演会说人话、通人性的狗；其他账号可以是不同形象。运营者在`data/chat/characters.json`（自定义`CHAT_DATA_DIR`时用对应目录）以实际bot QQ号为键、角色描述为值配置，未配置账号不继承其他角色；示例与优先级见[账号角色](architecture/chat-persona.md#真实身份账号角色与即兴相处)。角色文件不提交源码，首次升级运行时代码需重启bot，此后配置每轮读取。群友无需新指令，可以自然互动；正事、真实身份、隐私与实际执行仍按原边界处理。

群视频由模型按需调用 `view_video` 同时读取抽样画面和带时间点的本地语音转写，旧消息也可按原消息号读取，并会尝试刷新 QQ 过期下载链接。服务进程需能运行 FFmpeg 和 ffprobe；不在 PATH 时，在 `.env` 设置 `CHAT_FFMPEG_BIN`、`CHAT_FFPROBE_BIN` 的绝对路径（Windows 服务应使用原生 `.exe`）。安装 uv 后运行 `bun run chat:asr:install`，准备原生 Python 3.12 运行时和固定版本的多语言 Whisper turbo 模型（权重约1.6GB，安装时下载，转写时离线）。默认CPU int8、4线程，不需要云端API密钥；数据目录另行配置时，用 `CHAT_ASR_PYTHON` / `CHAT_ASR_MODEL_DIR` 指向已安装路径。默认6帧且同时转写音轨，每次最多180秒；长视频可继续指定时间范围，`transcribe_audio=false`只看画面，`CHAT_VIDEO_ASR=off`关闭本地转写。首次启用需重启bot并重置聊天会话，详见[视频查看](architecture/chat-persona.md#群视频查看)。

视频来自引用的合并转发时，会沿回复链追溯本群原始转发消息；升级后重启bot生效，旧视频引用无需迁移。若提示“NapCat未返回可用HTTP下载地址”，表示原始记录已追溯但上游仍缺地址，不能等同于视频已过期；可结合NapCat的视频URL解析日志定位。 若NapCat 4.17.52日志出现`illegal tag`且原句柄以`NTV2COMPAT.`开头，可按[兼容修补指南](ops/napcat-setup.md#ntv2compat-转发视频兼容修补2026-11-16)预演并修补本机安装包；该问题不能靠重复刷新或把视频判为过期解决。

bot 已接入本地通用 Agent harness：主聊天、SWE-2/Codex任务和专家均在隔离环境运行，具备文件/命令/浏览器、群文件按需导入、持久任务/恢复/steering、子任务、受控 skills/MCP、产物/图片、临时下载和静态/动态网页交付。公网使用 Cloudflare Quick Tunnel，支持 API/WebSocket 和到期撤销。部署、资源和凭据边界见[本地安装](architecture/chat-local-sandbox.md)，完整机制见[harness架构](architecture/chat-agent-harness.md)。CHAT_AGENT_EXEC=deny 保护宿主；隔离工作区内可执行命令。

网页小游戏与临时地址只是跨能力验收的例子，[执行/网页交付专项](architecture/chat-agent-execution.md)保留 E2B 和预览网关的研究；报告、数据文件、代码或其他服务均应复用同一个任务/执行/产物底座。

任务完成需独立无工具GPT验证，评审/返工计入原预算，失败不默认放行。补充/恢复保留完整原话，需新的真实控制消息；inspect的reclaiming=true表示旧进程仍在回收。大记录可按record_id分页。外部MCP修改用稳定_harness_request_key，不确定的外部结果先核对。[Skill Lab迭代](architecture/chat-harness-skill-lab-2026-10.md)。运行 `bun run chat:completion:smoke` 验证评审；加 `--broker` 使用现有Broker，不重启公网分享。

思考投入由 `src/chat/prompts/skills/reasoning/SKILL.md` 指导模型选择：普通轮次 medium、复杂实现/诊断 high、max 留给证据充分的关键难点；ACP 兼容独立 thought_level 与旧版具体模型项，显式选实际档位，不继承 CLI 默认 high；可直接咨询 Codex，无须先用 SWE-2 max。`ask_codex` 省略 effort 时使用 medium，可显式 high/xhigh；配置模型仍由 `CHAT_CODEX_MODEL` 决定。启动新代码会为 `chat_codex_calls` 自动补充 model/effort/quota_charged 列，保留历史审计，不再据此限制调用。已启动或不能确定是否启动的失败仍计数；只有Broker明确在模型启动前拒绝的请求免计，失败审计行仍保留。代码需同时重启Worker Broker与bot，更新后的工具说明在新原生会话注册时完整生效。确定性验证：`bun run chat:test`；模型行为样例使用 `--case=reasoning-calculation,reasoning-sandbox-gap --thinking=medium --review=on`。

Codex最终复核要求常驻用户Broker与bot支持同一请求协议，输入预算为250,000字符；只重启bot不会更新用户Broker。出现协议/预算过旧提示时，空闲后执行`./scripts/chat/start-worker.ps1 -Restart`，再重启`coc-bot`服务；先确认Worker探测、`/codex/status`协议和HTTP/QQ就绪，再对保留的未交付记录重新复核发送，避免重合成或重复发送。复核故障不会自动放行。

2026-11-13宿主资源回收修复只需重启用户Broker：`./scripts/chat/start-worker.ps1 -Restart`，再运行`bun run chat:worker:probe`核对沙盒连接。新增`GET /health`沿用原Worker Bearer鉴权，仅返回活动helper/聊天连接/短任务数量与内存数字。短任务过载返回503，取消/断开会回收进程，不会把部分输出当完整成功；原48MiB输入、图片传输与聊天记忆保持。资源专项回归为`bun test ./scripts/chat/worker-lifecycle.test.ts`。健康探测不能替代真实模型质量验收。

群聊长期记忆的语义检索使用本机 Ollama / Qwen3-Embedding 0.6B，不依赖 DashScope 套餐。日常上下文只走关键词与成员关联，需要回忆时由模型调用检索工具；部署、配置及故障回退见[群聊记忆架构](architecture/chat-memory.md)。

启用本地任务后，Codex咨询、真实图片生成和完整GPT任务均走隔离Worker。真实认证留在沙盒外，个人登录不复制给LocalSystem或任务；主服务保留调用与失败记录，不设本地调用次数上限。SWE-2按阶段选medium/high/max，GPT可独立选择，不要求先用max。

聊天生图使用 `generate_image`，取得 `gen-xxx` 后由 `send_message` 的 `image` 参数交付。Codex返回的大图base64只在隔离适配器内读取，进度通道仅传元数据，实际图片经文件通道取回。用 `bun run scripts/chat/smoke-codex-broker.ts --live --image` 验证真实生成、图片引用及可发送的本地文件；会消耗Codex额度，使用合成群和内存库，无真实QQ外发。

查群友通过已有 NapCat 连接读取完整成员名单，不需要新配置；支持昵称、群名片和 QQ 号查询，名单按需缓存 5 分钟并可主动刷新。是否 @ 由表达 skill 指导模型判断，具体行为与数据边界见[查人与提醒](architecture/chat-persona.md#查人与提醒)。

聊天整体研究与本轮实现见[迭代说明](architecture/chat-research-2026-10.md)。开发验证可运行 `bun test scripts/chat/harness.test.ts`；`bun run scripts/chat/eval-chat.ts --live` 用本机 Devin 在合成群和内存库中演练，QQ 发送被替换为本地记录。代码/工具更新需重启 bot，并重置已有聊天会话：可通过管理员 `.chat reset`，或在停服维护窗口备份数据库后重置开启群的会话关联与轮次。记忆保留；默认人格和准则更新不会覆盖已有管理员版本。

复杂委托的临时接续便笺由模型按需维护，重置后仍带入上下文；无需用户学习新指令。首次运行新代码会自动创建`chat_work_notes`表，原有长期记忆保留。便笺不会自动发言或催问。隔离验收可加`--case=handoff,handoff-cancel`，或用`--thinking=high`做对照，后者只改变验收进程的档位，不改生产配置。

文字发送前默认进行独立上下文复核，检查编造安排、多余追问与人设反馈。先不看草稿整理来源，再核对正文，通常增加两次模型调用；来源不变的返修可复用简报。未通过的草稿不会先发到群里，作者收到内部意见后重新提交。此步骤增加延迟；`CHAT_REPLY_REVIEW=false`可关闭，需重启服务。复核不是正确性保证，不回滚此前其他工具动作；不可用时不会静默跳过并发出文字。

发送成功会返回实际正文回执，本轮复核也单独接收成功清单，以识别已交付后的原样重发、同义复述和多余补话；用户明确要求重说或新的未答请求仍允许。善意调侃不应被接成条件批准、记账警告或抬杠。可用`--case=review-repeat-delivery,review-repeat-paraphrase,review-repeat-requested,review-new-followup,review-benign-defensive,review-benign-acceptance --repeat=2`对照实际复核判断，全部为合成资料且不向QQ发送。

多人连续发言时，bot 不必等全群完全安静才回应。发送工具发现新对话会先交给模型一次并提供一次性`context_token`，模型决定继续、改写或放弃；发送成功后，期间的新消息会附在工具结果里继续处理。这个凭证是内部并发协议，不需要群友或管理员使用。模型可以按语境合并回复、分别引用或先短答再补充，短答本身不会提前把整批请求标为完成。**发送成功只代表那一条已经交付，不代表还要继续接话；普通闲聊和旁人互动仍可由模型选择安静。**

多人活动注入验收：`bun run scripts/chat/eval-chat.ts --live --case=multi-party-independent,multi-party-live-followup,research-cancelled,incremental-research-delivery --review=on`。覆盖同批多人、复核期间新增提问、发送后追加问题、研究取消和短答后补完整结果；仍是合成群与模拟 QQ 传输。

针对性实测：`bun run scripts/chat/eval-chat.ts --live --suite=quality --repeat=2 --label=candidate`；`--suite=quality-holdout`测试不同措辞与领域，`--suite=quality-transfer`包含共同回忆、普通知识、条件改写、标题误导和创意方案。`--review=off`与`--review=on`只改变隔离验收的复核开关，可在同一提示词下对照。报告保存原始输入、外发、工具轨迹、草稿/复核意见、提示词快照和哈希；评审标准不提供给被测模型，语义结果需要阅读上下文检查，程序不会按问号数量判定质量。

聊天连续反馈验收可用`bun run scripts/chat/eval-chat.ts --live --suite=quality-persona --repeat=2`：含蓄反馈、明确边界、旁人起哄、话题切换和管理员自定义人设。下一轮在上一轮真实完成后才注入，默认复用ACP会话；报告中的`conversationTurns`保留每轮用户输入和外发，不能只看最终一条或复核的PASS判断是否改善。全部使用隔离合成资料，不发送到真实QQ。

## Windows 服务维护

在用户已明确授权重启服务和会话时，普通终端控制`coc-bot`被拒不代表账户无法执行管理员维护。本机管理员账户可按既有流程用`Start-Process -Verb RunAs -WindowStyle Hidden`启动已准备并预演的维护脚本，再根据结果文件、新PID、HTTP健康和NapCat/聊天就绪日志确认完成；不能仅凭管理员进程启动就认定成功。

重置会话应先等待当前轮次/后台任务空闲、停止服务并确认原PID消失，备份SQLite并校验完整性，再只重置开启群的会话ID/轮数与规则绑定，保留群开关、未读位置、聊天、记忆、人设和便笺。停服期间留下的未结束审计行应与实际活动进程分开判断；任何中间失败都要恢复服务，并核对最终数据与运行状态。2026-11-06实际维护及备份证据见[测试日志](TEST_LOG.md)。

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

主聊天、Keeper 主持和 Devin 任务 Worker 默认使用 SWE-2.1（`swe-2-1`）。升级已有部署时，检查 `CHAT_AGENT_MODEL`、`CHAT_TASK_MODEL` 和自定义 `CHAT_AGENT_COMMAND` 中的 `--model`，再重启 Worker Broker 和 bot 加载配置。

管理员账户运行的普通终端仍可能使用非提升令牌，直接控制服务被拒不代表账户没有管理员启动能力。已获维护授权时，可按本机现有策略用`Start-Process -Verb RunAs -WindowStyle Hidden`启动维护脚本，并通过结果文件、服务状态及新进程核实执行结果；这是本机2026-10-22实际完成重启的方式。参数用法见[PowerShell官方说明](https://github.com/MicrosoftDocs/PowerShell-Docs/blob/main/reference/7.7/Microsoft.PowerShell.Management/Start-Process.md)。

批量重置会话应在服务完全停止、旧bot进程退出后进行：先保存可验证的SQLite备份和原会话字段，再仅重置`enabled=1`群的`session_id`与`session_turns`（并记录更新时间），随后启动服务。这与`.chat reset`一样保留消息、记忆、人设、成员、便笺、提醒和已读游标；新会话在下一次唤醒时创建。不要为了验证而向群里注入测试发言。重启后核对`/api/health`、NapCat连接及`[Chat] 聊天模式已就绪`。

以 LocalSystem 运行的服务不共享个人账户的 PATH 和 Devin 登录。此时在 `.env` 的 `CHAT_AGENT_COMMAND` 数组中指定 `devin.exe` 的绝对路径，并保留 `--config` 指向项目的 `data/chat/devin-config.json`。通过未提交的 `.env` 提供现有登录的 `WINDSURF_API_KEY`；不要把凭证写进命令参数或日志。ACP 优先读取该环境变量，详见 [Devin ACP 命令说明](https://docs.devin.ai/cli/reference/commands)。Bun 会展开 `.env` 中的 `$`，凭证中的字面量 `$` 要写成 `\$`，详见 [Bun 环境变量说明](https://bun.com/docs/runtime/environment-variables)。

`CHAT_AGENT_PROXY=off` 明确禁用 Devin 代理；填写代理 URL 时使用该代理，端口不可达才回退系统设置。Windows隔离Worker的SWE/Windsurf模型网关也读取该配置，`off`不继承网页上行。若当前代理可连接但模型请求失败，应先验证直连能否成功，再选择配置。修改后重启用户身份Worker Broker和bot；健康接口正常只说明服务在线，还需真实模型请求正常结束。流中断会记录模型网关状态、阶段、耗时及curl退出码，独立复核遇临时上游HTTP故障仍只有限重试，不放宽发送门禁。

隔离 Worker 的公开网页上行与模型线路分开配置：`CHAT_WORKER_EGRESS_PROXY=socks5://127.0.0.1:7897` 可让 `web_fetch` 使用与浏览器一致的本机 SOCKS5，目标仍经 DoH 公网校验和私网拒绝。仅接受无凭据的回环 SOCKS5；省略时使用原受控直连。修改后重启用户身份的 Worker Broker 和 bot，已有会话重建后才会出现新工具。

聊天找现成图片使用原生搜索，失败时可由`web_fetch`读取公开搜索页/来源页，从实际返回的`images`候选选取https图片地址，用`send_message.image`发图。站点图标、分享占位图不算目标，搜索失败不自动换成画图。图文复核会收到实际附件和可读取的预览，正文无须额外写Markdown图片标记。2026-10-28修复了搜索RPC漏放行、复核遗漏附件及大图控制通道退出；部署这次修复需要重启bot和用户身份Broker。

`.chat on` 成功只说明群开关已保存；`/api/health` 正常也不代表外部模型已连通。无回应时检查服务日志中的 `[Chat]` 与 `[Chat:<群号>]`：`uv_spawn 'devin'` / `ENOENT` 表示启动程序找不到；实际轮次结束的 `sent` 才能确认是否发出了回复。服务恢复后会重新调度已开启群的未读消息，是否需要补答仍由模型判断，不清除长期记忆或成长记录。

维护通用表达优先改`src/chat/prompts/skills/conversation/SKILL.md`，必要边界放在`bootstrap.md`/参与准则，轮次提醒只保留处理当前对话的短目标，不在多处重复整套细则。新增模块在`ChatPrompts.ts`登记固定路径与用途；超出UTF-8预算会明确失败，不自动删尾或偷换核心。模块变化会改变目录摘要并在下一轮重新绑定会话；动态心得和档位不会无故换会话。

加载回归：`bun test ./scripts/chat/prompt-loading.test.ts`。原生输入验收：`bun run scripts/chat/eval-chat.ts --live --sandbox --audit-rules --case=layered-small-win,layered-soft-banter,layered-faithful-rewrite,layered-unknown-memory,layered-two-speakers,layered-role-boundary --review=on --timeout-ms=240000`。该参数只读核对临时沙盒原生会话的system规则正文与宿主哈希，复核在释放前审计；没有生产诊断API，也不发真实QQ测试消息。语义仍需看实际回答，不能把没有截断当作模型质量全通过。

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
