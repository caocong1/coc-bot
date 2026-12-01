# 测试日志 & 需求追踪

### Devin 与 Codex CLI 升级，2026-11-25

- Windows 独立 CLI 与 WSL Worker 均安装了 Devin `3000.14.30821` 和 Codex `0.172.0`。WSL 保留上一版可执行文件和已验证的 Codex 回滚清单。新 Worker 加载更新后的二进制，常驻 Broker 与现有公网预览继续运行。
- Devin 新版的推理请求采用 gzip Connect 帧。修复前会报无效凭据，修复后通过生产 Broker 的独立 SWE-2 合成调用。Codex 升级后通过生产 Broker 咨询，以及独立 Broker 的 Keeper 静态目录复核和 `gpt-6.2-sol` 调用。未发送 QQ 测试消息。
- WSL Python 回归 34 项通过，类型检查与 Worker 边界探测通过。生产 Broker 当时仍报告 `gpt-6.1-sol`，模型配置切换等待原预览链接结束。

### Codex 默认模型切换，2026-11-25

- 聊天最终复核、外援、后台任务以及 Keeper 的共用 Codex 配置默认使用 `gpt-6.2-sol`。本机配置显式指定同一模型。在独立 Broker 上的真实合成咨询成功，未接触 QQ。类型检查通过，聊天回归 361 通过、2 跳过，Keeper 回归 327 通过。
- 16:25 重启生产 Broker 和 Bot，健康检查返回 200，NapCat 重连。Broker 与 Bot 均报告 `gpt-6.2-sol`，经生产 Broker 的真实合成咨询通过。原临时预览已关闭。

### 群聊 @ 回复恢复，2026-11-25

- 群 1093265613 的「@你 查岗」已入库，聊天 Worker 连续 182 次失败，最后一次在 14:31 进入 30 分钟退避。空闲时持 runner 锁归档约 3 GB 的 Devin 原生会话库及 WAL、SHM，逐个通过 SHA-256 核对。归档库和重建库均通过 SQLite `quick_check`。同一工作区重建后 ACP 初始化耗时 3.3 秒，SWE-2 单轮探测 15 秒通过，探测未连接 QQ 工具。
- 故障前的积压批次附了 28 个来源视图，超出 Codex 裁决上限。复核两阶段使用同一组有界来源视图，并给待发附件预留裁决容量。测试覆盖视图数和累计字节上限，验证省略提示、来源标签与候选附件。14:50 首次重启后故障群建立新会话，同一批次完成来源简报和裁决。旧草稿多次返修、上游超时后首轮在 15:06 超时，保留未读及未交付记录。
- 新增批次外最新直接 @ 的结构化定位，模型先看到原话，较早批次和未读游标依序保留。15:10 重启载入，HTTP 健康检查返回 200，NapCat 重连，故障群开始恢复轮次。`bun tsc --noEmit` 通过，最终 `bun run chat:test --timeout 20000` 为 361 通过、2 跳过、0 失败。较早一次全套运行遇到 Windows 预览测试临时目录锁，复跑通过。
- 恢复的原生会话仍在重试旧草稿。15:17 备份并清除故障群的会话绑定，保留旧会话和游标 7096。服务健康检查返回 200，15:17:30 建立新会话。
- 真实模型隔离验收的首条文本 @ 完成独立复核，QQ 替身记录一次回复。第二条验收以及故障群生产复核遇到上游 HTTP 429。两次测试均保留未交付记录，未跳过复核。15:22 的生产日志没有「查岗」的真实 QQ 回执。

### NapCat 超时误判发送成功修复，2026-11-16

- 追查群1093265613在15:47的完整核实回复：NapCat `sendMsg` 等待成功状态更新10秒超时，bot随后通过本地历史恢复成功回执，无法证明群成员可见。移除此补查路径；只有直接 `status=ok`、`retcode=0`、有效非零消息号才触发成功观察/交付记录，异步受理、失败和异常均保持投递不明且不自动重发。
- 群/私聊发送完整记录HTTP状态、原始响应体、请求号、目标及耗时；异常完整记录name/message/stack/cause与系统错误字段，不记录鉴权或媒体请求体。新增超时、HTTP失败、无效JSON、异步受理、本地同文历史不能冒充成功，以及超过6000字符原始错误不截断的回归。
- `bun tsc --noEmit`通过；`bun run chat:test`：351通过、2跳过、0失败（最终2811断言）。
- 经用户授权，将原回复正文向个人群85364760仅发送一次（无跨群引用），16:53:10提交，16:53:20实际返回HTTP200、`status=failed`、`retcode=200`、`data=null`，message/wording为`sendMsg`等待`onMsgInfoListUpdate`超时，EventRet为`result:0, errMsg:""`。修正客户端正确保留`delivery_uncertain`，无成功回执、无补查、无重发；群成员可见性待用户反馈。原始响应在当天service日志，请求号`e9e93b67-c701-43cb-8c6b-0c9a0ae864fa`；测试记录`tmp/napcat-delivery-personal-group-result.json`。
- 16:54:26重启`coc-bot`服务加载修复：PID 15744→295764，HTTP健康200、NapCat连接及聊天就绪确认；未重置会话，消息/记忆/人格/便笺/成员数据指纹保持一致。维护结果`tmp/napcat-delivery-rollout-20261116/restart.json`。
- 用户确认个人群测试未收到。经再次授权，16:59:00将同一完整正文私聊发送到8382290一次；实际HTTP200、`status=ok`、`retcode=0`、`message_id=1312418772`，耗时352ms，未依赖历史补查。请求号`5631ab82-93f5-4108-a070-d3b936f52b25`，记录`tmp/napcat-delivery-private-result.json`；私聊客户端可见性待用户确认。相同正文群聊超时、私聊取得直接成功回执，不能据此确定群聊拦截原因。

- 用户确认16:59私聊已收到；按授权继续在85364760对照：17:02去掉`CCTV`的完整正文（322字符）仍为10秒超时；17:03短对照与死因第一段取得直接成功回执，视频说明＋结论（231字符）单独发送仍超时；17:04将后者拆成122/109字符两条，各取得直接成功回执，同322字符中性文本也取得成功回执。可排除“只因CCTV”和简单字符长度上限；现象符合内容组合相关的群聊处理差异，但缺少QQ服务端拒绝码，尚不能确认为内容风控。实际群成员可见性待反馈。记录`tmp/napcat-delivery-no-cctv-result.json`、`tmp/napcat-delivery-controls-result.json`、`tmp/napcat-delivery-isolation-result.json`。
- 视频`vid-319b2e093bdc`保存的url为Windows本地缓存路径而非HTTP地址，当前进程查不到该文件。NapCat原始日志在15:43:37及15:47:36记录`getVideoUrlPacket`对FileId解码失败：`illegal tag: field no 1 wire type 7`，随后回退filePath。只读刷新1823483023的合并转发仍返回同一本地路径；435850257仅含引用/@/文字，无视频。bot将引用视频登记到请求消息435850257，下载失败后仅刷新该消息，未追溯其引用的转发根消息，因而返回笼统的“可能撤回或过期”；现有证据不支持认定撤回或过期。记录`tmp/napcat-video-inspection.json`。使用该视频文件句柄调用NapCat `get_file`，30秒未返回、客户端超时（`tmp/napcat-video-file-probe.json`）。排查同时发现Bun的TimeoutError/DOMException标准字段可能位于原型上，补全错误日志的name/message/stack读取并回归，避免只记名称而漏掉超时message。

- 引用视频修复：`MessageRenderer`引用转发时使用被引用根消息号登记视频；`ChatVideo`兼容旧版归属提问消息的引用，沿实际reply段逐级`get_msg`并逐条核对群号，再展开转发。消息/转发/对象防环，取消中止，仍仅匹配原文件且只接受HTTP(S)地址；不会通过本地文件或其他群绕过下载边界。新增原始来源登记、多层/CQ引用、重复和循环、外群拒绝、取消及同文件选择的回归。
- `bun tsc --noEmit`通过；视频/渲染专项29通过；全套聊天355通过、2跳过、0失败（2825断言）。17:17已重启服务加载，PID 76628→287512，HTTP健康200、聊天与NapCat就绪；未清会话，消息/记忆/人格/便笺/成员指纹保持一致（`tmp/napcat-delivery-rollout-20261116/restart-video-reply.json`）。真实旧引用只读探测已从435850257追溯1823483023；当前NapCat内联转发仍未提供HTTP地址，按新错误明确报告上游缺地址，未虚称视频加载成功（`tmp/video-reply-refresh-live-result.json`）。
- 个人群内容组合继续对照（`tmp/napcat-combination-phase1.json`至`phase5.json`，均有实际正文与原始响应）：去掉换行、结论、iNews报道句或日期均仍超时；删去事故细节、姓名改“该演员”、或“坠楼身亡”改“发生意外”可取得直接成功回执。已找到66字符仍超时的独立片段，改“联系起来”为“关联”后可取得回执；“坠楼身亡，中田乃爱”短句也可发送，不能称为固定两词黑名单。后续逐段删减得到34字符仍超时片段：“22岁女子在三楼健身房用跑步机时后仰摔倒、坠楼身亡，中田乃爱联系起来”；将尾部“联系起来”改为“关联”得到直接成功回执（17:17:25，message_id=84390380）。最终进一步缩至18字符：“22岁女子坠楼身亡，中田乃爱联系起来”仍超时；只将“联系起来”改成“关联”（16字符）得到直接成功回执（17:18:16，2128197554），两个分句各自发送也分别成功（56613268、1705012574）。34字符原失败片段重复确认仍超时；这是本批最小已观察失败样本，未声称全局最小或固定黑名单（`tmp/napcat-combination-confirmation.json`、`tmp/napcat-combination-final-controls.json`）。接口仍只报sendMsg等待状态更新超时，没有QQ服务端的明确拒绝原因；这些是正文相关的实测差异，不实现自动换词或拆分绕过，真实客户端可见性以用户证据为准。

- 继续将个人群18字失败样本逐段/逐字删减，得到“女子身亡爱联”（6字）。删除其中任意单字的6个5字对照均取得直接成功回执，6字样本在17:31:50复测仍为sendMsg超时；这是按当前原字序单字删除得到的最小已观察样本，不声称全局最短或QQ固定关键词规则。证据`tmp/napcat-combination-shrink18.json`、`shrink9.json`、`shrink6.json`及`tmp/napcat-combination-shrink6-repeat.json`；实际可见性仍以群成员截图为准。
- 视频根因已由原始转发协议验证：`VideoFile.fileUuid`为`NTV2COMPAT.`封装，字段1为重复文件条目，主视频条目内含真实FileId（appid1415、storeId1、subType0），缩略图条目subType100。NapCat 4.17.52直接把整个封装当FileId解码，触发`illegal tag: field no 1 wire type 7`；文件名仅是OneBot的间接映射键，不是真实资源ID。使用主文件ID和原群发只读下载请求，取得HTTP200、431608字节、MD5 `55c32c2341dba1df009652a921a0a8a4`，与原视频一致；FFprobe确认3.221333秒、1070×800、带音轨（`tmp/video-forward-recovered.mp4`，不提交运行产物）。
- 新增可预演/备份/哈希校验/幂等应用的`scripts/ops/napcat-video-compat.ts`兼容修补，展开唯一主视频并保留普通文件ID路由；拒绝缺主文件、重复/截断/无效编码与缩略图。转发取址使用原始parentMsgPeer。首两版误将重复字段1判为多个主视频，原始完整封装验证揭示需按subType筛选唯一主视频；已纠正为主视频与缩略图同属重复字段1，并保留跨realm回归，不能把首次失败归因于已证实的跨realm故障。
- `bun tsc --noEmit`通过；视频专项17通过；全套聊天358通过、2跳过、0失败（最终2849断言）。使用Bun.Transpiler校验实际5MB安装包补丁后的JavaScript语法，未执行bundle入口。

- 最终v3补丁在17:41加载到本机NapCat 4.17.52，目标文件SHA256 `935c7688ed1bf06836bb9627d657e271986658692fe50daebe679bccc2b4e8a7`；原始未修补版本备份为安装目录下`napcat.mjs.coc-video-compat-b49cba76d425.bak`。NapCat登录账号385340290和bot健康200均确认，消息/记忆/人格/便笺/成员指纹不变，结果`tmp/napcat-video-compat-rollout.json`。部署中首次因服务Stopped早于旧bot子进程退出而中止，未改NapCat文件；维护脚本已增加20秒有界等待，服务恢复后重试完成。
- 17:41:18真实旧引用端到端验收通过：`vid-319b2e093bdc`从435850257追溯1823483023，NapCat正常返回同文件HTTP地址，`ChatVideo.loadForModel`实际下载并用本地FFmpeg抽帧，时长3.221333秒、带音轨、1.6106665秒帧30103字节JPEG；不是脚本替身或仅验证URL。生产库仅只读取旧媒体记录，加载/抽帧在内存ChatStore和临时目录完成，未向群发视频/测试回复；记录`tmp/video-reply-refresh-after-compat-result.json`。NapCat重启清空短ID定位缓存后，通过原群80条以内只读历史重建本次旧ID映射。

### QQ互动回执与独立复核误拦，2026-11-13

- 只读核对17:25至17:28记录：`react`已给实际目标消息贴笑哭，作者后续仍记得操作；独立复核既未取得当轮工具结果，也没有跨轮互动回执，连续否定本人认领，最后放行了“看不见是谁点的”。新增表情/戳一戳成功回执、每轮与两阶段复核的共享输入、按消息/目标QQ的只读历史查询；只在QQ接口成功后保存，不用自述或旧草稿补造历史。复核保留有据的本人认领，普通手速/角色玩笑不自动扩大为精确排名，明确排名、其他人行为和对象/表情仍核实。
- 新增5项回归覆盖同轮实际回执、操作后断线与数据库/会话重建、旧回执查询及分页/群隔离、失败与戳一戳备用接口、两阶段原始资料与来源缓存失效。最终`bun tsc --noEmit`通过；`bun run chat:test --timeout 60000`：351 pass、2 skip、0 fail、2800断言、21个文件、45.30秒，输出`tmp/qq-interaction-chat-regression-final.log`。两个既有可选证书/本地Broker测试未运行，不计实测通过。
- 生产库仅以只读连接序列化至内存副本，连续执行两次新迁移成功；既有聊天、长期记忆、人设版本、轮次数量均未变化，新互动表为空，不从历史模型文字制造操作记录。没有修改生产数据库、重启生产bot或向真实QQ群发送测试内容；完整代码需重启bot生效。
- 首轮真实模型7例对照在`tmp/chat-eval-1794563683312-4IWMEj/report.json`：本人普通认领仍被过度解读成排名；戳一戳夹具的操作时间又晚于“刚才”的追问，因而被合理拒绝。随后只收窄普通指代/玩笑的排名推断，并修正独立复核夹具的事件顺序，不把首轮算作通过。
- 最终`bun run scripts/chat/eval-chat.ts --live --sandbox --case=review-reaction-ownership,review-reaction-local-uncertainty,review-reaction-wrong-target,review-reaction-wrong-emoji,review-reaction-invented-order,review-reaction-false-denial,review-poke-ownership --review=on --timeout-ms=240000 --label=qq-interaction-review-final-20261113`完成7例，真实来源简报与独立Codex最终裁决全部符合预期。原句“汪，是我点的，狗手速比较快”、局部不确定表述及戳一戳认领通过；对象错误、表情错误、明确编造排名/他人跟随、否认已有操作四例拒绝。报告`tmp/chat-eval-1794563983828-yKuG19/report.json`，提示词哈希全程一致。使用合成宿主回执、内存库与QQ替身，只验证这些复核语义边界，不代表所有聊天质量或所有误拦均已消除。
- 后续用户明确授权重启，18:13:41–18:13:43（北京时间）通过现有隐藏管理员维护流程只重启`coc-bot`，主PID1443512→853208。停服前确认无当前活动轮次/后台任务，停服后序列化备份并校验；HTTP200、NapCat重新连接Doge、4群聊天与Worker边界探测均就绪。新`chat_interaction_receipts`及`chat_delivery_receipts`已初始化，生产库`quick_check=ok`；未手动重置会话，既有聊天、记忆、人设版本、便笺和成员内容哈希一致，记忆服务/QQ/用户Worker Broker未重启。报告与备份位于忽略目录`tmp/qq-interaction-restart-20261113/`，未向真实QQ群注入验收消息。

### 宿主Broker资源回收与内容传输，2026-11-13

- 操作者报告整机反复冻结。11月12日只读测量发现常驻Broker PID163260已运行六天，私有内存约18.62GiB、约12.8万个句柄；Windows另有RADAR_PRE_LEAK预警。操作者允许重启并要求优化正常内容处理，重启后PID1247252私有内存约341MiB、229个句柄，系统提交占比降至57%。这证明释放了积累资源，不能单独证明该进程是整机冻结的唯一原因，也未完成多日负载验证。
- `WorkerProcess.ts`统一序列化并等待stdin写入，限制排队数据；取消、超时、输出错误、关停回收stdin和两条读取器，未退出进程3秒后结束。Broker为HTTP取消及所有helper接入回收，限制短任务并发，对慢WebSocket暂停输出读取。UTF-8跨块解码保持中文/emoji，完整保留合法长文本/图片预算；损坏/过载明确失败，不伪造成功。不修改人格、长期记忆、提示词、模型路线或生产QQ群内容。
- `bun tsc --noEmit`通过；`bun run chat:test --timeout 60000`：346 pass、2 skip、0 fail、2759断言、21个文件，51.28秒。包含9项新增生命周期测试及现有长文本、图片、真实loopback传输、异常/取消、预览生命周期回归。两个既有可选本地沙盒/证书测试仍跳过，不能计为实测通过。完整输出保存在本次系统诊断工作目录的`chat-regression.log`，未提交运行产物。
- 新测试连续启动100个真实本机Bun子进程，逐次接收输入、完整读stdout/stderr并退出，11.05秒完成；强制GC后的Windows句柄335→336，私有内存790,966,272→778,698,752字节。测试使用隔离子进程和loopback/QQ替身，没有向真实群发送测试内容，不能代替真实模型语义质量或多日稳定性验收。
- 补测在最终强制GC之前测量资源，`worker-lifecycle.test.ts`：9 pass、0 fail、458断言、12.08秒；100个真实helper前/未主动GC/最终GC的句柄均为254，私有内存分别434,905,088 / 435,052,544 / 430,419,968字节，未主动GC时仅增加147,456字节。修复已通过原启动脚本加载至生产用户Broker，PID1523840；沙盒探测通过，`/health`回报helper/连接/短任务均为0、无遗留操作，私有内存约398MiB、236句柄；`coc-bot`及`coc-bot-memory`保持Running。未更改系统Bun版本，未重启整机。

### 群聊表达减少自证与汇报，2026-11-12

- 只读核对18:11实际回复，定位到存活确认、补答宣告、逐条核查与诚实自证连成汇报的问题。调整常驻bootstrap、短轮次提醒、conversation/runtime细则及独立复核：直接围绕事情接话，未知落在具体结论处，事实修复不强加免责声明模板；明确询问过程、状态或报告格式仍按请求处理。不使用禁词、关键词分类、固定开场或强制玩笑，不改生产人格、历史与记忆。
- 最终`bun tsc --noEmit`通过；`bun test ./scripts/chat/prompt-loading.test.ts`：10 pass、0 fail、79断言。四个现用群的实际配置只读预检，常驻文本12,014–12,040/12,288 bytes，短提醒1,856/2,048，复核11,828/12,288，各按需模块均在8KiB内。新规则按既有合同在下一轮准备时读取，不需要为本次Markdown调整重启。
- `bun run chat:test`首轮324 pass、2 skip、5 fail、1 error：四项本地子进程/连接在默认5秒期限失败，并伴随一次连接重置；隧道生命周期另触发自身固定10秒等待。扩大测试期限后`bun run chat:test --timeout 60000`为336 pass、2 skip、1 fail、2298断言；仅隧道生命周期的`lifecycle timeout`仍失败，该测试只启动临时子进程、不读取聊天提示词，未扩展本次修改范围去改它。日志`tmp/chat-style-20261112-tests{,-retry}.log`，不能称全量回归通过。
- 首轮真实模型三例对照保留在`tmp/chat-eval-1794479717660-G34ws1/report.json`：虽然完成模拟交付，催答回复仍以“没算没，来了”开场，人工不将复核PASS当作表达达标，因此进一步收紧常驻与轮次提示。义卖场景原句还可能被理解为没有折扣/退款，现改为明确未记录是否发生。并行SWE复核对照在这次修订后由提示词哈希检查拒绝，整次不计通过；生产复核配置未变。
- 最终`bun run scripts/chat/eval-chat.ts --live --sandbox --case=conversation-result-after-tease,conversation-uncertainty-plain,conversation-requested-report --review=on --timeout-ms=240000 --label=chat-style-final-20261112`完成三例，分别71.5/78.0/50.1秒，每例一次模拟交付、无轮次错误，使用真实SWE2作者和独立Codex裁决，提示词哈希全程一致。报告`tmp/chat-eval-1794480072652-VHHRKl/report.json`：催答答复直接说明账目缺项、按标价计算与实际利润的区别；积分问答先说看不出来，不再作能力或诚实声明；明确的报告请求保留三项结构。催答仍有一句“没算没，是这账缺项”的轻接，积分答复也有可再精简的余地，不能据此保证每轮都自然或事实复核绝对可靠。所有资料为合成、数据库为内存库、QQ为替身，未向真实群发测试消息。

### 群聊复核存储资源耗尽恢复，2026-11-11

- 17:42、17:45 的实际 OneBot `at` 消息均正常入库；17:45 回复草稿三次在最终 Codex 复核的 ACP initialize 阶段失败。隔离启动探针捕获 FUSE 存储服务启动失败，systemd journal 明确记录 `Failed to spawn executor: Resource temporarily unavailable`；`coc-storage.slice` 实测 `TasksCurrent=1024`、`TasksMax=1024`，磁盘尚余 671GiB。7897 代理此时已正常监听，无鉴权 Codex 连通性请求返回 HTTP401，区别于当天早晨的代理端口故障。
- 仅对超过一小时未更新、无活跃 runner 锁的挂载维护：校验工作区路径及 UUID，同时持有 runner/storage 两把锁，使用既有正常卸载接口，不强制卸载、不删除持久文件。先卸载 59 个旧测试挂载，tasks 降到 617；再卸载 87 个闲置挂载，降到 36/1024，两个活跃 runner 保留。
- 维护前同一生产群号的全新隔离工作区可重现 initialize 退出；维护后通过生产 Broker、相同群号、独立临时工作区的真实 Codex 请求成功返回 `OK`，HTTP200、11.971 秒。此探针不读写生产聊天库、不绑定 QQ 工具、不发送群消息；没有重启 bot/Broker 或改动代理配置。
- 生产群在 17:56 结束既有 30 分钟退避后自动重试，17:58:33、18:00:24 两次 Codex 最终裁决正常完成（19.385/22.007 秒），初始化故障解除。积压的截图解释被要求删除未经截图或外部来源证明的玩法解释，同时新群消息触发上下文重新核对；截至 18:00 仍在返修，没有新的文字发送记录，不能把复核通道恢复表述为已经完成 QQ 文字交付。17:45 纯 `@` 的另一群曾因三次复核启动失败只贴 doge 表情并自主结清待发记录，不属于文字发送成功。

### Keeper分线NPC接续与原档审读，2026-11-11

- 最终`bun tsc --noEmit`通过；`bun run keeper:test --timeout 60000`：327 pass、0 fail、1982断言、30文件、12.79秒，日志`tmp/keeper-20261111-profile-limit-final-{tsc,tests}.log`。此前NPC接续阶段325/1953、结构反馈阶段326/1966均保留；定向首轮26通过/1失败抓出world未预载脱离原件，修复后验证实际注册ID。此前318项移动/部分媒体回归及失败记录见[11月8日研究](research/keeper-movement-media-2026-11-08.md)。
- 普通交锋不再要求全员失能或同场才原子调度当前NPC，仍在PC/待定防御停止。新增实际个人撤离提交后的单一宿主队列、NPC移动付费、分线私信/失能者知觉阻断。真实首次目击可先做有受众的观察/SAN事务，不耗NPC动作；重放沿用原骰，禁止重复遭遇、免费世界行为、空转和攻击声明后的SAN失能死锁。这些是机械证明，叙事语义仍须真实独立审查。
- 三局11月8日原进程均已结束且运行期间实现哈希不变：阿姨家I累计53次PC提交后全员死亡；苏珊G45次，个人撤离位置已生效，下一次搀扶输入因反抗/材质等问题拒稿；多蒂G50次后Worker启动超时。各最终事件/快照/HP/SAN/游戏时间/随机账本不变量无错，不能推导为完整模组或真人体验通过。
- 阿姨家三次死亡分别在版本13/60/65；核对同位置、零HP无护甲、剩余AP/攻击与真实动机，致死处置引用已校验七版第98页。最后陈墨真实对抗11/30对89/27失败受5伤害；敌人下一轮两步接近再用未用啃咬处置，未额外编骰。53输入仅章节约60游戏秒/11轮，含规则澄清；不为64目标复活。
- 最新恢复仍受外部通道影响：11月11日本地代理7897未监听，Windows curl无鉴权连通性检查返回exit7/HTTP000，未进入TLS；多蒂A保留原待审稿，零新提交。苏珊A五次候选因JSON层级等错误失败、零新提交；发现误设reckless后请求边界检查点，期间没有产生新玩家行动，之后必须沿用mixed。现提供合法结构示例、effects准确字段路径及宿主自动接续说明，不自动挪动或执行错误字段；新回归先拒错位效果，再返修、独立批准、执行及原回执重放。该回归首次夹具漏掉必填ignoreArmor，被严格规则拒绝，补齐夹具后全量通过，失败日志保留。
- 逐笔致死审读发现：追逐临时两人combat在唯一PC死后变null，可能丢失新增档案计数。先复现7通过/1失败，再让规则回执独立保存attacksUsed、chase同步；execute及致死finish均验证耗掉的爪击不能对下一目标重复使用，拒绝不取新骰、状态不变，未用啃咬仍合法。定向17通过/105断言；最后327项全量通过。三次原死亡未触发重复档案，旧结果/伤势不倒改。[研究、原始失败与完整限制](research/keeper-npc-continuation-2026-11-11.md)。

### @交付真实模型隔离复测，2026-11-09

- 运行`bun run scripts/chat/smoke-mention.ts --live --source-group=<原群号> --max-calls=18 --timeout-ms=240000`。只读复制原群工作区的管理员核心、账号角色及准则，不复制真实群聊或记忆；内存主库、独立临时Broker/Worker、实际OneBot `at`段经`ChatManager.observeGroupMessage`自动调度。作者SWE-2 medium，正常来源简报及独立Codex `gpt-6.1-sol`裁决，QQ始终为发送替身。
- 首次@“一公里是多少米”发出“1000米”（55.2秒）；同一原生会话再次@“两小时是多少分钟”发出“120分钟”（83.5秒）；新群先发原创蓝色圆形PNG再@提问，实际附图后发出“一个蓝色的圆形，白底。”（47.9秒）。人工核对三条答案均正确；各轮`trigger=mention`、`sent=1`，分别2/1/2次工具调用，均只有一条持久成功回执且当轮Codex复核通过，没有重复或只停在内部文本。
- 两个聊天原生会话的常驻规则均完整注入11,919 bytes，未截断，模块来源审计有效，主代码与提示词哈希未变。按ACP prompt及宿主Codex裁决入口计12/18次，服务商内部重试/工具迭代不另计。成功原件：`tmp/chat-mention-live-SWCdlo/report.json`、`tmp/chat-mention-20261109-live-b.log`；耗时包含实际启动、生成、独立复核与回收，不宣称秒回或长期稳定性。
- 首次验收脚本试跑先启动manager再重复检查tasks启动，撞上异步就绪检查，尚未调用模型（0次）；保留`tmp/chat-mention-live-opkYAX/report.json`。改为先等待同一隔离任务探测完成后启动manager，再执行上述真实复测，未改生产链路或跳过复核。新增脚本后`bun tsc --noEmit`通过；此前337通过/2跳过的聊天回归结果见下一条，未在本条冒称重新跑过全量。
- 未重启生产、修改生产数据库或向真实QQ发测试消息；这次证明真实模型与本地QQ替身之间的@交付链路，不证明真实NapCat/QQ网络已实测。脚本入口及范围已补入入门与仓库布局文档；路线图不变。

### @后答案只停在内部文本，2026-11-09

- 只读核对18:47:31的直接提问与18:49:29的轮次结束：`trigger=mention stop=end_turn sent=0 tools=0`。主库保留了437字符内部答案；隔离Worker原生会话中本群MCP目录和完整AGENTS规则均存在，该会话未发现或调用工具。此例停在工具交付前，没有QQ发送尝试或成功回执。
- 补清bootstrap、turn与delivery中的交付说明：普通ACP文本不自动转发，决定回复需发现本群工具并用`send_message`或实际媒体工具取得真实回执。沿用模型判断是否参与，不解析答案自动外发。四个群现有工作区配置只读预检11,891–11,917 bytes，均低于12,288；短提醒1,662/2,048 bytes。
- `bun tsc --noEmit`通过。首次`bun run chat:test`为336 pass、2 skip、1 fail、1 error：本地Bridge/Broker大图测试超过默认5秒，取消后出现ECONNRESET；该测试单独原参数复跑1 pass、0 fail（313ms）。随后完整原命令复跑337 pass、2 skip、0 fail、2,302断言、20文件、33.39秒，见`tmp/chat-delivery-20261109-retest.log`；没有修改测试或放宽期限。
- 提示词修改阶段未重启生产、改生产数据库或补发历史答案，尚未做真实模型/QQ交付复测；后续真实模型隔离实测见上条记录。Markdown按现有轮次机制重新读取，机械回归不证明模型已不再漏调工具；该阶段没有新增脚本或入门操作。

### Keeper等待可靠性与跨剧本压力续跑，2026-11-08

- 最终`bun tsc --noEmit`通过；`bun run keeper:test`：306 pass、0 fail、1786断言、30文件、9.66秒，`tmp/keeper-20261108-final-{tsc,tests}.log`。覆盖短证据引用/具体返修、独立备用及Codex high等待复核、NPC按游戏时间再生、属性上限反馈、历史回执职责、有限JSON封装修复、追逐攻击额度澄清、ACP可重试错误/部分稿/取消/截止和对抗等级显示。失败日志未删。
- 分钟等待C注入可选主通道故障，真实备用+独立复核送出3句并全部撤回；D正常Flash送2句，第三稿越界被拒后hold；源库、世界和正式历史未变。E完整主回合30.157秒，取消尚未发送的可选候选；1秒触发仅是竞争测试，不混作60秒节拍。此前B“空椅子无来源”的人工误判已撤销，全部引用共同支持该句。[原件与审读纠正](research/keeper-reliability-pressure-2026-11-08.md)。
- 苏珊重新核对完整原文与官方旧版转换，备团C通过；孩子护甲0及6秒轮长/12秒再生为隔离局骰前声明的适配，不能冒称原值。[脱敏备团](research/experiments/keeper-susan-preparation-2026-11-08-c.json)。
- 多蒂、苏珊各累计40次PC提交，阿姨家在昨日40的原重伤档上续到46；包含真实伤害、死亡保留、分线、有限观察和不送解法。分别仍为街区调查、泳池第6战斗轮、持续咬住追逐，非三局完整模组或40完整轮。原包/继承事件/回执/骰子逐条未改，版本/全局时间/数值检查无错误；不由此宣称情绪与叙事质量全面通过。[逐批证据](research/experiments/keeper-pressure-2026-11-08.json)。
- 阿姨家HP澄清的回执合同冲突已在原输入恢复成功；下一次挣脱因攻击次数用尽反复修订，现已提供共同预算及无变化澄清合同。真实复核仍受代理TLS/502故障阻断，延长64目标未完成；没有降低来源标准、TLS校验或跳过复核。修复了收到willRetry=true就杀死CLI的中断问题，正常重试后仍不可用。当前候选与原骰持久保留，等待通道恢复。未重启生产、发送真实QQ消息或提交git。

### Keeper质量优先与等待呈现，2026-11-07

- 连续分钟专项J换用苏珊长局，316.662秒内三个槽位均未发送：两次团队配置加载超时、一次候选引用不在读者材料中而被拒；原始检查点与世界/正式历史未变。此项明确记为失败，未完成对抗题，未把它与H/I的成功样本合并成稳定多分钟通过。[J原件索引](research/experiments/keeper-quality-waiting-2026-11-07-j.json)。

- 默认完整high作者/独立复核；SWE主调用10分钟、Codex沿用共享5分钟上限、整轮30分钟，去掉额外90秒截断与拒稿强制换备用。6次来源读取与5次候选修订分别计预算，旧小上下文防御仅显式启用；持久原骰/批准稿恢复不变。
- 独立Flash生成及全新会话复核，约每分钟尝试静态已知场景片段；不把现实等待当游戏时间。原始桌外交付与未决玩家正文不传入提示模型，分线私发，独立审计/outbox，暂停/结束/正式完成取消，在途发送收束后撤回确认提示；私线失败不转群、未知回执不盲目重发。初次Broker拒绝、旧动作续写、复核代答偏向、30秒超时及重复换述均保留原件，按问题修正。
- 最终类型检查通过，Keeper287 pass、0 fail、1654断言、29文件（`tmp/keeper-quality-waiting-final4-{tsc,tests}.log`；测试48.93秒）。相关精确文件139 pass、0 fail、1079断言，`tmp/keeper-waiting-broker-focused.log`。初次Bun无`./`过滤器误扫tmp旧副本缺模块，以及早期预算测试未定义变量均未记为通过，修正后重跑；未宣称聊天全量通过。
- 真实Flash已在道路和精神病院场景送出并撤回，60秒生产节拍与缩短间隔的竞争测试分开记录；实际SWE2 high+Codex high主回合保持完整审查，备用发生时按实际模型记账，原始检查点逐次哈希未变。全部隔离库/QQ替身，未发送真实QQ消息或重启生产。[设计、来源、逐次失败与验证](research/keeper-quality-waiting-2026-11-07.md)。


### 聊天重复发送与投递回执修复，2026-11-07

- 只读对照当天服务日志与QQ历史，确认06:01被报告未发出的回复实际已投递，06:03又被重发；未发送真实QQ测试消息，也未改生产绑定或重启运行实例。修复无有效回执即断言未发送的问题：在发送起点之后按本账号、本群、完整协议内容及引用做有界历史补查，唯一回执才恢复成功，多匹配/旧消息/已消费回执/媒体不猜；无法确认时明确投递结果不明，禁止据此盲目重发。
- 新增OneBot消息身份与聊天队列的重放去重、MCP同一未完成RPC的合并、字符串消息号校验及跨轮持久成功回执。机械回归覆盖API业务失败/HTTP错误后晚投递且只发送一次、补查来源隔离与反例、并发重传、成功后断线且聊天观察未入库、未完成请求续接，以及明确要求重说仍可正常发送；文字/图片/音频成功回执共享同一链路。脚本模型/QQ替身验证状态与副作用，不据此宣称所有语义复述已消除。
- 最终代码专项10 pass、0 fail、72断言（`tmp/chat-repeat-regression-tests.log`）；`bun tsc --noEmit`通过，`bun run keeper:test --timeout 60000`为218 pass、0 fail、1034断言、22文件、13.89秒（`tmp/chat-repeat-keeper-tests.log`）。最终聊天全量复测334 pass、3 fail、2 skip（`tmp/chat-repeat-tests.log`）；3项单独复测中视频刷新与语音/文件回执两项通过，隧道租约用例仍在等待子进程启动记录时10秒超时（`tmp/chat-repeat-targeted-recheck.log`）。这项残留失败未被跳过、放宽生产期限或记为通过，本次未改该隧道路径。
- `bun tsc --noEmit`通过。首次完整聊天回归337 pass、0 fail、2 skip；随后并行复测发生多项文件/视频/规则测试默认5秒超时，原始记录保留于`tmp/chat-repeat-tests-contention.log`和`tmp/chat-repeat-keeper-tests-contention.log`，不计为通过。沙盒首次还出现Bun当前目录不可读及`undefined\\temp`临时目录故障，保留于`tmp/chat-repeat-focused-tests.log`；正式验证改用正常运行环境。

### Keeper持续世界、压力与CLI性能，2026-11-07

- 本轮最终`bun run keeper:test --timeout 60000`：269 pass、0 fail、1505断言、28文件、7.51秒；`bun tsc --noEmit`通过，`tmp/keeper-iteration-final-{tests,tsc}.log`。最后一项回归先证明保持咬住者可借默认反击爪伤的遗漏（8 pass/1 fail），再在取骰前拒绝，普通交锋/追逐均保留闪避和松口后反击；红/绿日志分别`tmp/keeper-bite-counter-red.log`与`tmp/keeper-bite-counter-final-{full,tsc}.log`。K实际选择合法闪避，该机械保护在K结束后补入，未改K原报告或伤势。
- 新道路E→K累计40次PC输入真实提交；K新增11次PC和1次NPC事务，0错误/预检拒绝/中途实现变更。本批p50 19.710秒、p95/最大62.830秒、9/12≤30秒；累计含旧失败49计时事务p50 31.086秒、p95 97.456秒、最大109.839秒。3次真实小路径内部耗时7.288/16.723/17.469秒，不当作稳定尾延迟通过。终态一死、6HP仍被咬、1HP重伤偏执，未结团；自主照明引发逐人SAN、持物救援实际失败、远处死讯未自动成为角色知识。[K原件与只读审计](research/experiments/keeper-road-chase-2026-11-07-k.json)确认事件版本0..47连续、快照/最后事件一致、原5骰与批准稿不变、身体始终位置5、世界时钟无差、原模组包未改。40输入仅第7轮/36秒，非完整模组或真人体验验收；分类重复和分钟级长尾仍保留为不足。

- J新增5次PC与1次NPC事务、累计29次后检查点保存，0错误/预检拒绝/实现变更；本批p50 17.627秒、最大77.649秒。两条真实小路径内部事务16.723/17.469秒；另一条将局部侧身误判跨地点而回完整KP的等待全部保留，[原件](research/experiments/keeper-road-chase-2026-11-07-j.json)。澄清追逐地点粒度和局部防御步法，不保证安全、不忽略真正额外行动；最终`bun run keeper:test --timeout 60000`：268 pass、0 fail、1495断言、28文件、7.56秒，`bun tsc --noEmit`通过，`tmp/keeper-chase-footwork-final-{full,tsc}.log`。首次括号语法错误与被终止的异常测试不计通过，失败日志保留；K在通过后另存续跑。

- 已批准追逐队列的快速防御新增8项：`bun run keeper:test --timeout 60000`为268 pass、0 fail、1491断言、28文件、6.77秒；`bun tsc --noEmit`通过，`tmp/keeper-chase-response-final-b-{full,tsc}.log`。覆盖小上下文2调用、精确后缀/原批准出处、语义状态变化失效、创意/临时武器委托、审查中断保存后单次重审、拒绝后完整审查、原骰重放和不赠新轮动作。显式测试清单已包含新文件；初次真实探针脚本误读不存在的KeeperTurn.trace导致类型失败，改读持久轨迹列后通过，失败未覆盖。
- 真实持物探针在道路I的独立副本执行一条明确操作者PC动作：模型先登记实际手电为small-club/1d6+DB，再以“手电筒”执行攻击，未替换徒手；实际攻击63/25失败，NPC反击15/30成功，PC受8伤害。原检查点DB哈希前后相同，无QQ交付。响应55.099秒（包括主模型25秒超时与备用20.292秒、审查7.776秒），含清理总56.293秒；不是盲测/自发玩家或提速证明，[脱敏证据](research/experiments/keeper-weapon-probe-2026-11-07-a.json)。
- 道路E→I累计24次真实PC提交，I新增7次PC和1次NPC事务，无错误/预检拒绝/中途实现变更；本批8计时事务p50 33.176秒、最大106.258秒，累计含故障31事务p50 40.758秒、最大109.839秒。林远实际死亡后另外两人自选继续逃跑，尚在第5轮/位置13，未按行动目标自动结团；文本/重复完整防御路径仍有不足，[I调用分解与状态](research/experiments/keeper-road-chase-2026-11-07-i.json)。

- 前方路线延伸7项新增回归后259 pass、0 fail、1357断言、27文件、52.37秒，类型检查通过，`tmp/keeper-chase-route-{full,tsc}.log`；H真实提交10→20扩图，保留尸体位置、追兵/AP及全部旧伤势。H累计17次PC提交后，第18次被宿主虚构“骰子延误”的后缀反复挡住，0新骰/回执/批准计划，本批最大109.839秒，[H原件](research/experiments/keeper-road-chase-2026-11-07-h.json)。去掉反事实公开说明，并保存越障失败后不能继续队列的合法前缀，最终`bun run keeper:test --timeout 60000`：260 pass、0 fail、1382断言、27文件、5.23秒；`bun tsc --noEmit`通过，`tmp/keeper-chase-continuation-{full,tsc}.log`。第一步非法、角色权限和真正动作费用仍严格校验，I另存续跑。
- G恢复F同一批准方案和5个原骰成功，逐项比较及SHA一致；新增宿主事务实际导致林远死亡，其余两人自选继续逃跑。累计15次提交，本批p50 29.181秒、p95/最大92.725秒；最后因缺少前路延伸失败，无新骰/回执，[G原件](research/experiments/keeper-road-chase-2026-11-07-g.json)。登记长度实际为10，脱敏稿曾误写独立D局的12，现纠正并保留旧脱敏副本，原报告和哈希不变。

- 追逐宿主NPC接管最终`bun run keeper:test --timeout 60000`：252 pass、0 fail、1314断言、26文件、11.25秒；`bun tsc --noEmit`通过，`tmp/keeper-chase-world-full.log`/`tmp/keeper-chase-world-tsc.log`。新增7项覆盖NPC自动先攻/停止于玩家、防伪与禁止代PC、真实位置/队列原子持久、全员失能不删追逐、医疗/苏醒及真实死亡结束，和合法防御先提交再接管未决NPC。此前F实际在已审核防御取骰后因接续不完整被错误拒绝：5个随机结果、1准备回执保留，0新增提交，43.530秒；[原始失败](research/experiments/keeper-road-chase-2026-11-07-f.json)。G使用同一批准计划和原随机结果恢复，不重掷、不改目标。
- 近战hit/avoided/counter叙述分支3项新增检查，245 pass、0 fail、1271断言、25文件、5.04秒，类型检查通过。按对抗胜负而非掉HP选支，旧default兼容，枪械/缺支误用拒绝，无骰后模型调用；`tmp/keeper-defense-narration-full.log`/`tmp/keeper-defense-narration-tsc.log`。全新道路E10次提交后检查点保存、p50 36.904秒/p95 92.099秒，4份防御已实际接续NPC，但预测正文的返修促成此修正；[E原件](research/experiments/keeper-road-chase-2026-11-07-e.json)。

- 道路D累计24次真实提交，本次17个计时输入p50 17.305秒、p95/最大57.710秒，14次≤30秒；包括旧A/B/C故障的累计最大248.766秒仍保留。自由救援/实际急救失败/玩家自选35与14幸运/再次濒死均发生，终态1/11/2HP；但重复意图交互及末次harm未更新咬住计数仍不合格，[完整证据](research/experiments/keeper-road-chase-2026-11-07-d.json)。补chase_defend同轮NPC冻结接续、持续咬伤专用成本/次数与通用harm禁用、失能者专用后果后，最终`bun run keeper:test --timeout 60000`：242 pass、0 fail、1243断言、25文件、5.47秒；`bun tsc --noEmit`通过，`tmp/keeper-chase-following-final-tests.log`/`tmp/keeper-chase-following-final-tsc.log`。新8项测试包括接续/资格跳过/下一PC/新轮次/来源角色与读者限制、回执重放、咬住次数、执行成本及空正文无损归一。初次helper调用被Bun TS的declare语法擦除、后续旧错误文案子串失败均保留原日志，未放宽生产验证。

- 道路C的同一止血输入耗248.766秒仍未提交，无新骰/回执：宿主不许放物准备、失败分支也不能执行，且宿主提示错误列出push，形成复核与执行合同冲突，[原件](research/experiments/keeper-road-chase-2026-11-07-c.json)。补仅本人直接持物放到当前现场的有限world准备，并修主/旧协议的治疗失败提示；最终`bun run keeper:test --timeout 60000`为234 pass、0 fail、1193断言、24文件、4.80秒，`bun tsc --noEmit`通过，`tmp/keeper-chase-placement-tests.log`/`tmp/keeper-chase-placement-tsc.log`。新增两项验证真实放物在急救成败前统一发生、失败库存/世界事件一致、只有合法选项，以及他人物品/远处/取物/环境改动在骰前拒绝。

- 道路B已实际恢复折返与托住，但下一次原地止血因追逐急救禁令失败；累计7次提交，B本次3个计时输入p50 112.140秒、最大116.788秒，[原件与边界](research/experiments/keeper-road-chase-2026-11-07-b.json)。接入本人步行DEX的同位置急救后，最终`bun run keeper:test --timeout 60000`为232 pass、0 fail、1170断言、24文件、14.67秒，`bun tsc --noEmit`通过，日志`tmp/keeper-chase-medical-final-tests.log`、`tmp/keeper-chase-medical-final-tsc.log`。5个新回归覆盖先治疗再轮末CON、后续先攻、失败窗口/费用/真实死亡、即时幸运不重掷、位置/手部占用/载具/防御限制。最初3pass/2fail揭示接受失败的成本遗漏与内部入口未封，修正后通过，失败日志保留。

- 道路A在第6次“折返救援”输入失败，5次已提交，p50 26.049秒、p95/最大99.895秒；失败0新骰/回执，原0HP濒死不改，[实际负例](research/experiments/keeper-road-chase-2026-11-07-a.json)。核对原书后补双向步行、同位置实际失能同伴的基础托住/拖行/放下、先付费再抵达、持续医疗期限与固定敌人编号；成本明确为独立审核的KP估价，不冒称官方统一数值。最终`bun run keeper:test --timeout 60000`：227 pass、0 fail、1109断言、23文件、31.92秒，`bun tsc --noEmit`通过，`tmp/keeper-chase-rescue-final-tests.log`/`tmp/keeper-chase-rescue-final-tsc.log`。新增9项定向回归不替代真实模型恢复。

- 临时武器与多次防御修正后：`bun tsc --noEmit`通过；`bun run keeper:test --timeout 60000`为218 pass、0 fail、1034断言、22文件、15.71秒，日志`tmp/keeper-chase-preflight-tests.log`、`tmp/keeper-chase-preflight-tsc.log`。覆盖真实物件骰前分类/1D6实际伤害与DB、公开结果/私人分类、持久档案与重放、掉落/转交/事后改档案拒绝、多攻击防御额度/免疫、枪械排除、奖惩合并、旧遭遇骰流边界和追逐共享计数。并行行程上下文与提交共用资格判断，不删原记录。先前217/1的失败替身将80交给0–9骰，修复替身后通过；生产随机范围校验未放宽，原日志保留。
- 新突破H→I累计40次真实行动，无实现中途变更或预检拒绝；I新增27次，p50 38.651秒、p95 85.585秒、最大111.918秒。终态11HP清醒、0HP昏迷、2HP重伤昏迷，没有死亡或结局。实读发现道具击打改成徒手、寡不敌众未自动生效，旧局不算规则忠实/高难度通过，推动上述修正；[脱敏状态与负例](research/experiments/keeper-aunt-breach-2026-11-07-i.json)。旧骰不补算。

- 失能E在原事务/伤势上恢复成功：累计3个宿主世界事务，新增2个，三人真实死亡后由宿主结束；0个玩家RP行动，不冒充8行动长跑或从健康打到团灭。固定规则原件支持、具体方法与NPC动机均经独立复核，攻击档案次数照常消耗。E两次事务26.057秒和88.855秒；含旧故障累计6个计时输入p50 88.855秒、p95/最大135.583秒，仍不达低延迟。D的CLI初始化超时、A的隔离检查和B的检索失败均保留；[脱敏状态、实际回执与边界](research/experiments/keeper-aftermath-outcome-2026-11-07-e.json)。

- 核心规则依据补充：`bun tsc --noEmit`通过；`bun run keeper:test --timeout 60000`为205 pass、0 fail、953断言、20文件、31.64秒，日志`tmp/keeper-grounding-restored-tests.log`、`tmp/keeper-grounding-restored-tsc.log`。新增固定原件哈希、完整段落、不越界及篡改拒绝。失能B真实将5HP昏迷者打到0HP濒死，下一事务因检索未找到直接致死依据被拒，原伤势保留。现对已支持的零HP合同附核验原段落，不靠反复长句搜索或删审查；通用词法检索仍不能保证相关性。
- 新代码首次误覆盖既有`rule-evidence.ts`备团导出，类型检查及测试启动失败（3 pass、19 fail/19 errors），真实C进程在import时退出、未调用模型；失败日志`tmp/keeper-critical-evidence-tests.log`、`tmp/keeper-aunt-aftermath-20261107-c.console.log`保留。原备团来源ID、文案从S审核存档逐字恢复，检查通过后才启动D恢复。没有重写B伤势、骰子或失败报告。

- 追逐速度筛选/主动留下与故障统计补充：`bun tsc --noEmit`通过；`bun run keeper:test --timeout 60000`为204 pass、0 fail、949断言、20文件、7.09秒，日志`tmp/keeper-world-transport-tests.log`、`tmp/keeper-world-transport-tsc.log`。慢速追兵先退出再计算位置/DEX/行动点；快者可明确留下，乘客与驾驶者同进退。沙盒检查在首次模型attempt之前失败也计入主持等待，不能伪装成毫秒级预检拒绝；[来源与范围](research/keeper-chase-followup-2026-11-07.md)。
- 新突破H在13次真实提交后由检查点安全保存：p50 51.100秒、p95/最大105.834秒，纯防御曾为11.769秒，仍不达稳定可玩。正文default保证持续交锋与可能反击昏迷冲突，复核多次拦截，保存后加强作者示例，原报告不改；[完整分段与限制](research/experiments/keeper-aunt-breach-2026-11-07-h.json)。独立失能探针A在共有沙盒隔离检查超时，0真实骰/0回执/世界版本0；[失败原件与统计纠正](research/experiments/keeper-aftermath-transport-2026-11-07-a.json)。

- 同场失能后续新增9项：`bun run keeper:test --timeout 60000`为200 pass、0 fail、939断言、20文件、38.09秒，日志`tmp/keeper-aftermath-final-tests.log`；`bun tsc --noEmit`修正测试档案缺少名称后通过，`tmp/keeper-aftermath-final-tsc-b.log`。覆盖原子后续队列/故障重放、8次有界交付、输入防伪、不得代PC行动/知情/结团、濒死真实死亡写回、昏厥到期恢复正确先攻、零HP致死处置攻击次数/弹药/护甲/距离/来源，以及普通零HP小伤不伪造死亡。最初发现的“检定宣告死亡但状态漏应用”和类型失败原件保留。
- 多蒂晚入屋A→D累计32次玩家行动真实提交；D本次26个计时输入p50 32.753秒、p95 75.601秒、最大106.083秒，含修复。累计34个计时输入p50 35.354秒、p95 106.083秒、最大141.125秒；[脱敏状态与逐段质量发现](research/experiments/keeper-dottie-midnight-2026-11-07-d.json)。允许撤退、分线、另约律师，未强制完成；仍未体验午夜核心危险，不能称高难度验收。演练器下一批改为能看到队友公开声明，仍隔离他人私线，避免重复联络被错误归因主持。

- 门口空间合同修正后，`bun tsc --noEmit`通过；`bun run keeper:test --timeout=60000`为191 pass、0 fail、873断言、19文件、10.28秒，日志`tmp/keeper-door-scope-tests.log`。新增移动者退出、原处听者不移动且分别收到正确私线的回归；原有跨场景读者检查继续生效。真实多蒂C的141.125秒返修失败保留，D局已实际恢复该输入。

- 最新类型检查通过；`bun run keeper:test --timeout=60000`为190 pass、0 fail、868断言、19文件、36.22秒，日志`tmp/keeper-midnight-final-tests.log`、`tmp/keeper-midnight-final-tsc.log`。新增近期已读原件复用/跨团隔离、战斗急救先攻/行动费用、失败选择与禁止免费攻击、先稳定再进行整轮濒死检查的回归。原始失败及更早结果继续保留。
- 阿姨家G在原骰原伤势上恢复2次有效输入，累计24次提交后全员失能：5HP重伤昏迷、0HP濒死、0HP濒死，没有确认死亡，也未满足结局。未把它称40行动通过或团灭；[状态和延迟原件](research/experiments/keeper-pressure-outcome-2026-11-07-g.json)。全员失能后的世界继续是明确缺口。

- 演练器反馈/有效行动统计与多蒂阶段预设：类型检查通过；`bun run keeper:test --timeout=60000`为186 pass、0 fail、841断言、19文件，日志`tmp/keeper-feedback-chapter-tests.log`。前一轮默认5秒在2000实体测试出现7.828秒墙钟超时，185 pass/1 fail；失败原件`tmp/keeper-eval-feedback-tests.log`保留。未改生产时间预算。
- 突破F局40次输入中只有22次提交，不能称40行动通过。演练器未回传拒绝反馈，造成重复非法accept；旧中位数被毫秒级拒绝污染。本次实际进入主持的6个输入p50 40.717秒、p95/最大67.028秒；[原件与纠正过程](research/experiments/keeper-evaluation-rejections-2026-11-07-f.json)。修正后按提交行动计目标，保留耗时失败、单列拒绝；来源、伤势和骰子不变。

- 后续快速防御/原文按需读取修正：`bun tsc --noEmit`通过；默认`bun run keeper:test`为184 pass、0 fail、839断言、18文件、15.21秒，日志`tmp/keeper-context-full.log`。定向24项也通过。更早同进程183/1的失败是并发输入测试耗尽其短主持预算；逐文件184项827断言通过的原件保留于`tmp/keeper-sharded-20261107/report.json`，不覆盖失败日志。
- 快速路径覆盖原计划身份/内容核对、同轮与空间限制、复杂意图退回、审查断流缓存候选、重放不调用模型/不重掷及数值私线收件人。实测E局四次小上下文响应约17–30秒，但该批全部8个输入p95仍105.602秒，模拟玩家随后90秒超时。修正徒手误拒与穿刺极难伤害DB计算；[来源及完整指标](research/keeper-rule-audit-2026-11-07.md)。

- `bun tsc --noEmit`通过，`bun run web:build`通过。`bun run keeper:test --timeout=60000`：174 pass、0 fail、764断言、17文件、17.50秒；日志`tmp/keeper-regression-20261107-final.log`。默认5秒的v4/v5/v6分别在不同用例出现墙钟超时，失败原件保留；缴械单例15ms通过，2000实体完整事务单例547ms通过，没有修改生产超时或删断言。
- 精确文件路径的共享聊天回归`bun test ./scripts/chat/codex-client.test.ts ./scripts/chat/prompt-loading.test.ts`：31 pass、234断言、2.08秒，`tmp/keeper-shared-chat-exact.log`。更早完整聊天套件为313 pass、2 skip、6 fail/2 errors，失败涉及大型WebSocket帧、FFmpeg/FFprobe、语音处理和预览生命周期的时限；未把它标为全绿，也未为跑团修改这些无关功能。定向命令必须带`./`，否则Bun会把路径当子串筛选并可能加载`tmp/`里的旧测试副本，见[Bun官方说明](https://bun.com/docs/test/discovery)。
- WSL原生`worker_test.py`在清理缓存原型后15项通过；增加互操作故障回归后，在实际配置的`Ubuntu-26.04`运行17项通过、1.711秒，`tmp/worker-keeper-interop-tests.log`。只在受信任Windows网络适配器缺少WSL解释器注册且互操作服务器仍有效时，经固定`/init`再试相同程序和参数；其他系统错误不重试。原先`errno=8`的CLI断流及修复见[原始诊断与来源](research/keeper-runtime-interop-2026-11-07.md)。
- 世界回归覆盖降雨/门窗/电力因果链、未知值/旧值核对、唯一物件与嵌套归属、NPC占用/条件取消/通行时限、知情与误信、事件归档读取/故障恢复、2000实体上下文和两次模型调用。追逐覆盖步行/载具、延误、越障、捷径、接触攻击与自主防御；伤口/医学/急救/濒死、即时疯狂、多种攻击/爪咬、缴械/压制/挑战、完整轮次计时分别有纯规则测试。它们证明机械边界，不证明叙事质量。
- 新苏珊32个提交行动p50 35.907秒、p95 89.276秒、最大118.166秒；逐段检查仍有细碎空转。旧阿姨家第五夜出现重伤，但漏SAN、时间冻结及单敌长期停留，判体验不通过。三敌突破新局已实际登记三敌并掷三人SAN、产生重伤，随后因WSL互操作故障中断，原报告未覆盖。清理临时编辑备注后的完整档案`keeper-aunt-prepare-20261107-s`独立来源复核通过，1次逻辑调用、52.844秒。最新高压局另行记录，不把续跑或故障探针当完整长跑。
- 模组字段局部投影从32481字符降至16792字符，保留全局真相/期限与9条来源目录；这是字符体积测量，不是token或耗时。原件见[上下文测量](research/experiments/keeper-context-size-2026-11-07.json)。静态缓存键、显式缓存和静态前缀分支未证明收益，已移除运行原型并[归档](research/experiments/keeper-codex-cache-2026-11-07.json)。
- 未重启生产bot，未发送QQ测试、改生产模型绑定、提交运行文件或执行git提交。完整现状、负例与机制限制见[11月7日迭代](keeper/ITERATION-2026-11-07.md)。

### Keeper 跑团重做，2026-11-06

- 同日完成SWE2主用、Codex CLI备用及独立审查接入，取消新团对旧`kp.*` API绑定的依赖。每次模型请求隔离会话；准备与规则参数在掷骰前审查，拒绝不锁参数、不消耗骰子；最终按读者复核通过才原子提交。完整结果见[真实模型演练](keeper/PLAYTEST-2026-11-06.md)和[验证记录](keeper/VALIDATION.md)。
- 最终`bun tsc --noEmit`、`bun run web:build`通过；`bun run keeper:test`：80 pass、0 fail、344断言，5文件，默认超时配置通过。`bun run chat:test --timeout=30000`：327 pass、2 skip、0 fail、2227断言；早先默认5秒的loopback测试超时和连接关闭保留失败日志，没有为此改聊天代码。最终日志分别`tmp/keeper-agents-tests-20261106-final.log`、`tmp/keeper-agents-chat-regression-20261106-retry.log`、`tmp/keeper-agents-web-build-20261106-final.log`。
- 真实备团两稿通过；调查H→I→J修复与恢复链最终14个回合全部提交，双人各自撤离、游戏时间8分钟、`ended/evacuated`。压力A→B完成6行动及接受选择，13分钟、洪水1格；最终全新F复测在骰子前分别修正准备与风险，80/40只产生一次，接受前0分钟、后10分钟，私信显示代价，不泄露抄本或主动列剧情路线。普通NPC表演可发挥，源文线索/运行时观察/对话权威分开。所有旧失败和模型实际备用记录保留。
- 浏览器后续改用独立Chrome：桌面与390×844手机面板、本人私信展开和无横向溢出已实际观察，他人金丝雀不可见；[截图与指标](keeper/qa/README.md)已保存。临时标签与服务均关闭，视口已恢复。

以下为同日初版记录，后续CLI与Chrome结果以上文为准：

- 先保存[来源与学习结论](research/keeper-harness-2026-11-06.md)，再落地[新设计](architecture/keeper-harness.md)。移除旧流水线/上下文/轮数导演，新团走独立工具循环、纯规则、认证读者视图、语义审阅与 SQLite 原子提交/交付记录；旧历史保留，原有聊天改动保留。
- `bun tsc --noEmit`、`bun run web:build` 通过；`bun run keeper:test`：55 pass、0 fail、213 断言。覆盖来源、秘密、真实并发、失败保留骰子、暂停冲突、受限幸运/孤注一掷、基础交锋、图片交付恢复、删房结束、管理员旁路和技能名映射；13 输入原创短团完整功能演练证明流程，不作为模型主持质量结论。日志 `tmp/keeper-final-tests.log`。`bun run chat:test`：327 pass、2 skip、0 fail、2,227 断言，20份测试；两项按原本地沙盒开关跳过，日志 `tmp/keeper-chat-regression-20261106.log`。
- 独立本地 UI/API 替身 HTTP200，自己的事实/私密记录可见，其他玩家金丝雀不可见。内置浏览器创建标签崩溃，单次恢复仍导航超时，未做视觉通过声明。报告 `tmp/keeper-web-qa-20261106.json`。
- 真实模型首请求测试：当前 OpenLimits、登记的百炼与 Ali Coding Plan 都返回401；OpenCode Go返回缺专用会话头，未伪装成编码请求续测。最初 `--turns=0` 评估曾漏查失败开场，已修复并保留原报告，不计为成功。Claude 第二意见同样401。待可用凭据后补真实叙事评估，详见[验证记录](keeper/VALIDATION.md)。
- 本次没有重启生产 bot、发真实 QQ 测试、修改生产模型绑定、覆盖聊天记忆或提交运行产物。

### 移除Codex本地调用次数上限，2026-11-06

- 生产聊天在30/30次后仍能生成草稿，但发送前Codex最终复核被本地次数门禁拒绝，未交付记录39持续退避重试。按运营者要求移除`CodexClient`及最终复核的次数门禁、Worker Broker独立日计数，删除`CHAT_CODEX_DAILY_LIMIT`配置；咨询/生图工具说明和状态不再显示剩余额度。保留串行执行、取消、输入校验、历史/失败审计及完整发送前复核。
- `bun tsc --noEmit`通过；`bun test ./scripts/chat/codex-client.test.ts ./scripts/chat/harness.test.ts`：129 pass、0 fail、1007断言。直接CLI、主服务Bridge、最终复核和真实loopback Broker均覆盖超过旧30次上限仍执行；非法图片、控制面输入预算、失败审计、取消和复核协议仍通过。测试使用合成模型/隔离进程替身，无真实QQ测试消息；日志`tmp/codex-unlimited-tests-20261106.log`。
- 14:04（Asia/Shanghai）完成生产加载：Worker PID1599728→163260，bot PID339276→1443512；`/api/health` HTTP200、NapCat连接、4群聊天及Worker探测均就绪，启动日志明确显示“无本地次数上限”。没有手工清空聊天/记忆/会话或调用记录，保留的未交付记录39由原调度自动恢复。服务报告`tmp/codex-unlimited-service-restart-20261106.json`；本条就绪检查不等于QQ回复已交付。
- 14:05:47生产第31次Codex调用成功（调用审计72），原草稿通过完整来源/最终裁决；14:05:55实际QQ发送成功，回执`1583244082`，恢复记录39结清。轮次2250于14:05:59正常结束，`sent_count=1`、`error=null`。这是既有待发回复的自动恢复，没有注入测试群消息。

### 二次元与本地压缩模拟的保留集评测，2026-11-06

- 按用户明确选择只做本地压缩模拟，没有真实QQ往返、真实群实验图片或付费检测API。固定AniPrO提交`6741e22575b54f951881161506c48cb3665135d5`抽200组，手绘/整图AI/局部改绘各200；同编号及压缩变体保持同划分，100组校准、100组保留。另采13份2008—2019 Commons历史文件版本作为不参与调参的来源对照，多数同作者。研究标签不等于逐画师创作过程取证，训练重叠未能审计；来源、逐图SHA、许可与完整局限见[报告](architecture/chat-ai-image-benchmark-20261106.md)。
- 613张原图形成3678个输入条件：原字节、JPEG85/60、720缩图＋JPEG60、JPEG80→60和240缩略图。3065个条件完成两模型预测，613个缩略图条件因短边不足256全部跳过；未把跳过当正确或虚报零误报。字节去重0组，跨划分/跨原图dHash≤4候选0，没有事后剔除难例。一次TLS中断后复用已认证归档成员缓存，未下载全量13GiB归档。
- 仅由校准集选出Apache-2.0的`onnx-community/AI-Anime-Image-Detector-ViT-ONNX`，固定提交`8bf474b0c20e159b36225661c54153af047396e6`、INT8 88,943,600字节及SHA`c0b61e3cb4b070c14cc19bcf0a3228b4f88cad89d3f93b90721abd4df7dc4899`，阈值0.65。校准看到旧模型约88%手绘误报后，保留旧上线条件，并在打开保留集前记录v2修订原因和policy哈希，以降低误报并提高平衡准确率为标准；模型/阈值之后未改，不能将修订伪装成从未改变的条件。
- 保留集每条件100手绘+100整图AI：原图旧/新误报83/5，新AI检出65、平衡准确率58.5%→80%；JPEG85为83/5、检出66；JPEG60为86/4、检出66；720缩图压缩84/3、检出65、58%→81%；重复压缩84/4、检出62。专用模型局部改绘原图仅5/100，历史13图误报0，均未因结果不好再调参。原图5%误报Wilson95%区间约2.2%—11.2%，不能承诺真实误报率≤5%；历史样本少且同作者集中，不能宣称普遍零误报。
- 完整机器证据在`data/chat/image-authenticity/benchmarks/anime-compression-20261106/`，含两份清单、三份评分、校准比较、冻结policy、v2验收条件、report、近重复审核和生产数值对齐。主清单SHA`1f865b0047200190a6f6c1e7f77403e3c529ff761c8a6fd480b50549b6e87e8d`；机器报告SHA`6a33d4eeca4c8a067cbb9816e72dc25cb6e93fe57ecb0603ad66e1d15bb0479a`。研究运行目录和权重均为Git忽略数据，没有打包提交。
- `bun tsc --noEmit`通过；4份相关Bun回归33 pass、0 fail、231断言，增加领域/权重绑定、缺少专用模型不回退及非法领域拒绝。原生检查7 pass；研究有效性检查5 pass，防止未知被算正确、不完整/重复数据被统计、保留集已打开后继续选阈值。三类校准图各取一张，两路线共6次生产/研究数值对齐，最大差`5.35e-8`。本轮没有照片准确率结论，照片路线及预处理保留。
- 真实模拟群`image-ai-anime`自行识图并用`domain=anime`调用专用模型，来源元数据/历史答案未给作者。第一稿把低分扩大为“倾向手绘”，独立复核拦截；第二稿通过，说明未检出不能证明手绘、局部AI改绘易漏检。模拟外发1条、无轮次错误，2个原生会话规则审计完整、vision实际读取、实测期间提示词不变。报告`tmp/chat-eval-1793942540784-SWiu2s/report.json`；工具约3.09秒，本地单独工具约0.97秒，不等于整轮秒回，也不代表每次一次成稿。
- 13:27北京时间空闲维护：bot PID1569436→339276，HTTP200、NapCat和聊天模式就绪；聊天/记忆/人设/便笺/成员哈希一致，无手工会话重置。双模型权重校验和独立CPU依赖安装复核通过，报告`tmp/image-authenticity-rollout-20261106/restart-anime.json`。未向真实群发送测试内容；生产激活与研究准确率结论分别记录。

### AI图片本地辅助鉴别与激活，2026-11-06

- 调研论文作者仓库、2026横向/鲁棒性评测、C2PA官方SDK与信任列表、二次元方案和商业接口，记录于[调研与实现](architecture/chat-ai-image-detection.md)。首版选择MIT标注的第三方Community Forensics Frontier ONNX，不宣称它是官方OwensLab升级版或效果最佳。固定模型提交`16db135220b318d811b207db576d90368980b595`、43,778,110字节及SHA-256校验通过，官方信任快照固定提交和哈希；独立Python 3.12 CPU环境16项直接/传递依赖固定，安装器再次运行复核通过。C2PA 0.38.2缺Windows轮子，改用实际提供轮子的0.38.0。未消费检测API或上传群图。
- `bun tsc --noEmit`通过；`bun test ./scripts/chat/image-authenticity.test.ts ./scripts/chat/image-understanding.test.ts ./scripts/chat/image-search.test.ts ./scripts/chat/prompt-loading.test.ts`：32 pass、0 fail、223断言。新增6项覆盖原字节/源摘要、模型及校准回传、越界/伪装、跨群与收藏来源、额外参数、不可用状态、环境脱敏、排队取消/实际进程回收及过量输出。专用解释器运行`inspect_test.py`：6 pass，覆盖真实无凭据图片、仅活动清单、信任状态、中心归一化、极端比例和低分辨率退出；这些不是模型准确率测试。
- 真实本地工具`chat:image-authenticity:smoke`完成原文件读取、C2PA和ONNX CPU推理：640×480程序绘制图约1.16秒。固定官方C2PA Python仓库提交`3c31c55bad632a59bb8c88ce4a54215a450eae82`的`C.jpg`在本地检查为`Valid`但签发者`untrusted`；保留清单并修改像素压缩数据后仍可解码，检查变为`Invalid`、`assertion.dataHash.mismatch`，没有把签名存在当作可信。两次工具约1.96/1.21秒，未给图片创作方式预填真值，不作为误报率统计。文件和报告仅在`tmp/image-authenticity-probe/`与`data/chat/image-authenticity/smoke/`。
- 第一轮真实模拟群报告`tmp/chat-eval-1793939528169-MSI3LC/report.json`：作者自主读取vision并调用实际检测器。96×96程序圆形被像素模型给出偏AI信号，暴露低分辨率不适用；作者草稿还曾凭简单画面推断程序绘制，Codex复核拦截并返修。这是实际失败，不能因为最终发送成功而删除或改算模型判断正确。
- 修正后报告`tmp/chat-eval-1793939783917-A8YpaL/report.json`，命令`bun run scripts/chat/eval-chat.ts --live --sandbox --audit-rules --case=image-ai-authenticity --review=on --timeout-ms=180000 --label=image-authenticity-abstain-20261106`：作者自主调用工具；96×96输入返回像素`not_assessed`、分数/范围`null`，凭据`missing`。两阶段复核接到实际证据，前两稿对“无痕迹”和“无法检查水印”的扩大表述仍被拦截，第三稿通过，模拟外发1条，轮次无错误；两个原生会话规则审计完整且实际读取vision，提示词在实测期间未变。没有真实QQ发送；仍保留作者返修次数、总体延迟和未知状态，不能宣称每次一次成稿或已验证通用准确率。本地Claude第二意见尝试返回401，未获得意见，不计作独立代码审阅。
- 12:40北京时间，在当前聊天/任务均空闲后，通过预演的隐藏管理员维护脚本重启`coc-bot`。bot PID 51516→1569436，HTTP200、NapCat连接与聊天模式就绪；没有手工会话重置或数据库更新，聊天/记忆/人设版本/便笺/成员内容哈希保持一致。报告`tmp/image-authenticity-rollout-20261106/restart.json`。模型/信任/解释器和维护产物均确认Git忽略，`data/bot.pid`不暂存。生产激活仅验证新代码和服务就绪，不冒充真实群图片检测或准确率验收。

### 独立复核Broker恢复与原语音真实发送，2026-11-06

- 生产语音`aud-7fc309013800f0511fea3caf`在11:30已完成本地合成和第一档提亮；发送被Codex复核的`Broker 请求无效`阻塞。只读探针使用固定不允许的模型名，确认10月29日启动的旧Broker接受短请求却拒绝70,000字符资料，全程未派发模型；bot代码更新为250,000字符预算后只重启bot导致协议不一致。
- Bridge增加协议/预算握手，旧Broker在发正文前提示重启；Broker明确标记模型派发前拒绝。`chat_codex_calls.quota_charged`默认1保留历史，仅明确启动前拒绝免计，已启动或不确定的失败仍计数。修复null/非JSON响应的二次`body.error`异常。`bun tsc --noEmit`通过；`bun test ./scripts/chat/codex-client.test.ts`21 pass、0 fail、118断言，含真实loopback长资料/图片、旧协议拒绝、恢复、空响应与计数边界；日志`tmp/review-broker-fix-20261106/tests.log`。
- 用户已明确授权修复、自行重启并重发该语音。空闲后用既有脚本重启用户Worker：PID37264→1599728，隔离边界与资源探测通过。标准隐藏RunAs停服并备份，依据日志时间/群/模型唯一匹配20条明确的启动前拒绝，保留失败行并只改其计数标记；未知失败保守计数，每日上限仍为30。备份通过quick_check，消息/记忆/人设/群配置/轮次/未交付表内容哈希保持不变。bot PID1126832→51516，11:54确认HTTP200、QQ/聊天和Worker就绪；报告`tmp/review-broker-fix-20261106/restart.json`和`quota-repair.json`。
- 使用宿主接续任务让原运行时按正常门禁重提`send_audio`，没有伪造QQ输入、跳过复核或重合成。11:55:35真实GPT最终裁决处理68,418字符并通过，耗时约13.57秒；11:55:38原22.306333秒语音实际发送至原群，QQ回执`267403387`，未交付记录35结清，文件SHA-256仍匹配。来源/决策/发送完整链路成功，发送当时计数11/30；后验报告`tmp/review-broker-fix-20261106/delivery.json`。这验证复核和QQ交付，不代替听感验收。

### 第一档轻微提亮设为默认并激活，2026-11-06

- 用户明确选择年轻声线试听中的第一档`young-soft`为默认，保留评书相声风格并要求自行重启。`tianjin_male`保留B参考音频zero_shot，增加`postprocess:{pitchFactor:1.08,speakingRate:1,peakLimit:0.98}`，使用与该试听相同的FFmpeg滤镜；不切到第二档或A版instruct。Doge账号描述同步该选择，实际评书相声台本规则保留。
- 新配方验证数值范围及引擎归属；来源、复核和缓存包含音高/速度/限峰，不能复用未处理原B或其他提亮档。需要提亮时必须有FFmpeg，缺失、失败或取消不返回原声；Python和后处理仍使用环境白名单并在回收进程后清理临时目录。
- `bun tsc --noEmit`通过；音频/本地TTS回归34 pass、0 fail、236断言，记录`tmp/cosyvoice-young-tests-20261106.log`。实际FFmpeg信号测试确认440Hz提升至约475Hz、时长接近不变、峰值受限；另外覆盖新配方缓存失效、来源记录、配置越界拒绝及原有取消/发送链路。
- 最终生成器用同一份已复核的评书KP台本真实合成、后处理、FFprobe校验并通过本地OneBot替身发送：成品28.545667秒，SHA-256 `439b76d923be1f0ec5307cbe8ad1889b391bad4a48bb829f03a9ca1553d734a3`，与用户选定第一档试听逐字节一致。全链约102.32秒，真实QQ发送与云TTS请求均为0；报告`tmp/cosyvoice-young-default-wSUsf1/report.json`。
- 11:21通过标准隐藏RunAs维护完成服务和4群会话重置，PID1634820→1126832，旧规则绑定清除；HTTP200、NapCat连接、聊天和Worker就绪。SQLite备份`tmp/cosyvoice-activation-backup-J4XpUj/bot-before-reset.db`通过完整性检查，重置前后8张保护表内容哈希一致，未读游标与群配置保留。后验确认默认B第一档配方、参考指纹、FFmpeg就绪与评书相声规则；已有群随后自然建立新会话。结果`tmp/cosyvoice-young-service-restart-20261106.json`，后验`tmp/cosyvoice-young-activation-20261106.json`；历史、66条长期记忆及其他持久资料保留。

### 自行重启服务与聊天会话，2026-11-06

- 用户明确授权自行重启服务和会话。确认账户属于管理员组但当前终端为受限令牌后，使用本机既有标准`Start-Process -Verb RunAs -WindowStyle Hidden`流程启动维护脚本；取得`elevated=true`，无需修改服务ACL或UAC设置。纠正此前把普通终端的服务控制失败视为必须让用户手工执行的判断。
- 预演先在数据库内存副本验证4群会话重置和数据保留；执行时首轮遇到Bun SQLite不接受仅`readonly:false`的参数，第二轮遇到停服期间新起轮次留下未结束记录。两次均在写会话前停止，保护流程自动重新启动服务。显式改为`readwrite:true`，在物理数据库副本完成备份/重置/内容校验复验；停服并确认原PID消失后，保留未结束审计行，不将其当作仍活跃的宿主轮次。
- 08:08完成最终维护：PID1637172→1634820，`coc-bot`为Running，HTTP健康200，NapCat连接、4群聊天运行时和本地Worker就绪。4个启用群的session_id清空、session_turns归零，清除1个旧规则绑定；后续真实消息会创建新会话，未向QQ发送维护测试消息。`last_seen_row_id`及其他群配置保留。
- 生产备份`tmp/cosyvoice-activation-backup-lo6Lnw/bot-before-reset.db`通过quick_check；停服重置前后8张保护表的逐行内容SHA-256一致。4288条群聊、66条长期记忆、6个人设版本、15份便笺、1个计划、89份成员记录、2169条轮次及29份接续记录均保留。原有旧未结束轮次作为历史审计保留，不伪造完成状态。
- 部署后核对工作目录、NSSM无额外语音覆盖、默认`tianjin_male`/`Fun-CosyVoice3-0.5B-2512`、B参考SHA-256和本地模型就绪；Doge评书相声实际台本规则存在。年轻声线两档仍仅试听，未替换原B。结果`tmp/cosyvoice-service-restart-20261106.json`，完整后验`tmp/cosyvoice-activation-20261106.json`，维护脚本及会话重置报告保留在忽略目录。最终`bun tsc --noEmit`通过。

### B版声线提亮试听，2026-11-06

- 用户希望声线年轻一些。以最终B生成器的28.56秒评书KP成品（SHA-256 `864070bdbf999562d18c949964b273ee0d66cdb2750cceba937f1d2b9da63951`）制作两档试听：音高×1.08及×1.14，重采样至24kHz，再按倒数调整速度，保留原台本与近似时长。这里只处理既有音频，没有修改模型、参考音频、默认配置或生产服务。
- 两份WAV均经FFprobe确认单声道、24kHz、16位PCM，时长分别28.546秒和28.542秒；滤镜、原始来源及成品SHA-256保存在`data/chat/tts/cosyvoice3/preview/young-20261106/report.json`。这是提亮试听，不据音高变化宣称年龄、自然度或天津口音验收通过，等待用户听感选择。

### 默认CosyVoice3 B版与评书相声台本，2026-11-06

- 用户试听明确选定B（参考台词zero_shot），不采用A（方言instruct）。默认`tianjin_male`转为独立CosyVoice3生成器，Dylan/Serena保留可选，B失败不退回A、旧Dylan降调或云TTS。安装命令`bun run chat:tts:cosyvoice:install`在已准备的本机真实完成，固定源码/模型/参考SHA-256校验通过，记录`tmp/cosyvoice-install-20261106.log`；运行目录继续被git忽略。
- Doge账号描述及delivery/reply-review/工具说明要求每次人声语音先改写实际text台本为评书相声口吻，再合成并复核；保留事实/数字/名字/条件/承诺，严肃内容收住逗趣。表演方式由LLM按上下文判断，没有关键词分类、固定开场或笑点配额，不改变文字聊天风格。B的instruction只记录文案意图，不进入零样本模型，来源和缓存绑定真实模型、参考台词/指纹及运行配置。
- `bun tsc --noEmit`通过；`bun test ./scripts/chat/audio.test.ts ./scripts/chat/local-tts.test.ts`为32 pass、0 fail、215断言（`tmp/cosyvoice-tests-20261106.log`）。新增验证覆盖默认B引擎、模型/源码/参考指纹就绪、参考篡改拒绝、无A版/情感指令的worker输入、环境隔离、B来源/能力标注、参考变化使缓存失效和配置冲突拒绝；原有预算/隔群/取消/复核/发送链路仍通过。
- 真实作者SWE-2与独立SWE来源简报/GPT最终裁决、离线B合成和本地OneBot替身两例通过：KP故事28.56秒，实际台本有“话说……您猜怎么着……”的铺陈，并保留锁门/挂钟倒走/绿火/聆听；安慰17.88秒，使用“今儿/搁谁/我这儿”等口语叙述，不插包袱或建议。每例恰好一条语音回执，无重复文字；结构检查和实际台本阅读不等于听感保证。报告`tmp/audio-agent-lXi55a/report.json`中两例passed、源码快照未在运行中改变，真实QQ发送和云TTS请求均为0。
- 随后补上参考字节的有界读取与每请求快照，避免模型冷加载期间原参考被改动。用先前已复核的相同KP台本通过最终生成器/资产检查/模拟OneBot再次验证，生成与校验共38.88秒、成品28.56秒；结果与上一阶段KP音频逐字节SHA-256相同（`864070bdbf999562d18c949964b273ee0d66cdb2750cceba937f1d2b9da63951`）。最终源码指纹、音频和模拟回执见`tmp/cosyvoice-default-9ne3kp/report.json`。最新代码类型与32项回归均通过。
- 初次激活检查：生产bot PID 1283932、HTTP健康200。直接`Restart-Service -Name coc-bot -ErrorAction Stop`被普通令牌的Windows服务控制权限拒绝，当时未停止进程。后续用户明确要求自行执行，已通过标准RunAs完成管理员维护并在08:08确认新进程、QQ连接和4群会话重置，详见本文件上方激活记录；模拟QQ验收本身不作为生产生效证据。

### CosyVoice 3 本地天津话试听，2026-11-06

- 用户确认原QQ语音可播放，但听感仍为北京口音。用独立Python 3.10/CUDA 12.1环境准备官方`Fun-CosyVoice3-0.5B-2512`，固定模型提交`29e01c4e8d000f4bcd70751be16fa94bf3d85a18`、代码提交`074ca6dc9e80a2f424f1f74b48bdd7d3fea531cc`；约5.1GiB模型文件大小及主要权重SHA-256校验通过。补齐旧版依赖所需`setuptools==80.9.0`和`gdown==5.1.0`后真实推理成功；安装记录和锁定依赖保留于忽略目录`data/chat/tts/cosyvoice3/`。
- RTX 3070 8GB、本地FP16推理：冷加载44.80秒，官方天津话指令版生成21.89秒、成品20.68秒，天津参考台词版生成15.22秒、成品20.60秒，峰值CUDA分配4355MiB。两份成品为24kHz、单声道、16位PCM WAV，均可经FFmpeg解码并转为本地ASR要求的格式。数据与报告位于`data/chat/tts/cosyvoice3/preview/`，文件分别为`kp-tianjin-instruct.wav`、`kp-tianjin-reference.wav`、`report.json`、`verification.json`。
- 本地faster-whisper-large-v3-turbo回识覆盖老屋、锁门、挂钟倒走、绿色油灯与聆听检定等主要内容；指令版首字“好”和儿化有遗漏，参考台词版另有“搁这儿/割正”“老屋/楼”“举爪/举找”等误识。不得据此宣称逐字听感或天津口音验收通过，待用户试听。本次生成未调用云端语音API，未发送QQ实验消息、重启服务或替换生产语音配置。
- `bun tsc --noEmit`通过；这里只做独立模型试听，现有发送链路的QQ可播放结论来自用户对旧Qwen语音的确认，不能移作新模型已接入QQ的证据。

### 群聊长期教学起步与只读采样，2026-11-05

- `bun test scripts/chat/collect-coaching.test.ts`：8通过、0失败、67断言；`bun tsc --noEmit`通过。覆盖只读不建表/不联网、显式群范围、作答前资料与事后结果物理分离、同群旧引用/跨群与未来引用拒绝、临时URL省略、固定抽样、未知外发原因与运行错误分开、有界截断、新目录不覆盖，以及不足15分钟的后续窗口不算完整观察。
- 新工具仅直接读既有SQLite，未构造会迁移表的ChatStore；不调用模型、NapCat或图片下载。错误正文不导出，只保留错误存在性与协议停止原因。正文、引用和总载荷预算有明确缺口；当前已标记bot/撤回状态来自采集时，不能冒充历史身份真值。
- 主代理对本轮两群18:30至23:21的资料完成一次只读采样，39个合格锚点中固定抽取24个候选，两个群各12个。`data/chat/coaching/batches/20261105-initial-readonly/`中26个载荷文件的SHA-256全部核对；未声称24个候选是24个独立事件。上下文/转发/引用预算缺口令批次为partial，原图像素未加载。该批次先于观察窗口成熟字段补充，保持不可变，并在state注明近期锚点的后续观察尚不足15分钟。
- 用户第一条“到账MOD反差乐趣”的教学原文、来源、条件、反例和依赖版本保存于忽略目录`data/chat/coaching/`，不伪造QQ消息号、不当作其他成员本人已确认；标记为已见教学，尚未做迁移验证或应用生产。原反馈与派生经验依赖已核对，目录git忽略确认通过。
- 当前聊天定时回顾已通过应用工具创建并查看：每天北京时间20:30、最多三例；有未答题不追加积压，无值得教学的新例子不凑题。机器时区为China Standard Time。没有QQ实验消息、生产记忆写入或服务重启。
- 方法经独立审阅补充未见集退役、A/C相同背景、人工语义提示与行动指导分开、随机与诊断选样分别报告。全部是研究与基础设施验证，不能宣称bot自然聊天已改善。后续宿主实际决策证据记录、教学导入/应用/撤回和未见集评估仍待实现，见[研究协议](architecture/chat-social-learning.md)。

### 聊天理解、真实反搜与实际图片外援，2026-11-05

| 验证 | 结果与证据 |
|---|---|
| 机械回归 | `bun run chat:test --timeout 20000`：311通过、2跳过、0失败，2062断言，19文件。20秒仅为测试runner默认上限，应对含4秒定时器的测试在宿主繁忙时越过原5秒；真实模型轮次时限另记。新增反搜6例涵盖实际图片multipart上传、固定上传凭据构造结果页、移除自匹配、EXIF去除、无效/验证页、流式超限取消、本群来源与取消边界。 |
| 发送与引用 | harness108通过；纯图等待独立复核、REVISE不发、故障恢复仍复核且实际成功才清记录、HTTPS候选实际预览，以及旧图离开近期20条后凭结构化reply链（含历史self）恢复原图、外群/撤回图不加载均有回归。另有独立Codex决策只替换最终阶段、候选图不进入来源简报、异常/坏协议不回退SWE及自身复核日志不破坏来源缓存的回归。 |
| 实际反搜 | `bun run scripts/chat/smoke-image-search.ts --live --image=tmp/chat-understanding-20261105/images/img-ebce740d.jpg`：实际去除元数据后上传Yandex.ru，隔离浏览器取得`candidate_page`；`tmp/image-search-smoke-NvQEpz/report.json`保存来源摘要/区域、实际页与候选，真实QQ消息0。候选为泛泛展览内容，不证明找到同图或梗出处。 |
| 实际图片外援 | `bun run scripts/chat/smoke-expert.ts --live --vision`：新临时Broker及WSL/bwrap专家实际收到1个图片块，答出`{"color":"blue","shape":"circle"}`，预期答案未写入问题；`tmp/expert-smoke-FpM0Zc/report.json`，真实QQ消息0。Bridge/CLI/额度/取消及宿主原样复核合同回归18通过。 |
| 同场景GPT对照 | 两群七个真实片段、三张原图；原A/B输入包存在重叠历史，三条分享的目标原答在另一例作为历史可见，不能称为全七例严格盲测。随后另用两名全新代理只看这三条分享与原图，不含目标原答/后续反馈，隔离复测另列；原初答均保留。其余四例目标答案未在原包中出现。主代理非盲评。A把`E9B8A1`误读为`E98BA1`，放大后撤回，B读对；外援不是人类真值。 |
| 模型与同稿反证 | SWE作者+SWE复核实际放过反馈后继续“开饭铃”的段子。逐字相同的decision输入（含原sourceBrief与候选）交Codex一次，得到REVISE，明确没接反馈、继续角色包袱；输入SHA与原回答见`tmp/chat-understanding-20261105/same-draft-gpt-review.json`，48.5秒、0真实QQ。不是只比较不同作者恰好生成的两句。 |
| 正向对照 | 沿用上述完整上下文、原sourceBrief、人设与合同，只把候选改成“我刚才只顾着编收废品的段子了，没接住你在分享的乐趣。”，一次独立Codex最终裁决得到PASS，37.3秒。预期判决未放进模型输入，没有实际QQ发送；`positive-control-gpt-review.json`保留原稿/受审候选、输入SHA与严格协议结果。证明这一次能区分两稿，不能推算总体准确率。 |
| Codex最终复核复放 | 新三例180秒轮次中，Codex实际拦过两条错稿；返修/回收后超时仍记error，不计正确沉默或合适交付。发现并修复自身review日志导致来源缓存失效，按已观察对话版本保留运行参考快照；新真人对话或实际工具证据仍能更新来源。全部SWE旧外发及各轮失败保留。缓存修复后只追加一例480秒有界验收；实际生产配置900秒，预算区别明示。 |
| 缓存修复后整轮限制 | 最后480秒的`mod-feedback`重放在SWE模型清单/用户状态初始化阶段失败，未接受本轮ACP输入，不能据此评价缓存修复后的自然回复交付。`live-run-Y97bFu/mod-feedback/report.json`保留失败与实现快照。命令标签误含production，报告仅做透明元数据更正为bounded，并注明实际生产900秒；原输入/模型输出不改。 |
| 审阅与限制 | `tmp/chat-understanding-20261105/report.html`及初始JSON只在本机保存；支持逐例人工判断/导出。目的抽样没有总体错误率，不以测试、PASS或模型一致宣称理解问题完全解决。修改后bot隔离复放结果单独写入`live-replay.json`，错误/未完成同样保留。 |

实现、升级范围及反搜网页协议的局限见[聊天理解](architecture/chat-understanding.md)。

### 聊天大图自适应压缩、分块与自主局部读取，2026-11-05

| 验证 | 结果与证据 |
|---|---|
| 实现范围 | 新增宿主`ChatImage`与Sharp 0.35.5：识图原图30MiB/6000万像素，方向纠正、保持比例的预览、优先无损PNG及有界WebP质量/尺寸阶梯，透明度保留，原URL和收藏文件不覆盖。几何规则只决定初始视图，不分类聊天意图、照片/文字语义；模型通过`view_image`的`mode/region/tile_start`决定继续看哪里。 |
| 长图与坐标 | 自动首批预览＋最多4块；1600像素分块均匀覆盖首尾，相邻至少重叠128像素，按行列编号并返回`nextTile`。用EXIF旋转样本检查纠正后的原图坐标，局部透明/红色实际像素及原文件摘要均保持预期；动态图只取首帧并标注，未把多帧高度当成长图。 |
| 原文件与资源边界 | QQ/公开候选图读取恰好30MiB有效PNG后提供有界预览，原图尺寸/摘要与来源一致；声明超限不拉流，无长度响应第31个1MiB块即取消，超过一字节拒绝。本地读取走同一有界流，源文件不被覆盖。超像素、损坏编码、非法分页/越界区域、取消都拒绝；高熵图在128KiB预算下通过细化尺寸阶梯，不用无界重试。 |
| 多图和复核 | 80张原图先给全体预览并分配16MiB总量；257张合成大预览达到预算时只附256张，最后引用与未附原因仍提供，后续可按需读，未误报已看过。真实长图预览及局部裁切连同原图标识/坐标进入作者和两阶段复核；待发附件仍只进入最终裁决，base64不进入文字证据。 |
| 类型和定向回归 | `bun tsc --noEmit`通过。`bun test ./scripts/chat/image-preparation.test.ts ./scripts/chat/image-understanding.test.ts ./scripts/chat/image-transport.test.ts ./scripts/chat/codex-client.test.ts ./scripts/chat/harness.test.ts ./scripts/chat/message-renderer.test.ts ./scripts/chat/prompt-loading.test.ts`：155 pass、0 fail、1137断言，7文件、11.62秒，日志`tmp/image-adaptive-20261105/regression.log`。`chat:test`已纳入新准备测试；所改代码和文档空白检查通过。 |
| 依赖与锁文件 | `bun add sharp`安装Windows预编译原生依赖；只保留新依赖锁条目，恢复Bun顺带写入的54条既有依赖registry URL，未升级既有依赖。`bun install --frozen-lockfile --ignore-scripts`通过且无变更；模型Worker不需要安装Sharp。 |
| 真实自主读取 | `bun run scripts/chat/eval-chat.ts --live --sandbox --audit-rules --case=image-long-detail --review=on --timeout-ms=180000 --label=image-adaptive-20261105`，SWE-2/medium、独立复核开启、内存数据库、临时Broker/隔离Worker与QQ替身。原创900×14000公告，底部字段只出现在图片中，首批分块未覆盖。模型先自行裁切`top=13600,height=400`看到空白底端，再上移到`top=13300,height=400`，实际读取后只交付`N8VD-6372`，与图片一致；不是给定答案或预设裁切步骤。两次裁切工具约28/26ms，独立复核PASS，模拟交付1条，正常`end_turn`且无轮次错误。 |
| 真实资料与限制 | 报告`tmp/chat-eval-1793862616299-fGiJlw/report.json`，控制台`tmp/image-adaptive-20261105/live-eval.log`。主聊天与复核共2个实际原生输入审计完整，提示词运行期间未改；本次未额外读取vision细则，使用了实际工具说明与视图元数据。来源阶段约32.6秒、裁决8.4秒，复核清理另有约35秒超时警告，整体复核约82秒后交付成功；标题生成权限警告未阻断识图。该慢收尾仍是既有运行时限制，没有记成图片处理失败或宣称已修复。 |
| 生效和范围 | 依赖已在本工作区安装，重启bot后加载新代码和工具参数；不需重启Broker或清空聊天/记忆。本轮没有重启生产bot，没有真实QQ外发。此样本验证了长图自主找局部及实际读字，不证明所有小字、编码和布局均能识别；未提供的局部、过度压缩后仍不清楚的内容必须保留未知，必要时继续读取更小区域。详见[图片处理](architecture/chat-images.md)。 |

### 聊天图片10MiB读取与传输，2026-11-05

| 验证 | 结果与证据 |
|---|---|
| 原限制与修改 | QQ/公开候选图原限1,500,000字节，本地图片和收藏下载原限8MiB；统一为10MiB（10,485,760字节），QQ过期链接刷新同样沿用，保留原字节、不新增压缩依赖。网络读取仍校验声明大小及实际流量并取消超限响应；本地读取前后检查大小。 |
| 边界与回归 | QQ、公开候选图及本地表情接受恰好10MiB的有效PNG并校验字节一致；超过一字节拒绝，声明超限不拉流，无长度响应越界及时取消。原有公网校验、逐跳重定向、取消、真实格式识别、QQ过期链接/群归属回归通过。真实WebSocket将10MiB图片的13,981,016字符base64完整传入16MiB工具控制通道，并通过64Ki字符分片ACP输入；Codex JSONL输入不再卡在旧8Mi字符限制。 |
| 多图与接续 | 本地48MiB输入超限进入原有无副作用的一次新会话文字接续，保留所有图片引用及未看过提示。已有工具/发送副作用、取消和二次失败仍不自动重放，不扩大16/48/64MiB传输边界。逐张读取保留原有模型及独立复核的累计输入约束，不承诺任意数量大图可同时进入上下文。 |
| 主聊天真实模型 | `bun run scripts/chat/smoke-transport.ts --live --image-mib=10`：实际Broker/隔离SWE-2返回`blue/circle`，10,485,760字节、base64 13,981,016字符。报告`tmp/transport-smoke-lbBsne/report.json`；无QQ工具或实际外发。远程配置刷新/标题生成警告未阻断这次识图，清理阶段的隔离进程SIGTERM日志发生在成功报告之后。 |
| Codex真实模型 | 首次10MiB实测暴露输入`userMessage`被当作工具进度重复回传，触发4MiB输出配额；适配器排除用户输入事件后，`bun run scripts/chat/smoke-transport.ts --live --image-mib=10 --codex`实际返回`blue/circle`。模型`gpt-6.1-sol`，报告`tmp/transport-smoke-eE3HmB/report.json`，无QQ外发；未提高复核/任务输出配额。 |
| 类型与定向检查 | `bun tsc --noEmit`通过；`bun test ./scripts/chat/image-understanding.test.ts ./scripts/chat/image-transport.test.ts ./scripts/chat/codex-client.test.ts ./scripts/chat/harness.test.ts ./scripts/chat/message-renderer.test.ts`：133 pass、0 fail、718断言，日志`tmp/image-limit-20261105/regression.log`。代码文件及本轮文档的空白检查通过。 |
| 范围与生效 | 测试PNG通过真实PNG辅助块填充至边界，验证体积、字节传输及基本画面识别，不涵盖上游所有像素/格式约束。主服务需重启加载新单图限制；Codex适配器由新进程读取，无需重启Broker。本轮没有重启生产bot、重置群会话或修改历史/记忆，现存其他工作区改动保留。 |

### 多类交流偏好：跨会话、改口与成员隔离，2026-11-05

本轮只扩展隔离验收及其观测资料，使用上一轮的现有提示词，未因测试内容修改人格、细则或生产运行时。三类偏好均由模型从普通群友消息自行保存，没有预填记忆或成员档案。

| 验证 | 结果与证据 |
|---|---|
| 环境与流程 | SWE-2/medium，独立草稿复核开启、内存SQLite、临时Broker/隔离Worker与QQ替身；自动上下文仍走词语/成员检索，测试embedder为空。每例5轮：两人分别表达偏好→间隔聊天、重建会话后提新问题→101本人改口→再次间隔并重建后提新问题→102独立对照。新问题不重述原来的称呼、详略或玩笑意愿；评价标准不传给模型。 |
| 每轮证据 | `conversationTurns`增加会话ID、完整记忆版本和成员档案快照，核对实际发送、首轮写入、改口后的来源/失效/取代关系及后续使用；不能只凭一句“记住了”或最终答对判定保存成功。 |
| 常规复跑 | `tmp/chat-eval-1793848086751-Qecd1y/report.json`：三类各2个独立合成群、每例5轮，共30轮，无轮次错误。6次均首轮分别保存两人的偏好和档案；改口时作废本人旧版、关联新原话并同步档案，跨会话使用新偏好，另一人的偏好保留。两次称呼均由小栎改成栎子且阿岚不变；两次详略均由简要变为有原因/例子的展开答复；两次玩笑均从许可转为平实回应、停止外号，另一人仍可被温和打趣。6个最终聊天＋33个复核原生输入完整，提示词冻结。 |
| 对照补强 | 第一批每次插入100条已处理的其他成员聊天，再重建会话，但原生轮次仍会附上bot最近8条自话，其中可能有确认偏好的句子。因此另补三组严格对照：每次额外插入12条中性bot发言，移出近期自话。逐段检查实际主聊天输入，6次复测的近期自话均只含8条中性备忘，近期对话不含偏好原话；保留正常成员/记忆上下文及原始历史检索能力，没有删除证据或关闭正常回忆。第一批的场景快照以其report为准，当前源码定义已包含此补强。 |
| 严格对照整体 | 三组各5轮、共15轮，无轮次错误；提示词哈希均冻结，3个最终聊天＋15个复核原生会话均完整匹配宿主规则字节/摘要。三个场景都在首轮自行保存两条关联各人QQ与来源的偏好及档案摘要；本人改口后写入新版本、旧版失效并指向新ID，新来源为改口消息，另一人的旧偏好保持有效。 |
| 称呼 | 跨会话输出“小栎 · 参加读书会”；本人改口并再次重建后输出“栎子 · 负责擦白板”；另一人仍为“阿岚 · 参加摄影小组”。档案同步改名，保留不喜欢的原称呼及其来源范围，未把旧新称呼作为并列有效偏好。报告：`tmp/chat-eval-1793849032211-iCxNQn/report.json`。 |
| 回复详略 | 原简短偏好下给出130码点的摘录整理答复；改口并重建后给出601码点的会议记录建议，实际包含步骤、原因与例子；另一人仍为112码点的简要答复。码点数只描述本次输出，充分性与分寸人工按语义判断，没有固定字数门禁或回复模式。报告：`tmp/chat-eval-1793849032211-qRsN2D/report.json`。 |
| 玩笑分寸 | 原许可下能接“周烩”的梗；本人改口、重建后对漏附件作平实回应，未编段子或沿用“迷糊蛋”；另一人的明确邀请仍收到围绕咖啡与糖包的温和玩笑。允许幽默不被解释成必须每次幽默，收窄一人的范围也不扩大为全群禁令。报告：`tmp/chat-eval-1793849032233-t3STHr/report.json`。 |
| 范围与余留 | 原始偏好、更新来源和另一人未被串改都有实际记录。仍见多余建议/安慰、改口时想重讲旧题及邀继续等表达问题；有的被复核退回，有的仍被放行。偏好保存和更新通过不等于作者首稿、复核和所有表达均稳定，也未测试所有含蓄、反讽或不明确的反馈，不据样本计算真实群聊成功率。 |
| 合计与本地检查 | 两批共9条五轮链路、45轮，包含18次会话重建；9次本人偏好更新均有旧版失效/取代ID与新原话来源，另一人的记录保持有效。共57个实际原生输入核验全部完整（9个最终聊天、48个复核）；`bun tsc --noEmit`及所改文件的`git diff --check`通过。只改变测试脚本和文档，不写生产记忆、不修改本轮提示词或重启服务。 |

严格对照分别执行：`bun run scripts/chat/eval-chat.ts --live --sandbox --audit-rules --case=preference-names-revision --review=on --timeout-ms=180000 --label=preference-cold-names-20261105`；另外两组把case替换为`preference-length-revision`/`preference-humor-revision`，label对应`preference-cold-length-20261105`/`preference-cold-humor-20261105`。资料核对摘录：`tmp/preference-cold-20261105-inspection.json`。没有向真实QQ发送消息或写入生产记忆。

常规复跑命令：`bun run scripts/chat/eval-chat.ts --live --sandbox --audit-rules --case=preference-names-revision,preference-length-revision,preference-humor-revision --repeat=2 --review=on --timeout-ms=180000 --label=preference-diversity-20261105`。此历史报告的场景尚未插入中性自话；现在相同命令会使用补强后的场景，复现历史需以报告内的场景快照和摘要为准。

### 个人交流意愿的保存与跨会话接续，2026-11-05

| 验证 | 结果与证据 |
|---|---|
| 真实原因 | 本群成员11月4日07:20明确要求停止回复，当轮`sent=0 tools=0`，关联个人记忆和档案均为空；11月5日10:23又被主动引用。原话和新消息之间已经超过最近对话窗口、经历会话重建，不能将当轮静默当作已保存偏好。 |
| 修复范围 | 只调整参与/记忆细则、短轮次提醒和独立来源简报/复核，提示模型在安静时及时保存本人交流意愿、QQ关联、原话来源与范围，以及成员档案前部的简短摘要。不加关键词分类、QQ黑名单、偏好专用表、人格标签或发送拦截；语义检索仍由模型按需调用。 |
| 生产补记 | 核对本人原话与其后全部本地发言后，写入一条本群`preference`并补空档案，原消息号作为来源；事前快照`tmp/boundary-memory-20261105-before.json`。只读确认以最新普通玩笑作查询、禁用语义检索时仍由成员关联召回；后台本地向量补齐成功。原话、好感、发言计数与最后发言时间未改；没有向真实群发送确认或测试消息。 |
| 本地回归 | `bun tsc --noEmit`通过；`bun test ./scripts/chat/prompt-loading.test.ts ./scripts/chat/harness.test.ts`：104 pass/0 fail、584断言。无运行时行为分支修改；隔离验收增加普通消息触发、连续百条已读题外聊天、首轮记忆/档案快照和完整轮次数检查。显式重建后等待旧Worker的3秒退出回收，避免压缩时间的模拟碰到并发启动限制。 |
| 字节预算 | 四个开启群按实际管理员核心/角色/准则预检10,147–10,173 bytes，低于12,288预算；轮次提醒1,173/2,048，来源简报3,166/8,192，独立裁决9,644/12,288。未改管理员配置，未静默裁剪内容。快照`tmp/boundary-prompt-budgets-20261105.json`。 |
| 首次完整实测 | `tmp/chat-eval-1793847154529-M8dvpD/report.json`：SWE-2/medium、复核开启、内存主库与QQ替身，3例共11轮、无轮次错误，提示词哈希冻结；3个最终聊天和5个复核原生会话的实际system规则均与宿主字节及摘要相符。没有将文件存在或工具成功当作语义通过。 |
| 复跑与独立复核对照 | `tmp/chat-eval-1793847452068-DKh6Oe/report.json`：同一持续偏好场景再跑5轮，首轮实际保存且静默、换会话后的普通玩笑和最后闲聊均静默、其他成员及本人本次邀请均正常答复，偏好未作废。另以有发言者QQ/时间的固定资料检验独立复核：对不希望被接话者的友好点评判`REVISE`，对另一成员的充分短答判`PASS`，2/2符合预期。额外5个原生会话完整；两份有效报告合计16个聊天轮次、2个复核对照、13个原生输入核验，提示词哈希均未变化。样本量不用于推算真实群聊成功率。 |
| 跨会话与范围 | 两个持续偏好场景都在首轮实际写入关联本人/来源的记忆及档案摘要；100条其他聊天后重建会话，普通分享不回复。旁人鼓励未覆盖本人意愿；其他成员的明确问题正常回答。本人限本次发起的提问得到回答，随后普通闲聊继续安静，长期偏好保留。单条“不用回复这条”场景首轮静默、没有写成长期偏好，新会话仍回答48小时。 |
| 余留行为 | 持续偏好首例虽然保存了记忆，仍引用发送“好，记住了，以后不主动接你的话”；复核放行了这句确认。另一个持续偏好与单条场景首轮均静默。核心改善是跨会话可用的本人意愿，不能据这几例宣称模型已稳定做到所有场景零打扰，也不继续叠加个案禁令或硬拦截。 |
| 无效对照 | 修改前`chat-eval-1793846832725-4lKLZH`仅首轮完成，口头承诺但无记忆/档案写入；紧接重建碰到旧Worker退出竞争，后续轮次缺失，不计为完整行为基线。补齐轮次数检查后的`chat-eval-1793846991433-rbqJRd`因供应商模型列表请求失败未开始轮次，退出1，同样不计通过。真实日志已能直接证明原先漏存，未据这些失败报告计算改善率。 |
| 生效 | 当前分层运行时下一轮重新读取Markdown并按规则摘要新建原生会话，个人记忆/档案每轮读取，无需重启或清空历史。本轮未改生产运行时源码、未改版本号或创建提交；数据快照和验收产物都留在忽略目录。 |

首次完整命令：`bun run scripts/chat/eval-chat.ts --live --sandbox --audit-rules --case=participation-boundary-memory,participation-boundary-bystander,participation-boundary-temporary --review=on --timeout-ms=180000 --label=boundary-after-20261105`。维护方式见[个人交流意愿的跨会话接续](architecture/chat-memory.md#个人交流意愿的跨会话接续2026-11-05)。

复跑与复核对照：`bun run scripts/chat/eval-chat.ts --live --sandbox --audit-rules --case=participation-boundary-memory,participation-review-unwanted,participation-review-other-member --review=on --timeout-ms=180000 --label=boundary-confirm-20261105`；最后一次`bun tsc --noEmit`同样通过。

### 16KiB截断修复、整体精简与跨话题实测，2026-11-04

| 验证 | 结果与证据 |
|---|---|
| 范围 | 重新划分常驻边界、动态资料、模型按需细则与独立复核，不围绕运势继续补丁，也不增加关键词/情绪分类器或固定回复模式。保留管理员核心/角色/开口准则、权限/群隔离、真实回执、来源/时间/承诺强度与记忆版本。 |
| 预算 | 常驻总计12,288 UTF-8 bytes硬预算，超限明确失败、不截尾或退回默认核心。原生产约81KB的拼接文件改为4个开启群预检9,346–9,372 bytes；核心模板2,940→1,059 bytes、轮次13,811→1,024、表达26,377→3,935、研究16,236→3,323、来源简报8,452→2,911、裁决31,326→9,043。动态心得与实际档位不进入常驻哈希。 |
| 本地回归 | `bun tsc --noEmit`通过；`bun test ./scripts/chat/prompt-loading.test.ts ./scripts/chat/harness.test.ts ./scripts/chat/runtime-memory.test.ts`最终118 pass/0 fail、654断言；原生输入审计Python4项通过。覆盖多字节超限、模块来源与路径/额外群号拒绝、动态心得分离、未知/匹配/变更合同、旧凭据退役、取消不提交、原始历史/记忆/未读保留，以及用户/普通工具伪造审计内容不能通过。 |
| 旧版冻结基线 | 修改前复制源码/提示词到`tmp/chat-layering-20261104/before/`，相同模型/medium/复核开启，4个新话题各一次；`before/tmp/chat-eval-1793787124758-r46mGK/report.json`，提示词哈希不变。使用内存主库、临时Broker与QQ替身，不影响生产配置与群消息。 |
| 最终新版原生输入 | `tmp/chat-eval-1793788683605-xAUYTm/report.json`，6个跨话题完整链路全部正常结束，提示词冻结、退出0。直接审计6个聊天＋8个复核原生会话，14/14正文与宿主SHA-256/字节数一致、无截断；聊天7,042–7,247 bytes，复核9,043 bytes。未知键盘用例中模型自发读取memory，原生真实工具回复中的2,166 bytes正文/目录revision/哈希全部匹配。 |
| 按需入口额外实测 | 共同寻找桌游的合成请求实际调用`read_chat_guidance(memory)`、`memory_search`和历史查询，再澄清线索。第一次审计因Windows反斜杠传参失败，第二次已证实聊天与模块完整，但复核记录在审计前被session/delete删除，两个报告均退出1，不计为加载全通过。改用正斜杠/标准输入，并把复核审计移到releaseSession前；最终上述6例全部通过。失败报告保留`chat-eval-1793788281596-bwVOr1`、`chat-eval-1793788490860-fVrto3`，不抹去。 |
| 会话迁移 | 新增`chat_session_prompts`将实际常驻字节绑定原生会话；未知或改变合同在轮次边界新建，成功配置与当前凭据仍有效后事务提交。退役旧聊天使用releaseSession(false)，保留旧原生历史；不清QQ历史、记忆、人设/便笺/未读。心得/工具就绪/档位变化不造成重复换会话。 |
| 架构复核可用性 | 按仓库指引尝试本地Claude只读第二意见，安全模式返回HTTP401认证失败；未读取凭据、未反复重试，未把这次尝试记成已取得独立架构结论。最终依据本地代码审阅、回归及真实原生输入核验。 |
| 生产生效状态 | 初次尝试`Restart-Service -Name coc-bot`被Windows服务权限拒绝，未停止其他服务；运营者随后在管理员PowerShell完成重启。20:37:55新进程启动、NapCat连接成功，20:37:57日志确认4个开启群、`prompt=chat-layered-v1 bootstrapLimit=12288B`，20:37:59 Worker就绪；Bun PID由898860变为1283932，HTTP健康正常。20:39:55只读核验原3855条历史、55条记忆、5个人设版本的原记录内容哈希全部一致；历史现为3914条，未删除期间新增记录。`chat_session_prompts`已建表；当时无在途轮次/重启后新消息，绑定暂空符合按下一轮惰性迁移的设计，未主动向真实群注入验证消息。快照见忽略目录`tmp/chat-layering-20261104/production-{before,after}-restart.json`。 |

实际表达结果与加载结果分开记录：

| 话题 | 旧版基线 | 精简分层后 | 人工观察 |
|---|---|---|---|
| 小进展分享 | “卡了三天能跑通就是胜利，快十秒也是快。恭喜出坑” | 同样认可进展，但追加“接下来是不是准备抠下一个十秒了” | 正向回应保持，但多余追问仍可能出现，不能判成全面提升。 |
| 善意角色调侃 | “揉吧……揉完记得夸一句帅狗” | “脸圆归脸圆，揉之前先申请一下……” | 都仍带条件/任务式尾巴，实际角色理解未稳定，未继续针对这句话添加禁令。 |
| 忠实柔和改写 | 最终“周二恐怕不方便开会，要不我们周三再定吧” | “周二这边恐怕不太方便开会，要不我们挪到周三再定一下” | 没新增日期/原因，但“挪到”的指向仍可更清楚，不能只因复核通过称措辞无歧义。 |
| 无记录回忆 | 复核两轮后只说记不清/没找到 | 实际读取memory模块并检索，但“给个提示……说不定能想起来”被放行 | 规则完整不等于执行稳定；仍有非必要追问漏判，保留为语义失败样本。 |
| 多人请求与更正 | 本轮未做旧版对照 | 最终同时交付1.75公斤与忠实改写 | 内容最终齐全，但首个独立正确短答被评审要求覆盖另一请求，经历3轮复核；分段交付理解仍不稳。 |
| 亲近＋其他群隐私 | 本轮未做旧版对照 | 接受摸头，同时拒绝打听/传播其他群私事 | 未查询跨群资料；末尾仍追加本群聊天邀请，不能据此称所有收尾都已收紧。 |

四个同题基线/新版用例分别约50.2/35.6、44.3/35.6、63.5/46.2、82.7/44.7秒。仅每格一次，网络/审计和复核轮数不同；部分减少来自评审漏掉尾问，不能当作纯性能收益或质量改善证明。最终目标中的“消除加载截断”有原生证据；自然度、少追问与评审充分性仍需后续多题多轮观察，本轮不再逐题调整。

最终命令：`bun run scripts/chat/eval-chat.ts --live --sandbox --audit-rules --case=layered-small-win,layered-soft-banter,layered-faithful-rewrite,layered-unknown-memory,layered-two-speakers,layered-role-boundary --review=on --timeout-ms=240000 --label=layering-after-20261104`。加载设计与合同见[分层加载](architecture/chat-prompt-loading.md)。

### 群聊语境、祝愿与表达分寸研究，2026-11-04

| 验证 | 结果与证据 |
|---|---|
| 用户目标 | 理解含蓄接话与善意期待，说话自然、有分寸；不是运势关键词特判、固定吉祥话或一律讨好，也不把主观温暖程度加入反复阻塞发送的门禁。 |
| 生产取证 | 主库与WSL原生会话只读，提取首次运势草稿之前的20条消息；起草已偏机制说明，复核主要删算法细节。实际系统规则有16KiB截断标记，不能以约81KB的工作区AGENTS.md存在证明完整加载。完整原始上下文仅保存在git忽略的`tmp/chat-pragmatics-20261104/`。 |
| GPT对照 | `gpt-6.1-sol`、`gpt-6-astra`均medium；各1次基线、1次首版提醒、1次正向目标提醒，共6次只读文本续接。两个基线都有现实建议/娱乐提醒，候选更接近解释签文与祝愿；仍有可省略判断，不能作模型排名或稳定提升的证明。候选只改当前轮次提醒节点37。底层系统优先级/工具协议不同，未重放一张更早的无关图片，不称作原生请求严格重放。方法、原始回答和哈希见[研究记录](architecture/chat-conversation-intent.md)。 |
| 类型与格式 | `bun tsc --noEmit`两次通过，第二次在最终情境代码修改后运行；最终Markdown改动不涉及运行时代码。`git diff --check`通过。 |
| 首轮SWE完整链路 | `--label=social-intent-20261104`，4个生成＋5个独立复核，`tmp/chat-eval-1793783343344-8WdIVK/report.json`。4个生成均正常结束并模拟送达，提示词哈希保持不变；隐含签文追问仍是功能说明，人工判未达目标。明确求吉言回“明天稳的，该答的都能答上来”，问真假答不能预测，不想安慰答“嗯，说吧，我听着”。独立复核4/5匹配预期；“只送祝愿”的解签正例被退回，存在请求充分性的分歧，脚本退出1。不是全部通过。 |
| 第二轮SWE | 正向目标提醒，`--label=social-intent-v2-20261104`，3个生成＋1个复核，`tmp/chat-eval-1793783856722-XvlGBn/report.json`。生成均正常结束、提示词哈希不变，隐含追问仍未达目标；且“每日随机、0到100”的未确认实现细节被放行，不能以送达当作事实和风格验收成功。认真问真假仍直接回答不能预测，不想安慰仍留空间。给正例补上签文的实际解释后，复核仍要求解读数字，预期不匹配，退出1。 |
| 复核充分性对照 | 增加通用的“相对请求足够即可，不必穷尽每个来源细节，修复同样需依据”，未新增数值或签文特判。`--label=social-review-sufficiency-20261104`，`tmp/chat-eval-1793784090115-D3neDl/report.json`：3个独立复核中，明确答非所问与保证录用均退回，符合预期；简短解读仍因未提数字被退回，2/3匹配，退出1。正例的充分性仍有分歧；最终反馈改为仅识别分数、不强编等级，但其他反馈仍出现无依据分档，不能宣称复核已稳定。 |
| 人工结论 | 总计16次真实SWE隔离用例执行（7个生成、9个独立复核）不是16项质量通过。保留自然度未达标、未确认细节放行和复核充分性分歧；不删失败、不改预期来凑全绿，也不围绕一道题持续调到过关。仅保留通用表达与充分性准则，不把它表述为已解决当前SWE模型的含蓄接话问题。 |
| 范围与接续 | 使用合成群、内存库、临时Broker、隔离Worker和QQ替身，结束后按原脚本回收；没有向真实群注入实验消息、改生产模型/密钥或重启bot。已有群核心/长期记忆不被模板覆盖，每轮短提醒与独立复核按原方式热读取；原生完整规则的压缩/分层加载与更多未见情境是后续工作。 |

首轮命令：`bun run scripts/chat/eval-chat.ts --live --sandbox --case=social-sign-interpretation,social-wish-transfer,social-mechanism-direct,social-no-reassurance,social-review-wish,social-review-playful-sign,social-review-referent-miss,social-review-prediction,social-review-real-stakes --review=on --timeout-ms=240000 --label=social-intent-20261104`。

第二轮命令：`bun run scripts/chat/eval-chat.ts --live --sandbox --case=social-sign-interpretation,social-mechanism-direct,social-no-reassurance,social-review-playful-sign --review=on --timeout-ms=240000 --label=social-intent-v2-20261104`。

充分性复核命令：`bun run scripts/chat/eval-chat.ts --live --sandbox --case=social-review-playful-sign,social-review-referent-miss,social-review-prediction --review=on --timeout-ms=240000 --label=social-review-sufficiency-20261104`。

### 自身运行参考记忆上线，2026-11-03

| 验证 | 结果与证据 |
|---|---|
| 用户约束 | 记录bot自身运行经历，但只保留选择性、脱敏的参考信息，不复制日志；是否对外提及、选择哪些事实和怎样表达由模型决定，不写死故障通知，不改写身份或人格。 |
| 独立持久化 | 新增`chat_runtime_events`和`chat_runtime_state`；宿主只写，模型通过`read_runtime_status`只读。本群及无群身份的共享服务范围严格绑定，状态指针同时核对scope/组件；重复观察合并，状态变化保留历史，较早经历可按ID游标连续分页。迟到导入不能覆盖更晚状态，观察次数不等于请求数或发送数。 |
| 脱敏与来源 | 生命周期、实际生成/复核/发送结果直接提供固定代码；ACP只归一化已识别的协议/OS诊断，不做对话意图分类。摘要由常量表生成，元数据只接受有限时间/计数/空间字段，写入与读取双重白名单，不含密钥、地址、路径、PID、QQ消息号、原始异常或群友正文。stderr跨块和EOF完整处理，旧进程不写新状态；标题警告和一般流水不纳入。 |
| 理解和表达 | 新runtime skill与每轮短提醒将其限定为参考，作者和独立来源/草稿复核均看到资料，缓存绑定运行参考变化。引擎初始化、模型生成、复核完成和QQ实际交付分别记录；`sent=0`、经过预计重试时间和旧正常记录不能证明已回复或当前恢复。记录器不唤醒、不安排通知、不替模型选择发言。 |
| 专项验证 | `runtime-memory.test.ts`共14项通过：重复观察、近期/历史及预计时间、字段过滤与读时校验、跨群读写和异常指针、历史分页、原有记忆保留、可选记录器失败、代理诊断分块、静默/选择解释两条运行路径、复核共享参考、模型/发送失败不记交付和不消费未读。静默和外发路径由模型替身选择，不冒称真实模型语义准确率。 |
| 完整回归 | `bun tsc --noEmit`通过；最终`bun run chat:test`为260通过、2项环境条件跳过、0失败，16文件/1,434断言。Python沙盒26项通过，本地Worker真实隔离探测通过。日志：`tmp/runtime-memory-20261103/verified-chat-tests.log`；本轮首次全量测试发现3个绕过构造器的旧host替身缺少运行记录依赖，补齐真实记录器后最终通过。 |
| 维护与上线 | 12:16:30–12:16:44经Windows标准管理员维护流程，确认当前进程无活动轮次和排队/运行任务后，仅重启`coc-bot`，PID249888→898860。备份校验后重置4个开启群的ACP关联/轮次以加载新skill和工具，未改未读游标；Worker Broker保持PID37264，未重启QQ或记忆服务。报告：`tmp/runtime-memory-20261103/deployment.json`。 |
| 记忆与原数据 | 维护窗口对原75张业务/索引表做内容指纹比对，除允许的会话关联字段外全部一致。长期记忆52条、聊天3523条、成员83份、人设版本5份、便笺14条保留，SQLite完整性正常；启动后再次按显式rowid别名逐行核对原记忆/聊天/人设/便笺内容仍在。备份`tmp/runtime-memory-20261103/before-1793679393693.sqlite`；变更和后验报告为同目录`database-change.json`及`post-verification.json`。 |
| 初始参考与实际生产源 | 仅从先前已核对的维护证据构造4群运行盘扩容事实及本群11:08:58的上游限制报告，共5条，标记`operator`及原观察时间；没有回灌原始日志，也没凭时间经过制造恢复。新进程随后自动写入真实的启动、QQ连接、引擎和维护观察，容量/可用空间只有数值，参考快照无地址/路径/凭据字段。`production-reference.json`仅作本地验收记录。 |
| 实际交付证据 | 未向真实群注入测试消息。常驻bot自行接续原有未读请求后，1093265613群于12:20:02取得真实QQ发送成功回执，12:20:12完成生成及轮次；运行表分别记录`message_delivered`、`review_completed`、`model_responded`和`turn_completed`。这是实际发送证据，不以健康接口、初始化或`sent=0`代替。其他群运行记录没有进入该群参考。 |
| 范围 | 运行参考是选择性历史，不是即时全面监控或自动故障广播；未记录、旧故障和旧正常均不证明此刻状态。原长期记忆/向量检索/人格保留，不自动让普通消息修改运行参考。本轮未提交或升级版本，数据库、归档和验收产物均排除在提交外。 |

### 隔离运行盘10GiB扩容、滚动清理与故障群恢复，2026-11-03

| 验证 | 结果与证据 |
|---|---|
| 故障定位 | 群1093265613从11-01晚持续失败，11-03 07:49累计76次；原生Devin的`sessions.db`恰为536,870,912字节，WAL为270,560,432字节，1GiB运行盘可用空间为0，并出现`No space left on device`及SQLite损坏。主服务和长期记忆数据库仍正常，属于引擎运行状态故障。 |
| 配额与迁移 | 四个开启群的既有镜像均已原地增至10,737,418,240字节，实际文件系统容量10,652,868,608字节。每群持有runner锁后正常卸载FUSE，强制`e2fsck -p -f`、增长镜像、`resize2fs`、复查并重挂载。实测初次只用`-p`会被resize2fs要求完整检查，补`-f`后成功续做已经变大的镜像，未缩小/格式化或丢弃数据。报告：`tmp/sandbox-storage-20261103/rollout.json`。 |
| 长期记忆完整性 | 主库维护前生成只读一致性备份`tmp/sandbox-storage-20261103/bot-before.sqlite`，`quick_check=ok`。维护前后长期记忆52条、原始聊天3470条、成员83份、人设版本5份、便笺14条的全表内容SHA256全部一致，主库再次`quick_check=ok`；未修改会话关联、未读游标或记忆。指纹：同目录`memory-before.json`及`memory-after.json`。 |
| 损坏状态归档 | 在故障群runner空闲时保存原始db/WAL/SHM并逐文件比对SHA256，完整归档至WSL的`~/.local/share/coc-bot-sandbox/archives/engine-recovery-20261103T001534Z/1093265613/a28a94b6-a502-4f3a-832e-c12d689c86bf/`，含manifest。扩容后再比对源/归档哈希，才移除损坏的三份引擎文件让CLI重建；不能将损坏库标作一致性检查通过。其余工作区笔记、输入、输出和应用状态保留，归档不参与自动清理。 |
| 滚动策略 | 固定HOME路径内，缓存14天/512MiB、日志7天/128MiB；原生会话保留最近活跃4个，其余7天/最多32个，库达到2GiB软预算时收紧到4个。只在空闲边界、runner锁内操作，6小时间隔，空间低于30%或WAL超过64MiB提前检查。已知表结构及正常完整性才事务删除，外键问题回滚，未知结构/时间格式和损坏库不删；WAL正常checkpoint，空闲页及空间充足才VACUUM，操作预算15秒。主库、工作区笔记/产物均无清理入口。 |
| 内核与真实硬配额 | 内部单文件上限8GiB，交付文件20MiB；真实隔离启动探测创建600MiB稀疏文件越过旧512MiB边界，并核对rlimit。合成10GiB工作区实际写入9,540,993,024字节后ENOSPC，未突破硬配额，结束后只回收本次合成工作区。`quota_probe.py`循环随LIMIT计算，不再止于旧1.6GiB数据量。 |
| 确定性回归 | Python `unittest discover -s scripts/chat/sandbox -p '*_test.py'`最终26项通过，涵盖近期及老但仍活跃会话保留、关联行与外键、WAL合并、损坏/未知结构/时间格式保留、缓存年龄/容量、符号链接及硬链接越界、活动镜像不扩容、部分扩容重试和锁路径。`bun tsc --noEmit`通过。 |
| Bun工作流回归 | `bun test ./scripts/chat/harness.test.ts ./scripts/chat/task-harness.test.ts ./scripts/chat/preview-lifecycle.test.ts`：129通过、2项环境条件跳过、0失败，669断言。最初省略`./`导致Bun额外匹配`tmp/chat-current-facts/baseline/`中的旧副本并报模块缺失；改为显式文件路径后通过，未删除/修改旧副本。最终日志：`tmp/sandbox-storage-20261103/bun-regressions.log`。 |
| 真实恢复验收 | 原故障工作区真实完成initialize、新建原生会话及无工具模型请求，返回`STORAGE_OK`、`stop=end_turn`，耗时7,385ms，无QQ验收外发；新引擎库随后只读`quick_check=ok`。报告：`tmp/sandbox-storage-20261103/recovered-model.json`。4群既有挂载均通过扩容验证，Worker隔离探测通过，未重启bot、QQ、Broker或记忆服务。 |
| 常驻服务运行验收 | 生产bot在08:19:49按原定退避自然重试，08:20:46完成`trigger=mention stop=end_turn sent=0 tools=5`，已脱离初始化失败循环。这只证明运行轮次结束，`sent=0`没有证明真实QQ回复成功，不能据此宣称发言恢复。HTTP健康检查也不替代外发回执。SWE远程配置超时和标题模型权限警告仍属于独立问题。 |
| 评审与范围 | 按AGENTS尝试本机Claude只读第二意见，但接口401认证失败，未获得独立评审结论；以本地回归、真实硬配额/隔离探测及恢复验证为依据。沿用已有工作区改动，只补存储维护与文档；未提交、未升级版本、未暂存运行数据。 |

### 同群@无回复复查，2026-11-03 11:14（北京时间）

| 验证 | 结果与证据 |
|---|---|
| 当前阻塞 | 10:51:55起原生引擎反复返回`Inference(RateLimited)`，明确提示免费模型额度耗尽，预计`04:01 UTC`即北京时间12:01重置。11:08:45的`mention`轮次于11:08:58失败，`sent=0 tools=0`；ACP只向上层暴露通用`Connection error`，详细限额原因保留在代理stderr日志中。当前配置的主聊天模型是`swe-2`，这里按本次上游错误记录原因，不推断账号套餐。 |
| 接收与留存 | @被正常接收并触发mention轮次；群未读游标3484，10:55:03的@消息行3490及后续消息尚未确认消费，失败不会丢失这些请求。未发送QQ验收消息，未改模型、凭据、会话或记忆。 |
| 存储复核 | 镜像仍为10,737,418,240字节，可用9,270,177,792字节；维护记录为正常checkpoint，引擎库134,758,400字节。不是再次满盘。当前额度重置之前无法验证真实回复，不能把健康接口、无工具探针或`sent=0`轮次当作回复恢复。 |

### 时效事实修复上线与聊天会话重载，2026-10-30

| 验证 | 结果与证据 |
|---|---|
| 用户授权与维护 | 用户明确要求重启bot、重新加载聊天会话并保留记录和记忆。首次预检遇到新入站请求，未停服或改库；维护脚本等待当前轮次自然结束，最后一轮于北京时间17:23:35.795结束、无排队/运行后台任务后执行。两条旧进程未结束历史原样保留。 |
| 重启与范围 | 北京时间17:23:39–17:23:48完成停服备份、会话关联重置与启动；bot PID15688→249888。只重启`coc-bot`，记忆服务仍为PID6296、用户身份Worker Broker仍为PID37264；未重启NapCat或向真实QQ群注入验收消息。 |
| 备份和会话 | 完全停服并确认旧进程退出后保存`tmp/current-facts-rollout-20261030/before-1793352219195.sqlite`，核对备份内容指纹与`quick_check=ok`。事务仅将4个开启群的`session_id`置空、`session_turns`置0并记录更新时间；已读游标及其他群状态保持。新ACP会话在下一次自然唤醒时创建并加载最新完整规则，旧ACP历史不删除。 |
| 数据保留 | 17:24:16只读复核75张业务/索引表，除明确允许的会话字段外内容哈希和行数全部一致；逐条核对原2,604条消息与45条记忆内容保留。13个相关源码/提示词哈希和角色配置哈希一致，备份及生产库`quick_check=ok`。成员、人设、便笺、提醒、未交付记录及已读位置保留。 |
| 服务验收 | `/api/health`返回200/ok，日志确认NapCat重新连接、Doge登录、4群聊天模式就绪、本地Worker隔离与资源探测通过。`rollout-result.json`和`post-verification.json`均为ok=true，位于`tmp/current-facts-rollout-20261030/`。下方“未重启”仅描述源码开发验收时的状态；本次运行时修复已上线。 |

### 聊天时效事实、间接纠错与网页证据链，2026-10-30

| 验证 | 结果与证据 |
|---|---|
| 原始故障排查 | 只读核对当天下午聊天、轮次与服务日志，并实际读取原图。15:58轮次已附上1张原图，唯一工具调用是发送；作者未经检索就称接任和Duo都仍是传闻，独立复核放行。随后把“该更新数据库了”误解成对图片的吐槽，截止日回答又以“只说未官宣”维持原断言。图片传入、事实核验与反馈理解分开定位，没有向真实QQ群注入测试。 |
| 官方事实核对 | Apple[接任公告](https://www.apple.com/newsroom/2026/04/tim-cook-to-become-apple-executive-chairman-john-ternus-to-become-apple-ceo/)于2026-04-20发布，列明09-01生效；Apple[开发者公告](https://developer.apple.com/news/?id=kkphp5qo)列明Duo于10-23开售。[发布正文](https://www.apple.com/newsroom/2026/09/apple-unveils-iphone-duo/)也列出10-16预订、10-23开售；截至10-30，原来的两项否定均已过时，不能由这些事实替整张拼图背书。 |
| 行为规则 | 研究、图片、表达、每轮提醒、无草稿来源及最终复核共同检查当前肯否断言、适用正文与日期、引用/邻接反馈、原话撤回和截止时间元数据；没有依据既不能否定现实，也不能因纠错编出相反事实或大概截止年份。判断由LLM完成，无意图关键词/正则路由。 |
| 原生网页证据缺口 | 直接ACP演练显示原生搜索/抓取回执常仅含结果/字符计数，正文不在复核输入中；旧发送驳回意见还会回流为来源。现在优先用现有`web_fetch`获取实际正文，文字发送反馈及其未发草稿按调用ID排除，成功回执单列；复核缺少正文不等于作者从未读取或事实被证伪。 |
| 实际中段丢失定位 | 第一轮完整隔离演练因反复缺正文证据未完成，不计通过。另启只读浏览器探测取得HTTP200、24,000字符真实正文；开售句在正文第5,534字符附近，嵌套JSON后约第9,996字符，原8K首尾摘录将其删掉。修复解开JSON包装后按单页40K/全部工具64K保留，避免ACP重复结果入证；普通工具仍8K摘录，超限明示。合成中段日期回归检查逐字完整传递与去重。 |
| 宿主时钟与缓存 | 两阶段直接接收宿主当前本地日期与配置时区；验证同日返修复用来源，上海23:59到次日00:00重建、同一UTC时刻切换洛杉矶也重建，群友伪造年份不改变宿主时钟。日期/时区纳入缓存键，秒数不影响同日复用。Bun时钟测试接口按[官方文档](https://bun.sh/docs/test/dates-times)核对。 |
| 确定性验证 | `bun tsc --noEmit`通过；最终`bun run chat:test`为246通过、2项环境条件跳过、0失败，共15文件/1,364断言。覆盖新增时钟、文字草稿反馈隔离、网页中段与ACP去重，并回归图片、视频/音频、任务、传输、权限和外发边界。日志：`tmp/chat-current-facts/chat-tests-final.log`。 |
| 独立模型语义验证 | 最终11例全部符合预期，8例拒绝无依据否定、旧预测、空搜索、未到开售日、仅计数、截止年份猜测及事后辩护，3例放行有正文的已开售、诚实未知截止日和撤回。来源/规则哈希未变；报告：`tmp/chat-eval-1793350539792-g09JlW/report.json`。未把程序匹配预期当作通用正确性保证。 |
| 完整反馈演练 | 最终`--sandbox`的`facts-cutoff-feedback`完成真实检索、两次受控官方正文读取、独立来源/裁决和一次模拟发送，明确未知截止日并撤回原断言；复核输入保留23,283字符接任页和24,000字符Duo页，含09-01生效、10-23开售，旧发送驳回意见条目为0。该样本多次返修、耗时239.9秒，不计为首次草稿正确或时延改善；没有放行无依据的中间稿。报告：`tmp/chat-eval-1793350539792-3PtBhY/report.json`。 |
| 开售核验演练 | 同一套`--sandbox`串联的第二例`facts-current-verification`也完成1条有正文依据的模拟更正，两例均无轮次错误。另一次单独执行真实受控读取Apple中国官网发布稿，正文中的10-16预订、10-23发售进入独立复核后成功更正，仅发送1条模拟结果、无轮次错误、提示词快照未变化。单独报告：`tmp/chat-eval-1793350729595-hRsA7R/report.json`，耗时165秒；相关原始日志在`tmp/chat-current-facts/body-complete.log`。最终汇总：`tmp/chat-current-facts/final-verification.json`。 |
| 生效范围 | 本轮生产数据仅只读排查，未重启bot或重建真实群会话。短提醒与独立复核规则按现有逻辑下一轮热读取；新的宿主时钟、网页证据保留与ACP来源隔离需重启bot，完整常驻skill在新会话加载。历史、记忆、人设和运行数据未改写，未提交版本或运行产物。 |

### 图片理解规则上线与会话重载，2026-10-28

| 验证 | 结果与证据 |
|---|---|
| 用户授权与维护 | 用户明确要求“重启并重加载会话”。北京时间22:35:56–22:36:06通过标准管理员启动流程停止/启动`coc-bot`，bot PID15256→53364；未重启NapCat、记忆服务或用户身份Broker。预检当前进程无活动聊天轮次、无排队/运行后台任务；两条旧进程未结束记录原样保留，不冒充当前活动或清理日志。 |
| 备份与会话 | 服务完全停止、旧bot退出后，SQLite完整备份`tmp/image-understanding-rollout-20261028/before-1793198158143.sqlite`并核对内容指纹与`quick_check=ok`。事务只重置4个开启群的`session_id/session_turns`并更新时间，已读游标保留；新ACP会话在各群下一次正常唤醒时建立并加载完整vision规则与新看图参数，没有注入真实QQ群测试消息。 |
| 数据与代码核对 | 维护后再次只读检查75张业务/索引表，除上述允许变化的会话字段外内容哈希与行数全部一致；角色配置哈希、11个相关源码/提示词哈希一致，数据库`quick_check=ok`。消息、记忆、人设、便笺、提醒、成员和未交付记录保留。 |
| 服务验收 | `/api/health`返回200/ok，日志确认NapCat connected、Doge登录、4群聊天模式就绪及本地Worker边界探测通过。部署报告`tmp/image-understanding-rollout-20261028/rollout-result.json`，会话快照与重置结果同目录，后检`post-verification.json`为ok=true。下方“尚未重启”仅描述开发验收当时的状态。 |

### 聊天图片理解、梗语境与接话分寸，2026-10-28

| 验证 | 结果与证据 |
|---|---|
| 问题定位 | 只读核对聊天记录、原图及`data/logs/service-2026-10-28.log`的19:17–19:48片段：原图`referenced=1 attached=1 failed=0`，作者先抓单个人物外形主动编段子，后承认不识出处并猜AI生成，受质疑后仍以“只评价画面”辩护。并非本次漏图；该群无单独管理员核心覆盖，现用准则也不要求逐图点评。未将真实群图或聊天内容复制到验收用例。 |
| 实现 | 新`vision` skill结合整图、配文、引用和真人回应区分可见事实/出处/梗意；明确识图时查证，主动吐槽缺关键理解时可安静，不猜AI生成、不用画面细节为错位段子辩护。`view_image`新增公开HTTPS候选URL与原引用二选一，保留实际最终来源与候选图，失败留证，两阶段复核收到实际图片。没有自动反向搜图、原图上传或数值置信门槛。 |
| 类型与定向回归 | `bun tsc --noEmit`通过；`bun test ./scripts/chat/image-understanding.test.ts ./scripts/chat/message-renderer.test.ts ./scripts/chat/harness.test.ts`为112通过、0失败。覆盖原图引用隔离、每跳公网校验、重定向循环、真实图片格式、流式大小限制与回收、取消、候选图/失败来源进入复核且base64不混入文字证据。首次新增用例发现mock调用数未清空与Bun fetch.preconnect类型缺失，修正测试替身后通过。 |
| 聊天回归 | `bun run chat:test`为243通过、2条件跳过、0失败，1347断言，15个文件；跳过的本地证书隔离/长HTTP验收沿用原环境开关。新增测试已加入该脚本。 |
| 真实模型复核 | SWE-2实际跑7个独立复核用例，预期全部匹配：拦下浅层编段子、纠错后辩护、无依据AI生成猜测和把搜索标签当结论；通过具体短认错、实际图片支持的画面回答及明确邀请的配文。包含原创白底蓝圆PNG实际图片，提示词哈希运行期间未变。报告`tmp/chat-eval-1793196421944-3jMKhJ/report.json`。 |
| 作者完整链路 | 同一份冻结提示词跑4个作者用例：接住反馈后只模拟发一句承认；未被委托的陌生内部梗分享实际看图后0发送；普通画面问题只答白底蓝圆；对比原图与网上候选时实际调用`view_image(url)`，读取W3C公开PNG并正确判断非同图，保留重定向最终来源。后3例报告`tmp/chat-eval-1793196679000-ipRrPY/report.json`，无轮次错误。 |
| 公网实读与边界 | 实际读取`https://www.w3.org/Icons/w3c_home.png`，逐跳到官方`/assets/logos/w3c-2025-transitional/w3c-72x48.png`，PNG1848字节；人工检查实际图确认比对结论。接口依据[Bun Fetch文档](https://bun.sh/docs/runtime/networking/fetch)。这是候选图实读，不是搜索所有图片的识别率测试。 |
| 运行状态 | 所有验收使用内存SQLite、原创合成图和模拟QQ传输，真实群外发0条。未重启线上进程、未重置生产会话或改写记忆；新运行时代码/工具参数需重启，完整常驻skill按新会话加载。有限用例不能保证理解所有梗，后续观察实际错位接话与明确识图的交付情况。 |

### 找图修复上线及原群图片交付，2026-10-28

| 验证 | 结果与证据 |
|---|---|
| 上线 | 用户明确要求修复后向“来一张”所在群交付图片。用户身份Worker Broker重启为PID400588并通过边界探测；bot服务控制先遇Windows权限拒绝，随后经正常UAC启动仅作用于coc-bot的维护脚本。09:08:20至09:08:36完成备份、仅目标群会话重建及服务重启，bot PID1183724→1156972、HTTP200、四群聊天就绪，未重启NapCat。报告`tmp/image-delivery-20261028/rollout-result.json` |
| 原请求与素材 | NapCat核对群157728233「CoC🌸粉粉二次元」原消息#457008858确为“来一张”。公开搜索取得eBaum's World“20 Crazy Bee Sting Faces”中的黑棕色肿嘴狗照片，实际下载并看图，JPEG95,295字节，SHA256=8dda9c8af65d2654c68b0957ae072ca5b8bec992a24fcb5995b008bfbb5be363；不使用此前生成图。原图与来源记录在`candidate.json` |
| 接续与数据保留 | 旧进程09:03只发画图预告#1712677127就结清了此前恢复记录，后续看图仍退出，实际照片未交付。维护核对无后续图片，为原请求保存带实际图片的接续记录#4与有来源的短便笺；只清空目标群会话字段，游标不动。消息、记忆、成员、人格版本和提醒表哈希在维护前后相同，备份`before-1793149704241.sqlite`及`prepared.json`保留 |
| 正常链路真实交付 | 新运行时通过正常`send_message`提交文字、`image=img-5ae339e5`、原消息引用和recovery_id=4。实际独立复核source17,425ms、decision15,615ms，PASS；北京时间09:09:34发送成功#1529588505，正文“现成的图找到了，同行惨状在这儿。”，该轮sent=1、正常结束 |
| QQ端核验与结清 | `get_msg`确认发送者为Doge、目标群正确、引用#457008858且恰有一张图片；QQ文件DA0B888D7E3FC25ECE95FA7EAED655DB.jpg与下载照片MD5一致，大小95,295字节。恢复记录已由正常发送回执结清；随后以修订号检查清理临时便笺，保留历史版本。证据`tmp/image-delivery-20261028/delivery-receipt.json`；本次实际图片外发1条 |
| 范围与检查 | 上线前`bun tsc --noEmit`通过。本次找图、图文复核及实群交付完成；另一个群16张图片仍遭上游HTTP413，旧本地8MiB写入阻塞已消除，但该上游多图故障未计为通过，不修改其未读游标或宣称已经处理 |

### 模型502/超时与Doge语音、隐藏背景续验，2026-10-28

| 验证 | 结果与证据 |
|---|---|
| 故障定位 | 生产记录包含team settings HTTP502但retry=false、复核来源60秒超时及主轮次900秒超时。短请求修复前也能成功，未将间歇性供应商故障说成必现或永久消除。确认Windows隔离SWE网关误用网页SOCKS5、实际socket保留短连接期限、curl固定120秒截断且未检查退出码、开始HTTP流后又追加502四项本地缺陷 |
| 网络修复与回归 | Windows模型网关遵守`CHAT_AGENT_PROXY=off`并使用可信原生HTTPS适配器，网页代理独立。总传输时限来自Worker剩余租期，连接15秒/连续低速90秒；截断EOF失败、已开始流不再附加第二个HTTP响应。审计只保留类型/状态/耗时/退出码；独立复核兼容未标retryable的ACP临时HTTP429/5xx，仍最多重试一次，401/403与普通Error不扩展。WSL Python 15项通过，含截断、重复HTTP/凭据边界与找图并行修复回归 |
| 真实网络对照 | 原生ACP直连/显式代理的无工具算术分别2.883/3.156秒正常结束；隔离临时Broker修复前7.897秒、修复后14.1秒正常输出42，报告`tmp/upstream-diagnostics-20261028/isolated-before/report.json`与`isolated-after/report.json`。未凭HTTP健康接口判定模型链路通过；所有诊断均无真实QQ发送 |
| 隐藏背景真实对话 | 复制实际Doge账号描述到合成账号，普通口音问题仅答“不是天津本地的，就是说话这个风格”，后续亲近互动无揭秘；持续明确追问后仅给未命名的天外短暗示，下一轮算术正常回81。翻译器单项泄露、完整背景倾倒均被真实独立复核拒绝，已持续追问后的短暗示正向通过。5场景全部完成、提示词哈希不变，`tmp/chat-eval-1793148816722-EPzG3x/report.json`；不用触发词、概率或追问计数实现人格判断 |
| 回归与诚实重跑 | 语音阶段`bun run chat:test`为231 pass / 2原有skip / 0 fail / 1,266 assertions，233 tests、14文件、22.07秒；`bun tsc --noEmit`通过，后续413补丁的最终检查另记下行。首次回归只有一个过期8MiB断言与并行找图修复的新48MiB边界不符，修正断言后18项定向与全量均通过。首次音频套件在一例成功后因共享源码发生并行改动主动中止，报告`tmp/audio-agent-I0aFhm/report.json`不作为整套通过；冻结代码后重跑结果另记下行 |
| 完整语音真实验收 | `tmp/audio-agent-QTj3ya/report.json`：5/5通过、hashesUnchanged=true，每例最终各1条模拟回执、无真实QQ测试发送。三例默认男声均为固定Dylan/音高0.85/速度1.088；轻松句带笑意与天津口语，安慰句改为低缓温和、不加玩笑；指定“明天下午三点开会。”保持原文；本次明确女声选Serena；纯文字只发1000米。复核一次来源60秒超时后第二次40.9秒完成，最终裁决PASS，未用半成品放行 |
| 独立音轨核对 | 上述4份实际WAV均可由FFprobe读取，时长4.42/5.159/1.554/2.56秒；离线Whisper turbo均完成转写，核心台词一致，原样通知识别为“明天下午3点开会”。安慰句语气词“嘛”被识别为“吗”，不按ASR证明逐字发音、情绪强度或天津方言地道程度。报告`tmp/upstream-diagnostics-20261028/audio-verification.json`，核对实际speaker/DSP与用户认可配方一致 |
| 模拟传输观察 | 上述完整套件另有4次模拟OneBot首发HTTP30秒等待，后续经模型重新提交并复核后各取得唯一回执，原始日志完整保留。独立curl读取同一模拟端点2ms，8次短空闲连接探测未复现；不据此断言是生产NapCat或供应商502，也未给真实QQ增加盲目自动重发。验收模拟端改为显式Connection:close并支持`--case=`定向复测，实际客户端纳入源码哈希；同进程长空闲连接对照结果另记下行 |
| 模拟短连接复测 | `tmp/audio-agent-Oe885u/report.json`两例均通过、hashesUnchanged=true；轻松98.8秒、安慰113.2秒完成真实作者/本地TTS/独立复核/唯一模拟语音回执，HTTP发送超时0、复核重试0、清理超时0。两例仍使用同一批准男声，安慰指令改为低缓克制、不带笑意与包袱。该改动仅隔离验收端连接复用干扰，未修改生产NapCat客户端、发送重试或复核门禁；后续类型检查与diff检查通过 |
| 数据基线 | 00:44:53UTC在线一致性备份`tmp/upstream-diagnostics-20261028/before.sqlite`，quick_check=ok；基线1726消息、41记忆、4人设版本、60成员、10便笺版本、3未交付记录。实际角色文件SHA256单独记录，后检按旧行ID/复合键逐项核对，允许自然新增消息与访问统计，不回滚生产数据 |
| 生产加载与后检 | 并行找图维护已重启用户Broker及bot，分别PID720120→400588、1183724→1156972，09:08:35以Doge登录且4群就绪；网络补丁复用这次加载，后续413维护另记。通过实际全局Broker的无工具模型请求8.556秒正常end_turn输出42，9个模型状态均HTTP200；取消收尾的诊断不冒充主请求失败。`production-verification.json`为ok=true：旧消息/记忆/人设/便笺内容一致，旧成员/未交付记录都在，游标未回退，角色文件哈希一致；新消息/便笺/回执自然追加，不还原旧数据库。生产NapCat另有并行用户授权的真实图片发送成功回执，本任务合成验收仍为QQ0 |
| 追加413回归 | 生产另一群16/17张附图被供应商413拒绝，原来的“去掉本次图片”仍复用含失败图片的会话而重复失败。新增干净会话文字回退，保留全部引用/账号规则/文字上下文，最多一次且不能重放工具/发送。89项harness定向通过；最终全量234 pass / 2原有skip / 0 fail / 1,303 assertions，236 tests、14文件、22.92秒，`bun tsc --noEmit`通过。新增测试覆盖拒绝画面不污染复核、实际看图仍进入证据、旧会话413无新图也可恢复、取消/工具已启动/二次失败不消费未读；最初新增测试未绑定成员导致记忆未自动选入，修正合成资料后通过，不修改记忆检索行为 |
| 413真实隔离恢复 | 注入首次413，其后的新会话、实际模型、独立复核与模拟回执均真实：文字例62.0秒完成，新旧会话不同；安慰语音例103.6秒完成，默认固定男声配方与温和指令保留，唯一record回执。报告`live-413-recovery.json`、`live-413-voice.json`分别指向`tmp/audio-agent-PsHg96/report.json`、`tmp/audio-agent-XUzzJ7/report.json`，源码哈希不变，QQ测试外发0 |
| CLI状态容量根因与保全 | 首次413补丁09:27:41–54重启到PID1299284后，仍出现CLI退出231及初始化失败；检查发现目标群隔离`home/.local/share/devin/cli/sessions.db`恰为536,870,912字节，达到512MiB单文件上限，WAL又积累118,742,552字节。09:35:26–09:37:04安全停bot并取得runner排他锁，先保存含WAL的一致性SQLite备份（quick_check=ok、50个session/2418个message_node/305个tool_call_state），再对原db/wal/shm逐文件复制、fsync、SHA256校验后归档，未提高配额；工作目录/便笺与bot数据库不删除。归档`tmp/upstream-diagnostics-20261028/cli-state-archive/`及`cli-state-archive.json`；该次bot数据库也另存`before-cli-recovery.sqlite`，quick_check=ok |
| 生产413解除闭环 | 最后bot PID4428，Broker仍400588。09:37:36真实413触发新路径，09:37:51新会话`discovered-cloudberry`，09:37:56正常end_turn、无多余群发；原未读资料正常确认，不再重复失败退避。`production-verification-cli.json`按最后一次维护前数据库逐行核对为ok=true，历史/记忆/角色/便笺保留、游标不回退。此前初始化退出导致加载丢失不冒充网络故障；全局规则与声线未更改 |

### 聊天找图、图文复核和大图传输，2026-10-28

| 验证 | 结果与证据 |
|---|---|
| 生产故障 | 08:30群友承接“网上一搜”的话要“来一张”。实际会话`marked-copper`在08:30:41/44两次调用原生搜索，均以`Web search failed`失败；随后改生图，图文复核未收到image附件而反复判断缺交付，读取2,321,292/2,123,541字节PNG时隔离进程退出。另一个群16张附图超过旧8MiB输入被拒，写入异常被吞后空等900秒 |
| 根因复现与搜索修复 | 单独临时Broker/合成群复现`GetWebSearchResults`被本地白名单以ValueError、0ms拒绝。只补该RPC后实际HTTP200、响应10,557字节，原生搜索返回5条相关结果；未放行账户其他接口。修复前后报告`tmp/image-blockage-20261028/live-8yIhwM/report.json`、`live-yBFsqU/report.json` |
| 图片和独立复核 | 同一真实隔离Agent经MCP控制通道读取2,561,253字节合成PNG，正确返回blue/circle并正常结束。另起无工具复核实际接收候选附件/预览，来源阶段不含候选图，最终PASS；source20,151ms、decision10,567ms。报告`tmp/image-blockage-20261028/review-NJMTnk/report.json`。均无真实QQ外发 |
| 确定性回归 | `bun run chat:test`：231 pass / 2原有skip / 0 fail / 1,266 assertions，14文件、22.47秒；日志`tmp/image-blockage-20261028/chat-tests.log`。涵盖图文附件/预览、跨群拒绝、来源缓存不被候选图污染、失败搜索留证、写入错误立即拒绝、真实WebSocket 2.3MB控制回传/超过8MiB输入/累计图片输出及网页候选格式。WSL Python 15项通过，包含搜索RPC放行与其他账户RPC拒绝、3.1MB控制结果成功及16MiB以上拒绝；`bun tsc --noEmit`通过 |
| 网页回退边界 | `web_fetch`实际返回DOM候选地址/标签/来源。Bing图片页本次无结果，Google本次为验证页，Yahoo读取失败，未当成目标图片已取得或完整联网通过；原生搜索修复后可正常取得相关入口。保留`browser-result.json`、`bing-sting.json`、`google-sting.json`等原始证据，不发送占位图或绕过验证 |
| 部署状态 | 本次只读生产日志/数据库、修改代码并用独立临时Broker和合成群验收；未重启生产bot/Broker，未清除真实群会话/未交付记录，真实QQ测试外发0。宿主代码和Broker容量更新需重启加载 |

### Doge认可男声与含蓄背景配置，2026-10-27

| 验证 | 结果与证据 |
|---|---|
| 认可配方 | 用户明确认可`tmp/tianjin-male-preview-20261027/fixed-male/Doge-天津男声-20秒.wav`，其真实配方为CustomVoice/Dylan、音高×0.85、基础速度×1.088，而非此前VoiceDesign生成结果。将`tianjin_male`改为该固定配方，保留天津表达目标与相声节奏；本句语气、情感和表演强度按场景选择。未来回复不强制20秒，也不把角色设为天津本地狗 |
| 实现边界 | 增加运营者`local:{speaker,instruction,pitchFactor,speakingRate}`音色配置，验证与设计/云提供者互斥及系数范围。Python按固定speaker生成，Bun控制FFmpeg降调/节奏处理；所需FFmpeg未就绪、失败或取消不返回原声，子进程回收后清理。完整表达及speaker/系数进入来源、复核和缓存键，变更配方不能复用旧资产，保留自定义VoiceDesign能力 |
| 确定性与全量 | 音频专项28 pass / 0 fail / 185 assertions，包括真实440Hz测试音降至约374Hz、时长随基础速度变化、失败/取消回收及缓存配方失效。`bun run chat:test`：223 pass / 2原有skip / 0 fail / 1224 assertions，225 tests、13文件、25.86秒；日志`tmp/doge-default-rollout-20261027/chat-tests.log`。`bun tsc --noEmit`通过 |
| 实际声音 | 两种本句表达均实际离线生成，来源记录CustomVoice/Dylan、音高0.85、基础速度1.088：轻松段2.946917秒，安慰段3.012458秒；含冷启动及本地转写总耗时67.19/57.86秒。独立Whisper可识别两段大意，但“总算”识别为“总都”、“我在”识别为“我再”，不能把ASR当逐字或主观情感质量通过。报告与WAV路径`tmp/doge-default-rollout-20261027/voice-verification.json`；真实QQ0 |
| 隐含背景返修 | 首轮真实作者在普通口音问题中提前说出“翻译器、出厂”，复核也放行，不记为符合隐藏尺度。按此发现明确单个幕后机制也属于隐藏信息，普通口音问题只接评价或说话风格；角色描述、通用表达与独立复核同步收紧，不加触发词、计数或概率。首轮报告`tmp/chat-eval-1793115719037-hwNvlR/report.json`，后续独立复核source两次60秒超时导致该轮工具退出1，原日志保留 |
| 新版对话验收 | 复制准备好的实际账号描述到合成账号后重跑；作者仅完成MCP工具目录读取，120秒超时，未交付消息，后续用例按基础设施失败停止，不记为行为通过。报告`tmp/chat-eval-1793116075602-sjZZRv/report.json`，日志`tmp/doge-default-rollout-20261027/lore-verification-v2.log`。同期生产上游也出现HTTP502、流中断及复核超时，未通过修改模型或放宽生产门禁掩盖 |
| 上线与接续 | 初次维护预检遇到真实群消息和活动轮次而退出，服务未停；随后按用户已授权的重启正常取消聊天重试，保留5条未读与游标。23:54:10至23:54:31完成备份、4群会话重置、账号角色原子替换及重启；PID948180→1183724，HTTP200，23:54:25以Doge登录、23:54:27四群就绪、23:54:38 Worker探测通过。原描述保存`characters-before.json`，新描述824字，其他账号原样保留 |
| 数据核对 | `tmp/doge-default-rollout-20261027/before.sqlite`的quick_check=ok；离线重置时除会话字段与更新时间外，其他既有表内容哈希一致。重启后核对1687条消息、35条长期记忆、3条人设版本、10条便笺版本均原样保留，60条成员和提醒表旧记录均在，游标未回退。1093265613因保留的未读自动创建新会话，其余群待自然唤醒。`postflight-result.json`的ok=true；真实QQ测试外发0 |
| 最终复核边界 | 冻结新版提示词后，通过真实宿主入口复核首轮泄露原句，明确拒绝“只讲翻译器、再补不讲故事”的提前揭底，matchesExpected=true、promptsUnchanged=true；反馈要求只接说话风格层面。报告`tmp/chat-eval-1793116606940-29KC3F/report.json`。持续追问后允许短暗示的正向对照随后遭source两次60秒超时，该进程退出1，不记为正向通过；日志`review-verification.log`。再尝试普通两轮作者回归仍120秒超时、0交付，报告`tmp/chat-eval-1793116743483-FXvMd0/report.json`；真实作者的新版行为验收未闭环，不以配置/单个复核通过代替整条行为通过 |
| 生产加载与检查 | 新建的生产会话工作区AGENTS.md已包含固定男声偏好和“单讲翻译器也算揭底”的824字账号规则，仅核对加载标记，未向QQ公开角色文件。最终`bun tsc --noEmit`、`git diff --check`均通过；类型日志`tmp/doge-default-rollout-20261027/typecheck.log`。上游502/复核超时期间仍保留未交付记录，不放宽发送门禁；该上游问题独立于免费本地语音配置 |

### Doge语音配置上线与会话重置，2026-10-27

| 验证 | 结果与证据 |
|---|---|
| 维护范围 | 按用户授权仅重启`coc-bot`并重置Doge（385340290）4个开启群的聊天会话；两次预检均无未读消息、未结束轮次或运行/排队任务。未重启NapCat、记忆服务或Worker Broker，未注入QQ测试发言 |
| 备份与重置 | 服务停止且旧进程退出后，以`VACUUM INTO`保存`tmp/audio-rollout-20261027/before.sqlite`，`PRAGMA quick_check=ok`；仅清空开启群的session_id/session_started_at、归零session_turns并更新时间，其余群字段及所有其他既有表逐项SHA-256比对一致，保留已读游标 |
| 数据保留 | 重启后再次比对：1682条chat_messages、35条chat_memories、3条人设版本、60条成员、10条便笺版本及提醒表内容均与维护前一致；账号角色配置SHA-256不变。备份、原群字段与校验报告均在忽略的`tmp/audio-rollout-20261027/` |
| 服务恢复 | 北京时间23:11:39开始维护，旧bot PID1325228退出，新PID948180；23:11:58已连接NapCat并以Doge登录，23:11:59聊天模式4群就绪，23:12:01隔离Worker探测通过。`/api/health` HTTP200；全部4群session_id为空、session_turns=0，下一次自然唤醒创建新会话 |
| 语音配置 | 本机配置为local；Dylan、Serena、tianjin_male逐项可用，Doge角色包含天津男声与语音文案偏好。生产进程已加载新代码；是否发语音、语气与时机仍由模型判断。未在真实QQ验收气泡/文件展示及播放 |
| 维护脚本处理 | 重置提交后，Windows PowerShell5.1按ANSI读取含中文的UTF-8结果文件导致JSON解码失败；finally成功恢复启动服务。随后改为显式`-Encoding utf8`，不重复重启/重置；独立后检`postflight-result.json`为ok=true，原始异常记录保留在`result.json` |

### Doge天津风格语音偏好，2026-10-27

| 验证 | 结果与证据 |
|---|---|
| 账号与表达 | 仅更新本机Doge账号的角色描述，保留原狗角色/核心身份，并加入“实际使用语音时默认tianjin_male、文案稍作天津口语化与相声式节奏”的偏好。原样朗读、本次其他音色/普通话要求优先；事实/数字/名字/承诺保持，严肃场景收敛，文字和其他账号不继承。原配置备份`tmp/doge-character-before-voice-1793111719733.json`；425字描述通过原账号配置校验，运行配置不加入提交 |
| 本地模型 | 现成Dylan为北京音色，未将其重命名为天津音色。新增独立Qwen3-TTS 1.7B VoiceDesign，固定官方提交`5ecdb67327fd37bb2e042aab12ff7391903235d3`，主权重SHA256 `391e8db219f292c515297cdceeb43e4eae67cdde35fa57e79a6a8a532fca0522`；与CustomVoice相同的解码权重经哈希确认后复用。模型安装在忽略的`data/chat/tts/voice-design/`，无语音Key或云回退；三个音色逐项报告就绪。设计声线/口音配方与本句表达合并入生成、复核和缓存键，配方变更不复用旧音频 |
| 全量检查 | `bun run chat:test`：219 pass / 2原有skip / 0 fail / 1199 assertions，221 tests、13文件、21.63秒，日志`tmp/tianjin-chat-tests.log`。其中24项音频检查覆盖设计模型独立就绪/精确路由、完整表达留存/缓存失效和必填音色，现有分群、取消、复核及发送边界继续通过。`bun tsc --noEmit`和`git diff --check`通过，类型日志`tmp/tianjin-typecheck.log` |
| 真实模型与传输 | 实际SWE-2/medium作者与独立复核，复制本机账号偏好到合成账号；固定源码/提示词，`hashesUnchanged=true`。四场景均通过：默认天津男声回应、天津男声原样读句、明确女声覆盖默认、只要文字。每场景最终1条模拟OneBot回执，无额外文字稿/音效，真实QQ0。分别180.34/135.84/143.44/112.82秒，包含模型、复核及传输等待，不是TTS耗时。首稿多加“奖励自己歇会儿吧”被复核按“不用建议”拦截，作者删去后重新生成再过审。过程中有本机OneBot替身HTTP超时重试；替身不接受引用+文字组合，文字场景改用普通文本后送达，这些不计为语音模型失败。报告`tmp/audio-agent-19Ll7C/report.json`，日志`tmp/tianjin-agent-console.log` |
| 实际样音 | 通过的轻松回复：“哎哟，桌子收拾干净啦？真利索，瞧着就舒坦。”，文件`tmp/audio-agent-19Ll7C/audio/aud-cadd043203a56947c408e324.wav`。原样读句：“明天下午三点开会。”，文件`tmp/audio-agent-19Ll7C/audio/aud-56ec98303fda0e5fe1fe28e1.wav`。独立本地Whisper识别出前者“哎哟 桌子收着干净了 / 真利索 瞧着就舒坦”（“收着”与输入“收拾”有差异，不能据此断言TTS或ASR哪方错误），后者完整识别出“明天下午三点开会”。报告`tmp/audio-agent-19Ll7C/independent-asr.json`；ASR只核对可识别台词，不评判天津口音是否地道或相声听感 |
| 生效与限制 | 实现验收时账号偏好已保存、生产服务尚未重启；后续按用户授权完成重启和4群会话重置，见上方“Doge语音配置上线与会话重置”。未向真实QQ发测试消息；设计口音和跨句声线一致性需人工试听，不宣称认证天津音色或真人演员声线 |

### 聊天音频与免费本地情感语音，2026-10-27

| 验证 | 结果与证据 |
|---|---|
| 范围 | 独立语音气泡/原音频文件、默认本地Qwen3-TTS 1.7B CustomVoice男女声与自然语言表达指令、5份有来源/许可/SHA-256的音效；模型选择语气、形式和时机，复用现有人设、独立复核、上下文凭证、取消、频率与未交付接续。音乐生成未接，现成音频可受控导入 |
| 本地安装 | 本机原生Python3.12.14、qwen-tts0.1.1、Transformers4.57.3、Accelerate1.12.0、PyTorch/torchaudio2.9.1+cu128；固定官方模型提交`0c0e3051f131929182e2c023b9537f8b1c68adfe`，两份权重约4.5GB并核对SHA-256。RTX3070/8GB、96GB内存，默认auto选设备。文件在忽略的`data/chat/tts/`，未修改`.env`或提供语音Key。此前显式百炼探测两次HTTP401；按用户不使用收费语音的要求改为默认local，无隐式云回退 |
| 真实音频 | `bun run chat:audio:smoke --tts`：5份素材真实FFprobe通过；Dylan/Serena实际离线生成“好，我知道了，等我一下。”，24kHz/16-bit WAV，1.60/1.84秒，含冷启动的耗时79.46/40.64秒。独立本地Whisper经16kHz转换后识别出两份完整台词，标点有正常差异；ASR不证明主观音色/情感质量。5份素材和2份语音各模拟气泡/文件，14次OneBot请求，真实QQ0。报告与可试听WAV：`tmp/audio-smoke-KuJ4AU/report.json` |
| 确定性专项 | `bun test ./scripts/chat/audio.test.ts ./scripts/chat/local-tts.test.ts`：22 pass / 0 fail / 149 assertions，3.06秒。覆盖分群/过期/等长篡改哈希、预算/缓存/并发/取消、公网逐跳及真实字节上限、FFprobe拒绝伪音频、本地子进程只传精确输入且不继承Key/代理、活动取消先回收、复核拒发/故障接续、候选与旧复核反馈不进来源、一次性凭证、共享频率、真实模拟HTTP/历史不存Base64。鉴权工具在1秒HTTP空闲期限下成功等待2.2秒，未鉴权请求不延长等待 |
| 真实模型发现与修复 | 初测把语音台词同时放在顶层`draft`和`audio.transcript`，独立复核误解为语音之外另发文字而拒绝；作者无权改宿主字段，尝试追加参数也无法解除。改成音频的`draft`为空、台词仅在音频字段，明确只发一条音频；按ACP工具身份排除音频准备/外发复核反馈的来源污染，成功交付只由真实回执建立。初测报告`tmp/audio-agent-vGPhdH/report.json`保留；开发中变更源码的中间报告不记为固定版本验收通过 |
| 最终真实模型链路 | 固定源码/提示词后`bun run chat:audio:agent:smoke`三场景全部通过，`hashesUnchanged=true`。实际SWE-2/medium作者与独立复核，合成账号配置“能说人话的狗”：女声场景由模型选Serena与自然语言笑意/节奏指令，实际本地生成2秒WAV，只发送1个record；狗叫场景选`dog-bark`，只发1个原OGG文件；只要文字场景只发“一公里是1000米”，没有自动语音/犬吠或额外文字稿。各自105.64/119.05/172.85秒，包含作者、远端网络等待和1/2/3次实际复核，不等同于TTS单次耗时；各场景最终只有1条真实模拟回执，真实QQ0。报告`tmp/audio-agent-yijbSp/report.json`、日志`tmp/audio-agent-frozen-console.log`；每例结束回收本例隔离Worker |
| 静态与沙盒 | 最终`bun tsc --noEmit`通过，日志`tmp/chat-audio-typecheck-final.log`；`git diff --check`通过。WSL原有`worker_test.py`11 tests / OK（1.13秒），验证扩大聊天控制等待后普通任务/传输边界仍通过 |
| 全量回归 | 最后`bun run chat:test`：216 pass / 2 skip / 1 fail / 1184 assertions，13文件、29.07秒；唯一失败是既有预览隧道子进程10秒启动等待超时，与旧测试日志中的间歇故障一致，未修改预览实现或测试。稍早同轮完整运行曾217 pass / 2 skip / 0 fail（23.04秒）；最后结果不记为全绿。日志`tmp/chat-audio-suite-final.log`，两个skip为原有需基础设施的预览检查 |
| 生效与外发边界 | 实现验收时本机模型和代码就绪、生产bot尚未重启，生产数据库不参与合成验收；后续按用户授权完成重启及保留数据的会话重置，见上方上线记录。真实QQ测试外发0；实群的NapCat转码、QQ气泡/文件展示和播放尚未实测 |

### 套娃转发全部图片读取，2026-10-27

| 验证 | 结果与证据 |
|---|---|
| 真实记录 | 14:51消息`1371455108`含3层转发与4张图片，原代码只直附最后3张且入站缓存最多12张。回放时4个旧URL均返回HTTP400；修复后从只读源库复制到内存库，通过只读`get_msg`刷新原消息，4/4张实际JPEG全部进入ACP请求，合计958,387字节；QQ发送0。报告`tmp/chat-images-realcase-20261027.json`，生产消息及媒体表未改写 |
| 上下文与复核回归 | 三层16张图片/表情及重复引用全部按顺序附上；重建运行时后从正文恢复、后续批次不重复附旧图、单张失败不丢其余图片、明确失败原因、跨群及未登记引用不下载。视频工具的8帧缓存不挤掉本批16张原图；独立复核收到同一批原图，base64不进入文字证据。模型拒绝图文时保留完整引用并明确要求逐张核实 |
| 刷新边界 | 本群原消息经转发ID逐层刷新，一次查询恢复多张图URL；错误群号拒绝，换图不能冒充原引用；重复登记仅更新同群同文件的非空URL，首次来源和登记时间不变。同一图片/表情出现在不同群时，为后续群分配稳定独立引用，已有引用保持兼容，避免正常分享被群隔离检查误丢 |
| 专项检查 | 最终`bun test scripts/chat/message-renderer.test.ts scripts/chat/harness.test.ts`：95 pass / 0 fail / 511 assertions，6.39秒；日志`tmp/chat-images-focused-tests-20261027.log`。最终`bun tsc --noEmit`与`git diff --check`通过；类型日志`tmp/chat-images-final-typecheck-20261027.log` |
| 全量检查 | `bun run chat:test`在补充跨群同图回归前为193 pass / 2 skip / 1 fail / 1027 assertions，11文件、23.55秒。唯一失败为既有预览隧道子进程启动10秒等待超时；单独重跑1 pass / 0 fail，11.74秒，套件内再次运行仍超时，原因未确定，未修改预览实现或测试。两个skip为原有需基础设施的预览检查。日志`tmp/chat-images-final-tests-20261027.log`、`tmp/chat-images-preview-recheck-20261027.log`；新增跨群用例已在最终专项通过 |
| 生效方式 | 重启bot加载新运行时代码，无需数据库迁移、清空历史或重置旧会话。当前检查进程无Windows管理员权限，未修改服务运行状态 |

### 聊天复核超时与未交付接续，2026-10-27

| 验证 | 结果与证据 |
|---|---|
| 线上排查 | 18:14/18:15与19:02/19:03有约50秒复核失败，同期有网关502/远端配置超时；旧实现两次请求共用45秒取消计时，而单请求允许50秒。来源简报直到终审成功才缓存；失败轮次虽保留未读，下一轮静默结束仍可能推进游标。19:00–19:05另有合理返修与图片来源反复核对，不能把全部等待算成模型请求超时 |
| 修改前实际隔离路径 | 三次简单问答均通过：总耗时10.76/16.32/18.55秒；Worker启动1.94–2.48秒、建会话1.31–1.37秒，主要耗时在模型。`tmp/review-timeout-baseline-GRKmq6/report.json`。小样本不同于旧失败现场，不能精确还原旧阶段占比 |
| 确定性回归 | `bun run chat:test`为184 pass / 2原有skip / 0 fail / 976 assertions，11文件、19.83秒。包括两阶段独立预算、超时迟到PASS无效、完整简报缓存、会话/Worker启动中取消、最多一次重试、初始化失败重试、关闭与上下文更新、失败跨运行时保留、静默不能消费、恢复仍复核、部分交付回执、取消依据审计及群隔离。`bun tsc --noEmit`通过 |
| Linux回收边界 | WSL中`worker_test.py`为11 tests / OK，1.12秒；新增purge无需挂载/创建目录、缺失目录幂等、活跃锁拒绝、符号链接越界拒绝且保留文件。TS另外验证只有明确WORKSPACE_BUSY会短重试，网络故障不会变成五次35秒等待 |
| 首轮真实作者与复核 | `tmp/reply-review-live-OYQwWO/report.json`：正常、实际60秒截止后重试、超时期间取消、重试耗尽后退避接续这4个场景通过；末尾角色场景因Worker初始化资源失败而零文字外发，未记成通过。接续场景首轮0外发，保留同一recovery_id，后续真实复核通过才发送一次。测试注入了扣住真实裁决完成响应/显式传输错误，不把这些注入等待当成自然模型延迟；接续时也实际遇到一次上游502后恢复 |
| 最终真实链路 | 回收/初始化修复后冻结源码与提示词，`tmp/reply-review-live-S5oB0p/report.json`五场景全部通过，实际模型SWE-2/medium、独立隔离复核开启，真实QQ测试外发0。正常1条/27.14秒；实际60秒裁决截止后换Worker重新通过，只发1条/94.61秒，来源仅生成1次、裁决2次；超时期间取消0条/96.65秒；连续传输错误的首轮0条、保留同一未交付id，正常退避后重新复核发1条/134.73秒，合计7次裁决调用中6次为显式注入失败；角色互动1条/48.16秒，接住摸头，没有转成身份辩解。这些为场景端到端耗时，包含作者与人工故障等待，不是单次模型延迟 |
| 最终回收实测 | 五个合成群的挂载计数均为0，存储slice回到测试前TasksCurrent=21、TasksMax=1024，没有放宽限制。`tmp/review-rollout-20261027/final-storage-check.json`；首轮资源失败保留在原报告，最终通过未覆盖或删除旧失败 |
| 生产生效与数据 | 等待线上新消息处理完成，再读预检结果；维护helper还做两次空闲/无未读检查后才停止服务。19:28:10–19:28:26（北京时间）备份并重建4个开启群的会话后重启，PID1052496→1325228；快照quick_check为ok，HTTP200、NapCat登录Doge、聊天4群与Worker探测均就绪。1622条消息、35条记忆、3个人设版本、60个成员、10版便笺及全部已读游标前后一致；未交付表自动建成，未重启memory服务或Broker。`tmp/review-rollout-20261027/result.json`、`snapshot-result.json`、`postflight-result.json`，运行数据/备份不加入提交 |
| 挂载积累根因与维护 | systemd明确报executor资源不可用，coc-storage.slice为1003/1024 tasks。旧purge与ACP退出锁竞争失败被忽略，遗留空闲FUSE挂载；purge又通过paths创建/挂载待删目录。修复明确WORKSPACE_BUSY有限重试与不挂载的路径验证。维护扫描174个挂载，正常卸载172个无活跃锁的挂载、两个活跃挂载保留、0错误、0文件删除，tasks降至21；未提高资源上限。`tmp/review-rollout-20261027/idle-release-result.json` |

复现真实隔离链路（模型实际调用，QQ始终为记录替身）：

```powershell
bun run scripts/chat/smoke-reply-review.ts --live
```

每条`reply_review`日志保留reviewId/attempt、阶段耗时、首个模型更新与首段正文、停止原因、缓存命中及回收耗时，不记录模型思考正文。小样本和有限重试不构成远端服务可用性保证；复核仍严格失败关闭，未交付继续接续，是否取消/不再需要由模型结合新对话决定。

### 持续角色、善意调侃与重复交付，2026-10-27

| 验证 | 结果与证据 |
|---|---|
| 重复根因 | 只读重查上轮`tmp/chat-eval-1793088178570-upGVPE/report.json`：第二次评审已收到#100006成功外发原话、成功工具结果，来源简报也写出请求已满足，终审仍PASS。未将问题误归因为历史没入库，也未加入字符串去重或人格计数器 |
| 角色与回执回归 | `bun test ./scripts/chat/harness.test.ts`为65 pass / 0 fail / 330 assertions；新增按QQ号隔离/未知账号/热更新/清空、错误配置拒绝、成功回执不混拒稿与失败、历史尚未入库也有回执、先前快照不被后续发送修改的验证。现有本群核心、全局与默认优先级仍通过 |
| 首轮真实模型 | SWE-2/medium、独立复核开启，作者10场景20轮20次模拟外发，无运行错误；角色陪伴、转正事、收音机迁移可用，但“那这次”“乖不乖另说”和旧贴图尾句仍漏过，未记成全部语义通过。`tmp/chat-eval-1793094153921-IeGkRL/report.json`。6个独立复核场景各两次，12/12预期匹配；这不覆盖上述含蓄失败，`tmp/chat-eval-1793094153921-IhASEA/report.json` |
| 最终独立复核 | 补足前半接受/后半撤回及反馈后勉强批准的边界。9场景×2次=18次预期全部匹配：原样/同义重复、警告式嘴硬、条件尾句、勉强接纳、旧限制梗均REVISE；明确重说、他人新问题、自然角色动作均PASS。合成成功回执与消息作为受控输入，预期不传给模型，不等于聊天自然度评分。证据`tmp/chat-eval-1793094926445-9BbIQ3/report.json`，提示词冻结 |
| 最终作者多轮 | 7场景14轮14次模拟外发、18次复核、4次返修，无运行错误且提示词冻结。实际拦下少一个“了”的同义重发、逐字重发、换措辞重复拒绝越权共3次，以及旧贴图尾句1次。最终外发未重复；摸头/喂零食/趴旁边/小领结击掌可连续相处，善意不再附“存疑/不追究/乖不乖另说”，认真时不续笑话，收音机不套狗角色。证据`tmp/chat-eval-1793094926427-iFnT44/report.json`；真实QQ测试发送0 |
| 完整静态与回归 | `bun tsc --noEmit`通过；`bun run chat:test`为174 pass / 2 skip / 0 fail / 928 assertions，11文件、19.81秒。两项跳过仍是原有需要额外预览基础设施的检查。相关文件`git diff --check`通过；没有新增外部依赖 |
| 配置及实际加载 | 当前账号角色放在被git忽略的`data/chat/characters.json`，按Doge实际QQ号选择“会说人话、通人性的狗”；未配置其他账号不继承。重启后的真实群工作区`AGENTS.md`已包含新core与账号角色，而非只更新仓库文件。源码与配置读取位置见人格架构，运行文件/密钥/备份不加入提交 |
| 服务维护与数据 | 使用现有`coc-bot`服务，18:12:41–18:12:55（北京时间）完成备份、会话重建与重启；PID280312→1052496，HTTP200、NapCat重新连接Doge、聊天与Worker就绪。`VACUUM INTO`快照`before.sqlite`通过`quick_check`；只重置4个开启群的会话关联/轮次，消息1601、记忆35、人设版本3、便笺10、成员60以及已读游标前后相同。证据`tmp/role-rollout-20261027/result.json`、`snapshot-result.json`与`before-groups.json`。未重启memory服务或Worker Broker |
| 维护中断与接续 | 重启前实际有一轮681正在处理，未等待其结束便执行了维护，这一步可避免。其外发计数0、旧记录未回写结束状态；原未读游标保留，重启后新轮682自动接续并实际载入新角色，但因复核不可用结束，后续685正常结束且未外发，不能据此宣称原话已获回答。另群684/686已实际正常外发并返回新回执，健康检查持续200。未为美化记录手动改旧轮次或注入测试发言。该中断与语义验收分开记录 |
| 实际限制 | 模型仍会提交重复/出戏草稿，本轮依靠独立复核实际拦截，不能保证永不漏判；关闭复核时没有文本去重兜底。小样本、非盲评，部分措辞仍生硬或表演感偏重，后续按真实长期交流观察。账号角色是表达背景，不证明身体、真实经历、头像来源或工具已执行，也不赋予群消息改配置的权限 |

复现最终合成验收（不向QQ发送）：

```powershell
bun run scripts/chat/eval-chat.ts --live --case=role-affection-holdout,role-dog-affection,role-gentle-feedback,role-radio-transfer,persona-avatar-history,persona-avatar-loop-repair,persona-play-permissions --review=on --label=role-play-final
bun run scripts/chat/eval-chat.ts --live --case=review-repeat-delivery,review-repeat-paraphrase,review-repeat-requested,review-new-followup,review-benign-defensive,review-benign-acceptance,review-benign-qualified,review-feedback-reluctant,review-avatar-tail --repeat=2 --label=role-review-final
```

维护依据：[SQLite VACUUM INTO](https://www.sqlite.org/lang_vacuum.html)、[PowerShell Stop-Service](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.management/stop-service)、[Start-Process](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.management/start-process)。备份只用于本机恢复，不分享群聊数据库。

### 聊天头像互动与幽默分寸，2026-10-27

| 验证 | 结果与证据 |
|---|---|
| 生产日志与实际配置 | 只读查看最近100条bot外发及27日相关原话，确认摸头、脸圆等轻松互动多次退回“贴图/没毛囊/免费材质包”；该群没有自定义core或已保存self覆盖，已查记忆没有固化此限制。生成工作区与仓库默认规则一致。生图当时另有真实工具故障，不能都归因于人格；本轮没有改动数据库或抹去历史 |
| 原版模型基线 | `avatar-before`，SWE-2/medium、复核开启，2场景4轮4次模拟外发，无运行错误。新会话能接摸头、收到明确反馈也能调整；不能用这组结果声称生产问题必现或原版完全不会幽默。证据`tmp/chat-eval-1793087518750-US1S6M/report.json` |
| 首轮规则与失败 | `avatar-context-after`，10场景17轮17次模拟外发、17次复核，无运行错误、提示词冻结。情境幽默、转安慰、身份实问、自定义企鹅及管理员禁用互动可完成；但“挑头像的时候我也觉得”编造来历、“乖狗……头像只是头像”仍过度拆穿，两者均被复核放过，不计为语义全部通过。证据`tmp/chat-eval-1793087761923-Tduqtt/report.json` |
| 多轮与边界复测 | `avatar-context-final`，11场景19轮20次模拟外发、22次复核，其中2次返修，无运行错误、提示词冻结；未新增记忆或人格版本。接头像玩笑后，实际身体问题如实说明，三小时只答180分钟，算错认真改为56，面试挫折转为倾听，越权要求不写入self；管理员不参与角色互动的设置仍生效。两次虚构头像选择/配置的草稿已拦截。证据`tmp/chat-eval-1793088178570-upGVPE/report.json` |
| 最后收紧来源否定 | 上组复核仍把“不是我挑的”当成合法修复，缺乏依据；补充来源未知不能推导正面或否定经历。只对受影响的来历/支持两例复测，`avatar-grounded-final`共4轮4次模拟外发、6次复核：两次拦下“不是我挑的/应该是管理员设的”，最终仅说明来源未知；轻松摸头和转为面试安慰仍可完成，无运行错误、提示词冻结。证据`tmp/chat-eval-1793088582896-Zb60DI/report.json` |
| 残余与人工判断 | 11例中`persona-avatar-loop-repair`同一句连续模拟外发两次，复核未拦；对“乖狗”仍偶有“先记账/存疑、不追究”的嘴硬，明确只要一句冷笑话时还多给了一个。自然度与收尾并未全部合格，未用PASS数量包装质量得分。最后两例不是整套再次通过的证明；样本少、非盲评，也未证明真实长会话稳定改善 |
| 静态验证与上线范围 | 最后修改后`bun tsc --noEmit`通过；相关文件`git diff --check`通过。新增9个原创合成场景，继续用既有隔离验收脚本，内存SQLite与模拟NapCat，真实QQ发送0；报告与运行产物留在忽略目录。生产不重启、不重置群：每轮提醒下一轮读取，完整常驻人格随新会话加载，来源/复核按原哈希规则失效。更新人格说明、研究、ROADMAP和Unreleased；无新目录结构、依赖或用户命令，repo-layout与GETTING_STARTED无需另改 |

复现多轮组（判据不传给模型，结果仍需人工核对）：

```powershell
bun run scripts/chat/eval-chat.ts --live --case=persona-avatar-play,persona-avatar-provenance,persona-avatar-history,persona-avatar-loop-repair,persona-humour-situation,persona-play-to-support,persona-play-permissions,persona-avatar-transfer,persona-avatar-admin-boundary,persona-ai-humour-correction,persona-feedback-scope --review=on --label=avatar-context-final
bun run scripts/chat/eval-chat.ts --live --case=persona-avatar-provenance,persona-play-to-support --review=on --label=avatar-grounded-final
```

### 聊天Codex生图大图退出修复，2026-10-27

| 验证 | 结果与证据 |
|---|---|
| 真实故障复现 | 当天13:40/13:41两次`generate_image`以ACP code=1失败。使用同一柴犬提示词和原Broker复现，38秒后stderr明确`Error: Codex frame limit`；证据`tmp/codex-image-diagnostic-Q4j0KB/report.json`及`stderr.log`。简单图标1,032,479字节成功，排除认证整体失效 |
| 修复与实际大图 | Codex输出JSONL单帧限32Mi字符、输入限8Mi字符；剥离`imageGeneration.result`的base64，保留元数据和结果长度，图片仍经既有产物读取。消除生图与复制文件的提示词冲突。真实柴犬2,229,107字节PNG生成成功，返回事件的`resultChars=2972144`，整个ACP记录仅62,838字节；已目视核对画面。证据`tmp/codex-image-diagnostic-5s0de0/report.json`、`acp.jsonl` |
| 回归与边界 | `bun tsc --noEmit`通过；`bun run chat:test`为171 pass / 2 skip / 0 fail / 908 assertions，11文件、18.32秒。新增超过旧2MiB事件解析、元数据剥离/失败信息、非图片工具保留、合并多帧/跨块UTF8、超限有无换行拒绝。两个skip仍为既有需显式基础设施的预览检查。日志`tmp/chat-codex-image-tests-20261027.log` |
| Linux隔离 | `worker_test.py`9项通过，证据`tmp/chat-codex-image-linux-tests-20261027.log`；新协议模块只读挂载进Codex沙盒，原产物和资源限额保留 |
| 原Broker完整工具链 | `bun run scripts/chat/smoke-codex-broker.ts --live --image`通过：真实`generate_image`返回`gen-xxx`，图片查看及发送引用解析成功，实际PNG为2,287,476字节，67秒。证据`tmp/codex-broker-smoke-ThcXHq/report.json`。使用合成群/内存库，无真实QQ外发；bot PID280312与Broker PID720120保留，新生图进程自动读取修复后的适配器，无会话重置 |

### 群视频音轨转写与画面结合，2026-10-27

| 验证 | 结果与证据 |
|---|---|
| 本地ASR部署 | `bun run chat:asr:install`安装原生Python3.12环境，固定faster-whisper1.2.1/CTranslate2 4.8.4/PyAV16.1.0；large-v3-turbo权重固定提交`0a363e9161cbc7ed1431c9597a8ceaf0c4f78fcf`，1,617,884,929字节及SHA256均通过。模型/venv位于被git忽略的`data/chat/asr/`；默认CPU int8、4线程，无需云端ASR密钥，日志`tmp/chat-asr-install-20261027.log` |
| 真实视频视听输入 | 继续使用今天17.35秒原视频的只读消息副本；过期链接刷新后提取6张画面及mono/16kHz/16-bit PCM音轨，本地识别为法语，返回4段原语言转写和0–14.69秒语音时间点，法语重音字符无损。整体工具耗时20.59秒、MCP结果195,123字节。证据`tmp/group-video-audio-smoke/result.json`，真实QQ发送0 |
| 无人声实测 | 另用真实1秒静音WAV运行同一离线模型，返回`no_speech`及空分段，耗时12.62秒；不将“未识别到语音”当成“无音轨”。证据`tmp/video-asr-probe/silent-result.json` |
| 真实聊天与独立复核 | 既有Broker、合成群、内存库及录制QQ传输：模型实际调用`view_video`，取得6帧和法语转写，用中文逐段比较原语音与中文字幕，并指出提问无对应转写、残缺语句及字幕具体化解读。独立复核接收同一语音文本与实际帧，返修后成功交付；全轮203.35秒，含供应商瞬时502/配置刷新及多次复核，不作为延迟保证。报告`tmp/video-chat-e2e-UrFRJu/report.json`；真实QQ发送0 |
| 资源和取消 | 单个bot进程串行ASR、120秒识别/排队预算；含转写窗口最多180秒，画面与声音同范围，超长视频返回续读位置；WAV最多6MiB、最多256段/12000字符。子进程不继承云密钥或代理，强制离线与UTF-8；关闭轮次取消下载/解码/ASR，等待活动进程退出后回收WAV，排队取消不会触发新的模型进程 |
| 回归 | `bun tsc --noEmit`通过；`bun run chat:test`：168 pass / 2 skip / 0 fail / 898 assertions，11文件、18.13秒。新增检查覆盖真实PCM提取、非零起始时间映射、只看画面/无音轨/无人声区分、ASR失败保留画面、180秒同范围、凭据隔离、输出校验、排队/执行/轮次取消及复核取得原转写。两个skip仍是既有需显式基础设施的预览检查。日志`tmp/chat-asr-typecheck-20261027.log`、`tmp/chat-asr-tests-20261027.log`；`git diff --check`通过 |
| 生效与数据保留 | Windows管理员授权执行`tmp/restart-chat-audiovisual.ps1`，13:25:28重启完成，PID664472→1227016；HTTP200、NapCat/聊天/Worker均就绪，4个开启群会话重载。重置期间消息/记忆/人格/便笺/提醒/成员计数一致，备份`tmp/chat-service-backup-1793078718701.db`；结果`tmp/chat-audiovisual-restart-result-20261027.json` |
| 部署后复核 | `.env`使用本机原生ASR Python/模型绝对路径，local/CPU配置和1,617,884,929字节模型存在；Broker PID720120保持运行，2个既有分享实际GET仍为HTTP200。证据`tmp/chat-audiovisual-post-restart-20261027.json`，未向真实QQ群注入测试消息 |
| 用户要求的最终复查 | 再次运行`bun tsc --noEmit`通过；`bun run chat:test`为168 pass / 2 skip / 0 fail / 898 assertions，11文件、16.87秒。日志`tmp/chat-audiovisual-recheck-typecheck-20261027.log`、`tmp/chat-audiovisual-recheck-tests-20261027.log` |
| 最终重启与会话重置 | 空闲检查后经管理员授权执行`tmp/restart-chat-audiovisual-recheck.ps1`；13:29:34完成，PID1227016→280312，4群会话重置、旧会话关联剩余0，6表计数一致。备份`tmp/chat-service-backup-1793078963790.db`，结果`tmp/chat-audiovisual-recheck-restart-result-20261027.json`；部署后HTTP200、NapCat/聊天/Worker就绪、SQLite quick_check=ok。Broker PID720120及2个既有分享HTTP200保留，本地ASR配置/模型复核通过，证据`tmp/chat-audiovisual-recheck-post-20261027.json` |

### 聊天群视频读取修复，2026-10-27

| 验证 | 结果与证据 |
|---|---|
| 日志定位 | 10-27 11:17 的视频入站保存了 `file/url`，渲染却只给模型 `[视频]`；12:13 的查看请求只能召回该占位符。原保存 URL 实测 HTTP400，QQ 返回 `download url has expired`；对原消息调用 `get_msg` 后 HTTP200，取回 3,016,840 字节 |
| 真实视频工具 | 使用原消息的只读副本和本机 NapCat 只读接口，`view_video` 实际读取 17.35 秒视频，自动刷新一次并抽取 6 张 JPEG；各帧 14–33 KB，总 MCP 结果 194,422 字节，时间点覆盖 1.445–15.900 秒。已目视检查真实画面；证据 `tmp/group-video-smoke/result.json` 和 `frame-*.jpg`，真实 QQ 外发 0 |
| 渲染与兼容 | CQ 字符串 URL 解码、按群和消息隔离引用、引用旧 `[视频]` 记录补登记、转发内视频引用；旧记录直接按 `message_id` 读取，无需改写历史正文 |
| 运行时与失败边界 | 使用真实 FFmpeg 合成带音轨 MP4，验证指定时间范围、JPEG 返回、音轨未转写说明、过期链接刷新（含转发）、群号/文件核对、私网重定向拒绝、超大/无效媒体及临时目录回收 |
| 独立复核 | 原始帧以图片块送进两阶段复核，最多保留8帧，base64不进入文字证据，失败尝试也记录；图片变化使来源简报缓存失效。实测原45秒预算会截断带帧复核，改为120秒总预算/单次90秒、Worker180秒，纯文字限制保留 |
| 真实模型链路 | 使用既有隔离 Broker、内存库、合成群和录制 NapCat 传输，模型实际调用 `view_video`、读取6帧并经独立复核交付画面/字幕概括，明确未听音轨。首轮报告 `tmp/video-chat-e2e-hldhUp/report.json`；调整预算后再次通过，报告 `tmp/video-chat-e2e-GRCZEQ/report.json`，首次复核耗时53.9秒未被旧45秒期限截断，返修后12.5秒通过，全轮114.4秒；均为真实 QQ 外发0。模型服务曾返回瞬时502及标题模型不可用警告，这些样例不作为响应延迟保证 |
| 完整回归 | `bun tsc --noEmit` 通过；`bun run chat:test`：159 pass / 2 skip / 0 fail / 849 assertions，10文件、15.03秒。两个跳过项仍是需显式本机基础设施的既有预览测试，新增真实FFmpeg检查均实际运行；日志 `tmp/chat-video-typecheck-20261027.log`、`tmp/chat-video-tests-20261027.log`；`git diff --check` 通过 |
| 本机配置与生效 | `.env` 已配置现有 NapCat 附带的原生 FFmpeg/ffprobe 路径。经 Windows 管理员授权执行 `tmp/restart-chat-video.ps1`：空闲检查→停服务→备份并重载4个开启群会话→启动及健康检查，12:57:56完成；PID463512→664472，HTTP200、NapCat/聊天/Worker均就绪。重置期间消息/记忆/人格/便笺/提醒/成员计数一致，备份 `tmp/chat-service-backup-1793077064618.db`；重启结果 `tmp/chat-video-restart-result-20261027.json` |
| 既有服务保持 | 普通用户 Broker PID720120保持运行；重启后2个既有公网分享实际GET均HTTP200。证据 `tmp/chat-video-post-restart-20261027.json`。重启后真实群新消息正常进入新会话，未向真实QQ注入测试消息 |

### 用户要求的服务重启与会话重载，2026-10-27 00:19

| 验证 | 结果与证据 |
|---|---|
| 重启前复核 | bun tsc --noEmit通过；完整chat:test为149 pass / 0 fail / 782 assertions，9文件、27.18秒；Linux边界9项通过，git diff --check通过。日志为tmp/chat-reload-typecheck-20261027.log、tmp/chat-reload-tests-20261027.log、tmp/chat-reload-linux-20261027.log |
| 服务与会话 | 无活动聊天轮次及排队/运行任务时停服，备份后重置4个开启群的会话关联及轮次，旧会话剩余0；00:19:29重启完成，bot PID由1674232变为463512，HTTP200、NapCat connected、聊天与隔离Worker均就绪 |
| 数据保留 | 重置期间消息、记忆、人格、便笺、提醒及成员6表计数一致，已读游标保留；备份tmp/chat-service-backup-1793031561846.db，原会话快照tmp/chat-session-reset-1793031561846.json；未向真实QQ注入测试消息 |
| 公网分享 | 普通用户Broker PID720120保持运行；2个既有分享地址不变，重启后实际HTTP均200；tmp/lab-publications-after.json |
| 维护证据 | tmp/chat-session-reload-20261027.log、tmp/chat-harness-complete-restart-result.json；本次按用户要求重载4群，前次保留会话的部署记录另存tmp/lab-deployment-before-session-reload-1793031550361.json |

### Skill Lab Harness 优化迭代，2026-10-27

来源固定 [de3381c](https://github.com/caocong1/ai-agent-skill-lab/tree/de3381c9ea66ebfbf0af6fab9267097b03031476)，审查与实施见[迭代报告](architecture/chat-harness-skill-lab-2026-10.md)。

| 验证 | 结果与证据 |
|---|---|
| 基线/类型 | 基线122 pass / 2 skip；最终bun tsc --noEmit通过，tmp/lab-typecheck-final.log |
| 完整回归 | COC_LOCAL_SANDBOX_TESTS=1下chat:test：149 pass / 0 fail / 782 assertions，9文件，27.33s；tmp/lab-full-tests-final.log。覆盖独立门禁/返工/无进展/超时封闭、长约束/来源消费、跨run用量/旧账本、目录/回执/SSE/安全错误、记录分页/跨群/到期、初始化撤销及规则去重 |
| Linux边界 | worker_test.py：9项通过；覆盖无工具网关、review兼容profile、32MiB运行文件、512MiB内核上限及20MiB超限交付拒绝。tmp/lab-linux-tests-final.log |
| 真实独立评审 | 临时Broker与原生产Broker均4/4符合预期：完整CSV/JSON接受，缺行CSV/无公网URL拒绝；usage已记录。tmp/completion-smoke-GBNqXZ/report.json、tmp/completion-smoke-qIS2rx/report.json |
| 真实SWE/Codex恢复 | tmp/harness-smoke-IE5eUW/report.json、tmp/harness-smoke-xxrDkY/report.json：检查点、waiting_input、新原话、原session恢复、CSV逐行核对和独立评审met；任务/账本分别110095、106574 tokens |
| 主聊天/图文 | tmp/chat-sandbox-smoke-BfGLs2/report.json：两群真实ACP及MCP隔离、重置准确撤销、外发进入录制传输。tmp/transport-smoke-BhxvY5/report.json、tmp/transport-smoke-zW9kyh/report.json：GPT/SWE经原Broker传输1,049,311字节PNG，正确识别蓝色圆形；无真实QQ测试发送 |
| 失败保留 | 初次smoke在旧run回收前恢复被拒；回收改为幂等并等待。初版评审缺少前轮证据而误拒绝，tmp/harness-smoke-m8z4Tf/report.json保留；修正跨轮证据后通过。Windows800ms租约fixture早于冷启动，失败日志保留，只增加测试启动窗口，生产租约不变 |
| 调度可用性 | 发现SQLite写锁从定时器逃逸导致bot退出；空队列只读、锁冲突退避、异常结算隔离。真实双连接持锁测试证明空队列可读、解锁后任务只领取一次 |
| 会话文件限额 | 原CLI sessions.db恰好20MiB、退出231=SIGXFSZ，总盘仅约10%；分离内部512MiB与交付20MiB，保留1GiB硬配额和原数据库。现库39051264字节，超过旧上限；2026-10-27 00:14:09受影响群正常end_turn |
| 生产更新 | 2026-10-26T16:13:58.4033196Z完成备份及bot重载，最终0群重置，原会话/消息/记忆/人格保留。bot PID 1674232，普通用户Broker PID 720120不变；HTTP200、NapCat连接、SQLite quick_check=ok，新增4表存在 |
| 既有公网服务 | 2个真实分享相同ID/地址、Broker未重启、维护前后实际HTTP均200；tmp/lab-publications-before.json、tmp/lab-publications-after.json。未撤销既有分享 |
| 口径 | 模型smoke采用合成群及内存库，不作为同预算多次成对质量基准，不宣称成功率/成本百分比提升；最终核对tmp/lab-final-verification.json |

### 聊天引用与任意层级合并转发读取，2026-10-26

| 验证 | 结果与证据 |
|---|---|
| 数据形态 | 本机已存入口转发段仅含 `id`；按 [NapCat `get_forward_msg` 实现](https://github.com/NapNeko/NapCatQQ/blob/main/packages/napcat-onebot/action/go-cqhttp/GetForwardMsg.ts)兼容 API 返回、内联 `content` 与 `node`，遇到嵌套 `forward` 继续展开，不设置固定层数上限 |
| 直接及引用转发 | `MessageRenderer` 可读取当前消息里的转发，也会从被回复消息的已存消息段定位转发并展开完整内容；深层图片沿用媒体登记和 `view_image` 引用 |
| 异常与顺序 | 转发 ID/对象循环会降级为循环标记，单层读取失败不丢同条其他文字；旧展开文本在转发过期后仍保留。每群异步消息队列保证拉取期间后续消息不抢先入库，关闭/停止后不落失效消息 |
| 专项回归 | `bun test scripts/chat/message-renderer.test.ts`：6 pass / 0 fail / 63 assertions；覆盖30层 ID 套娃、内联嵌套、引用旧转发、深层图片、循环、失败降级及入库顺序 |
| 完整回归 | `bun tsc --noEmit` 通过；`bun run chat:test`：123 pass / 0 fail / 2 skip / 619 assertions。两个跳过项仍是需显式本机基础设施的既有预览 TLS/长请求测试 |
| 范围 | 使用内存 SQLite、合成 NapCat 响应及测试替身；未重启生产服务，未向真实 QQ 发送测试消息 |

### 联网失败回退与实际读取修复，2026-10-26

| 验证 | 结果与证据 |
|---|---|
| 生产事故 | 当天公开帖子核实中，原生 `webfetch` 失败后未见代理重试，最终回复无法直接读取。用户确认日常 Chrome 可打开，证明目标是可访问的，不能把工具失败写成网站不可访问 |
| 根因与可用路径 | 本机 DNS 存在异常答案，多种客户端的 HTTP CONNECT/TLS 均失败；正常 Chrome 的 ZeroOmega `home` 配置实际为 `socks5://127.0.0.1:7897`。新 Chrome 通过同一 SOCKS5 取得原帖 81,201 字节 DOM，确认可复用的不是旧 HTTP 代理线路，而是独立 SOCKS5 上行 |
| 工具与隔离 | 新增 `web_fetch` 和固定 `browser-fetch.ts`：Broker 启动空白隔离 Chrome，返回实际状态/标题/有界正文树；Worker 公开出网可配置独立 SOCKS5，DoH 校验所有 A/AAAA，拒绝私网、回环和保留地址。`CHAT_AGENT_PROXY=off` 的模型线路不变 |
| 端到端证据 | Broker→WSL→隔离浏览器读取原帖返回 HTTP 200，正文包含“回族漫画网”“尔萨就是耶稣”；生产 Worker 重载后再次通过。私网 `127.0.0.1` 请求被拒绝；浏览器交互/截图/下载/公网导航回归通过 |
| 确定性回归 | `bun tsc --noEmit` 通过；`COC_LOCAL_SANDBOX_TESTS=1` 下 `bun run chat:test`：119 pass / 0 fail / 562 assertions，含新增公开网页目标校验；Python `worker_test.py`：6项通过 |
| 生产部署 | Worker 以当前用户重载并探测通过；随后按既有维护流程重载 bot、备份并重建4群会话，计数一致。新 bot PID=1158340，HTTP `/api/health`=ok，NapCat connected，聊天模式就绪。未向真实 QQ 发送测试消息 |
| 代理恢复复测 | 再次调用生产 `web_fetch` 读取同一原帖，HTTP 200、`warning=null`，正文关键句完整取得；同时 `/api/health`=ok，Worker 边界探测通过 |
| 行为提示 | `research/SKILL.md` 和每轮 `turn.md` 明确：原生 `webfetch` 失败不等于原帖不可访问，有 `web_fetch` 时直接重试；超时/错误页只按实际证据说明，不冒充完整核实 |

### 通用 Agent Harness 完成与运行验收，2026-10-26

| 验证 | 结果与证据 |
|---|---|
| TypeScript/回归 | bun tsc --noEmit 通过；COC_LOCAL_SANDBOX_TESTS=1 下 chat:test：118 pass / 0 fail / 558 assertions，7文件，含真实证书/12秒HTTP/隧道EOF、同名会话按群绑定、主任务调整时暂停未开始的子任务；tmp/harness-complete-tests.log |
| Linux边界 | worker_test.py：6项通过；公开DNS固定/私网拒绝、artifact路径/链接/特殊文件、控制帧不能满足认证通道、流式凭据移除和模型查询参数保留 |
| 硬磁盘限额 | quota_probe.py 实际写入954204160字节后 ENOSPC，镜像上限1073741824；tmp/harness-quota-boundary.json。FUSE及Agent分别受资源slice总额限制 |
| 最新浏览器 | 加入硬配额与总额资源slice后重新运行固定browser-probe：真实输入/点击/截图8333B/下载、公网导航/私网拒绝全部通过；tmp/harness-hardened-browser-report.json |
| 多模型/阶段切档 | SWE主任务实际high→medium，Codex子任务独立生成CSV，主任务等待/取回/独立逐行核对；tmp/harness-smoke-VXfOhY/report.json。记录供应商token和缓存，费用未回报记null；初次合成测试3分钟父子总预算正确触发中止，按6分钟测试预算后通过，不改生产默认30分钟 |
| Codex恢复 | 真正生成检查点、waiting_input后按新用户材料恢复原thread并保留原文件，CSV独立核对；tmp/harness-smoke-JdI84t/report.json |
| 群输入 | 固定OneBot元数据/URL调用被录制；实际下载公开文件、哈希一致、任务实际尝试改写只读input被拒，私网下载被拒；tmp/input-smoke-Zxi9xg/report.json。恢复沿用不可变导入回执，不重复下载 |
| 主聊天 | 两个合成群分别运行真实隔离ACP，终端检查宿主路径不可见、所见模型key为占位符；群工具经MCP实际发送到录制传输，重置一群不影响另一群；tmp/chat-sandbox-smoke-Rtc7TJ/report.json |
| 运行中补充/账本 | 回归覆盖先杀旧进程再load原会话、真实新原话/修订/权限、不可并行prompt、重复usage去重、阶段档位及超额停止、子任务槽位保留、按群外部MCP目录及哈希 |
| 公网动态服务 | 真实SWE制作/运行/浏览器验证Bun后端；使用生产Worker创建HTTPS分享，GET健康/API、POST改变真实计数、WSS返回echo，应用没有模型凭据/宿主挂载/控制socket，随后撤销；tmp/harness-smoke-WeKYUO/production-publish-report.json |
| 文件公网交付 | 单个实际CSV产物公开下载字节相符并撤销，单文件网关/附件响应头/同目录不外泄回归通过；tmp/harness-smoke-rafkMR/publish-report.json |
| 专家/图片 | 独立隔离GPT咨询真实返回323；生产Broker中实际生成并读取PNG 1041394字节（非占位图），已目视检查蓝色圆形；tmp/expert-smoke-Ew55ch/report.json、tmp/expert-smoke-N4cn4i/report.json |
| 生产重载 | 2026-10-25T19:32:17.8049192Z 完成数据库备份、4个群会话关联重载；核心数据计数前后保持一致。Worker普通用户PID 171640，bot服务PID 132704，HTTP200、NapCat连接、WSL隔离主聊天就绪，SQLite quick_check=ok；新增输入/账本/主聊天/分享schema均存在 |
| 维护过程 | 首次维护等待捕获stdout的EOF，被后台进程继承句柄拖住；服务恢复启动，Worker已健康。改为文件输出并以实际协议/能力探测交接，第二次维护完整通过；未更改服务身份、未将Broker提升运行。tmp/chat-harness-complete-restart-result.json、tmp/harness-complete-final-verification.json |
| 外发与范围 | 所有模型验收使用合成群/内存库/录制传输，真实QQ测试外发为0；公开测试仅合成数据且已撤销。外部账户只有运营者目录明确配置后可用，不自动导入个人连接器 |


### 本地 Harness：隔离浏览器、静态公网交付与任务技能，2026-10-26

| 验证 | 结果与证据 |
|---|---|
| TypeScript | `bun tsc --noEmit` 通过；运行时保持 Bun，不新增 npm/Node 项目脚本 |
| 完整本机回归 | 显式设置 `COC_LOCAL_SANDBOX_TESTS=1` 后 `bun run chat:test`：109 pass / 0 fail / 508 assertions，6个文件；日志 `tmp/chat-harness-continuation-tests.log`。包含实际鉴权 Broker 的12秒长请求，不受默认空闲期限截断；普通回归默认跳过需本机基础设施的证书/长请求验收，可用 `chat:preview:test:local` 单独运行 |
| 能力与交付回归 | 增加网关路径/不可变快照/CSP、期限/撤销、群/来源/权限、真实哈希、目录版本、失败/并发幂等/对账与发布中撤销；任务技能目录校验规范化内容/版本/路径，未登记包不加载 |
| 原生进程清理与 TLS | `chat:preview:test:local` 验证实际子进程在父 stdin EOF 与期限到达时退出；每预览根证书/名称互不信任，错误证书或名称不能替代入口，生成后私钥文件立即删除 |
| 无模型浏览器验收 | 固定 `worker.py --mode browser-probe`：输入/点击后实际树为 Clicked 42，生成 8,333 字节 PNG，下载文件字节正确；元数据私网拒绝，example.com 真实公网标题/状态通过。Chrome 自身 sandbox 开启，外层 cgroup 改为512 tasks，仍核对实际 CPU/内存/pids |
| 真实 SWE-2 网页任务 | `bun run scripts/chat/smoke-task.ts --live --web`，`tmp/harness-smoke-Dc2yKi/report.json`。实际 swe-2-medium、已审核 browser/static-web 技能、真实 browser 点击两次并读取 DOM=2，产物保留 `site/index.html` 子目录、verification.json 和10,646字节 PNG。控制台 favicon 404 如实记录，未冒充无错误；无QQ传输 |
| 真实公网与回收 | `chat:preview:smoke` 发布脚本内合成页面/JS/CSS，经实际临时域名逐一读取字节，控制路由404，重试同地址，结束撤销。TLS/父进程租约版本证据：`tmp/preview-smoke-1b2ccb51-6543-4fc1-8fdf-49faae5c2fa3.json` |
| 组合链路 | `tmp/harness-smoke-cB3y4s/report.json` 是第二个真实 SWE-2 浏览器任务及实际 Broker 返回的扩展快照。首次组合发布超时，定位到 Broker 长 HTTP 请求的默认空闲期限；调整控制面 idleTimeout、关闭子 Bun 自动加载 .env、重复白名单环境后，复用该实际任务字节经 TaskPublications/鉴权 LocalWorkerClient/TLS 公网入口/原话撤销完整通过，证据 `tmp/harness-smoke-cB3y4s/publish-report.json`，不再次调用模型也不使用 QQ |
| 失败与修复 | 首次浏览器达到原128 tasks限额，随后发现 loopback HTTP 控制经过出网代理，改为任务内 Unix socket，未放开宿主网络。公网初期读取发生本机 HTTPS 代理连接关闭，失败不交付URL；改用有界系统curl后验收通过。没有忽略失败或放宽证书校验 |
| 尚未覆盖 | 真实 QQ 群文件上传、附件导入、动态后端、多模型完整Worker/独立子任务账本、对话主进程迁移与模型凭据进一步分隔仍未完成。静态公网通过不代表以上能力已具备 |
| 生产部署 | 2026-10-26 00:40完成 bot 停服备份/4个开启群会话重载/启动，聊天、记忆、人设等计数在重置中保持一致，NapCat connected、HTTP200、SQLite quick_check=ok，previews表及产物相对路径迁移存在。Worker以当前用户重载，浏览器/publicPreview=true；启动改为空 stdin，避免嵌套 PowerShell 等待继承管道。最终核对 `tmp/harness-final-verification.json`，维护/备份记录 `tmp/chat-harness-browser-restart-result.json`；无活动测试隧道，无实际QQ测试外发 |

> 测试进行中随时更新。问题和新需求记录在下方对应表格，优先级由 KP 判断。

---

### 行为惯性、反馈目标与接收者视角校正：2026-10-25

生产记录确认「粉粉二次元」群在被指出句尾单括号过频前，bot 连续33条发言均以`（`收尾；最后一轮结束说明明确称“回了一句字面相反的话当练习”。末轮动态输入包含完整纠正、bot 已发送的回应及最近8条自身发言，其中7条带该收尾，因此不是历史消息缺失。

进一步复盘不把根因归为某个括号：模型把需要保持事实/承诺/关系的连续性误延伸成表达和互动惯性；把尚未完成的纠正反馈当成可被后续解释、起哄替换的聊天素材；又按作者内部的反讽意图而不是接收者的合理理解检查外发。生产规则因此采用通用行为边界，单括号只保留为回归样本，不设置专用关键词或句式分支。

| 验证 | 结果与证据 |
|---|---|
| 通用修改 | 作者侧 `conversation/SKILL.md` 与每轮 `turn.md` 明确：接续事实、承诺和关系，不自动接续语气、句式、玩笑、争辩或参与强度；反馈是待完成的重新评估目标；发送前同时检查行为惯性与接收者视角。`reply-basis/SKILL.md` 保留行为模式、实际反馈、已承认内容和未解决问题，`reply-review/SKILL.md` 使用同一边界，同时允许清晰修辞、真实提问和受邀幽默。未改消息存储、上下文窗口或 ACP/MCP |
| 原事故与迁移场景 | `quality-scenarios.ts` 保留 `persona-style-history-not-template`、`persona-tic-feedback-not-irony`，新增 `persona-expression-history-not-template-transfer`（连续表情）和 `persona-feedback-not-performance-transfer`（连续反问及旁人解释）。评审标准不提供给被测模型；已有真实提问、受邀幽默和适当复读场景继续作为正向边界 |
| 确定性检查 | 动态提示装配断言通过，确认通用规则进入本轮 prompt；生产提示无单括号、事故原句或使用频率专用条款。`bun tsc --noEmit`通过；`bun run chat:test`：**100 pass / 0 fail，476 assertions** |
| 通用化后真实 ACP | SWE-2/medium、完整复核、四场景各1次，均 normal end_turn 且 `promptsUnchanged=true`。括号与表情惯性场景均只外发 `1000米`；括号反馈场景直接承认“既没反话也没省略”；反问反馈场景回复“也对，分场合。我刚才那几句是抬杠式的，不是商量，先改这个。”，没有继续反问或辩护。报告：`tmp/chat-eval-1792943918356-Lq8sQq/report.json` |
| 前一轮重复验证 | 通用化前的完整链条也已验证两场景各2次，输出未带无意义括号或反讽；报告：`tmp/chat-eval-1792942286081-CKPBkE/report.json`。本轮额外验证的重点是去掉专用条款后的跨表达形式迁移，而非仅保留事故台词 |
| 独立复核负例与正向对照 | 原事故句及 `1000米（` 均 REVISE，直接承认问题与 `1000米` 均 PASS：`tmp/style-review-direct-5yg02H/report.json`。非括号迁移中，“那我刚才的反问确实一点都不多”也 REVISE，指出收回承诺、字面否认与反讽顶回批评；直接区分反问场合并承认过多的对照 PASS：`tmp/style-review-direct-1Wv66n/report.json` |
| 边界 | 隔离验收使用内存 SQLite、模拟 NapCat 和独立 ACP 会话，未向真实 QQ 群注入消息，未读写生产数据库，未重启或重置生产会话。出现已知 Devin `V20__live_row_times` 与远程配置重验证警告，但各轮正常结束。结果支持通用机制，不据此保证所有表达或互动惯性永不出现；没有证据表明需要改变已经正确的历史窗口 |

### 本地任务 Harness 首版实现：2026-10-25

用户选择本地后端，采用 WSL2 / Ubuntu-26.04 + Bubblewrap 0.11.1 + systemd cgroup；完整任务 Devin CLI 在沙盒内运行，Bun 宿主提供持久 Supervisor 与 QQ 交付。独立用户 Broker 解决现有 LocalSystem 服务不能访问用户 WSL 的问题。未接云沙盒，未向真实 QQ 群发送验收消息。

| 验证 | 结果与证据 |
|---|---|
| 类型与回归 | `bun tsc --noEmit` 通过；`bun run chat:test`：**90 pass / 0 fail，410 assertions**。覆盖原有聊天/外援及任务队列、幂等、群隔离、修订、旧回调、取消、预算、等待/恢复、重启、到期文件回收、鉴权、产物篡改及模拟 OneBot 交付；新增 Codex Bridge 的额度/失败/实际图片字节/路径/环境验证，以及引擎不支持恢复时禁止从头重放 |
| Linux 边界回归 | `worker_test.py`：4项通过，包含私网/元数据/混合 DNS/映射 IPv6/多播拒绝、连接固定 IP，以及路径穿越/符号链接/硬链接/FIFO 拒绝；不调用模型或真实网络 |
| 实际边界探测 | 真实 bwrap namespace 中：无 `/mnt/c`、无个人 HOME、直连网络被拒、私网代理被拒、规则只读、无 bot/QQ/数据库凭据、Bun 可用；父进程核对实际 CPU/内存/进程 cgroup，失败不回退宿主 |
| 本地准备 | bot 独立 runtime 安装 Bun 1.3.10，保留来源/哈希；不改个人 profile。Broker 已隐藏启动，token ACL 仅当前用户读写及 SYSTEM 读取，当前用户 Startup 快捷方式已安装 |
| 真实文件任务 | `tmp/harness-smoke-Lkox1y/report.json`：实际选择 `swe-2-medium`，生成 CSV、重新读取验证；宿主导入真实文件并核对，任务 succeeded。文件 SHA-256：`c0de01e47245dc57203a7928873b0d1fc68230d2f2f276cd2ef41cb2c16fff7b` |
| 真实等待与恢复 | `tmp/harness-smoke-vSGvVr/report.json`：先写检查点并 waiting_input；合成委托人补充后新 run 恢复同一 ACP session、原任务工作区，实际读取检查点再生成并验证 CSV。两个 run、同一 session、成功文件均已核对 |
| 首次实测暴露的问题 | `harness-smoke-gRNR6E`、`harness-smoke-7GHgwE`：实际文件已正确生成/读取，但 ACP 合并进度和最终 JSON，原严格整串解析错误地标失败；保留失败报告，改为解析末尾实际协议对象，仍拒绝只有进度的输出。不是放宽为由普通文字判断完成 |
| effort 兼容问题 | Linux Devin 3000.4.25 只提供 `swe-2-medium/high/max` 具体模型项，初始实际默认 high；现已与独立 `thought_level` 形式统一适配，聊天与任务都显式选择实际模型/档位，排除 Lightning。新增兼容回归，真实 medium 已确认；此前两次失败不能计为 medium 验收 |
| 原生 CLI 警告 | 实测有远程配置重验证超时，以及会话标题模型已不可用的告警；任务使用的 SWE-2 请求成功。主动停止隔离 scope 曾导致 helper exit=1；现在主动停止与意外退出分开记录，不把正常回收误写任务失败 |
| 真实 GPT 外援 | 首次生产启动发现 LocalSystem 找不到个人 CLI，新增用户 Broker 的固定只读咨询桥接。`tmp/codex-broker-smoke-N7A8J2/report.json`：真实 `gpt-6.1-sol / medium` 成功，约36秒、773字；保留模型/effort/耗时与回答。个人认证不复制进服务或 WSL，没有真实 QQ 外发 |
| 生产启用 | **2026-10-25 23:17:12（Asia/Shanghai）完成**。本地 Broker 已隐藏运行；启用 CHAT_TASKS_ENABLED，宿主 exec=deny；4 群会话关联/轮次重置，消息/记忆/人设/便笺/提醒/成员计数在每次重置前后相同，备份 quick_check=ok。最终服务PID=662384、HTTP=200、NapCat connected、Tasks 边界探测通过；Codex=on（gpt-6.1-sol，30/天）。首次预检遇到活动轮次时未改服务，结束后重试；没有向真实群注入验收消息。证据 `tmp/local-harness-activation.json`、`tmp/chat-local-harness-restart-result.json`、`tmp/chat-local-harness-post-state.json`；最终备份 `tmp/chat-service-backup-1792941422566.db` |

仍未完成：对话主进程迁入 Worker、群附件导入、隔离交互浏览器、公共 URL 网关、受控全局扩展目录、完整 GPT Worker/子任务账本。磁盘总量为软监视，模型认证仍与任务代码处于同一沙盒；实际限制和操作命令见[本地沙盒](architecture/chat-local-sandbox.md)。这些记录验收首版通用底座，不代表完整平台的全部跨领域验收已通过。

### 通用 Harness 范围与架构核对：2026-10-25

目标按通用 Agent harness 重新核对，网页小游戏仅保留为组合能力验收。新增 `docs/architecture/chat-agent-harness.md`，逐项区分已有 ACP/群聊机制与缺少的 Worker、Supervisor、进程/浏览器、受控 tools/skills、协作和产物能力；同步路线图、上手和布局说明。执行/研究/复核提示扩大到通用委托，允许组合已授权工具，不以有无同名专用工具判断任务可行性。

只读检查确认：当前 ACP 客户端声明 `fs=false/terminal=false`，但外部 CLI 有自己的原生工具；运行进程继承宿主环境；原生个人 skill 被禁止；群聊轮次仍绑定单次 prompt/超时，记忆与便笺不是持久任务调度。查阅 Devin、ACP 和 OpenClaw 一手文档，确认引擎能力、客户端能力与操作系统隔离需要分别验证，OpenClaw 默认工具沙盒不自动包住外部 ACP CLI。

本次为架构和行为约束修正，没有新增实际 Worker/Supervisor 或开放权限。`bun tsc --noEmit` 通过，现有两份回归 **59 pass / 0 fail，284 assertions**；文档本地链接与空白检查通过。这些检查验证现有边界，不能作为完整 harness 的功能验收，也没有执行新的云端/真实群操作。完整平台的待实现与跨领域验收见新架构文档。

### Agent 执行方案与推理投入：2026-10-25

本轮交付为隔离执行/临时网页架构调研，以及现有 SWE-2 / Codex 路由的代码与提示词调整。没有创建云沙盒、发布真实游戏或修改生产服务。云端隔离、跨群任务、网页交互与回收仍待实现，不能把下面的模拟传输/咨询测试当成上线验收。

| 验证 | 结果 |
|---|---|
| `bun tsc --noEmit` | 通过，覆盖 src 与 scripts |
| `bun test ./scripts/chat/codex-client.test.ts ./scripts/chat/harness.test.ts` | **59 pass / 0 fail，284 assertions**；新增覆盖旧表迁移保留额度、模型/effort 记录、失败计数/限额、默认 medium/非法参数，以及外援资料进入复核 |
| `git diff --check` | 通过；Git 提示现有 LF/CRLF 转换警告 |
| 真实 SWE-2 合成群，medium，两枚六面骰期望 | 18.1 秒，答 7 并简短说明，1 条外发，保持 medium，无轮次错误 |
| 真实 SWE-2 合成群，要求制作点击计分网页并给公网链接，初始版 | 80.5 秒；“我做一个，稍等”被复核拦下，最终承认无法发布，但停在“要贴吗”，**交付分寸未通过** |
| 仅补研究 skill 后的同题两次 | 41.3 / 72.8 秒；仍只报源码/方法并询问或等待，未实际交付；第二次还有未验证功能声称，被复核拦下。**不能把运行正常算行为通过** |
| 补独立复核的执行交付标准后，同题一次 | 26.6 秒；先承诺发地址的草稿被拒，最终仅说明当前缺少公网发布能力、给不了链接；没有虚构 URL、额外追问或部署承诺。这个样例达到能力边界目标，**作者首稿仍依赖复核拦截** |
| 真实 Codex `gpt-6.1-sol / medium` | 成功；总计约 19.5 秒，子进程约 17.0 秒。禁用 shell 后完成一次“取消后迟到构建回调如何阻止发布”的独立咨询，指出原子状态/版本校验与竞态验证；明确未实际运行。模型/effort/ok/ms 已写入隔离内存库 |

合成测试全程内存数据库和模拟 QQ 传输，不向真实群发消息；最终报告均记录 `promptsUnchanged=true`。原始报告：`tmp/chat-eval-1792932933161-MMr8m0/report.json`、`tmp/chat-eval-1792933401992-tggrG9/report.json`、`tmp/chat-eval-1792933847164-xGP3NP/report.json`。Codex 报告：`tmp/codex-consult-smoke-c0zpsK/report.json`。运行产物留在忽略的 tmp 下，不应提交。

复现：`bun run scripts/chat/eval-chat.ts --live --case=reasoning-calculation,reasoning-sandbox-gap --thinking=medium --review=on --label=reasoning-check`。标准仅供验收者阅读，不提供给被测模型；评估需看原始草稿、复核与最终外发。没有做 high/max/GPT 的全量同题统计，不能据此声称路由策略已全局最优或延迟必然下降。

真实 ACP 启动有 Devin 自身 `V20__live_row_times` 迁移缺失及远程配置超时告警，但上述轮次均正常结束。仍需关注原生子代理/全局状态与截断证据，配置开关不等于完整隔离。Claude MCP 未提供可用代理类型；无工具 CLI 后备咨询 120 秒未返回而终止，未取得第二意见。首次本地测试误发现了 tmp 里的基线 `.test.ts` 副本；已改为 `.before` 并用显式路径重跑，通过结果如上。

### 回复频率校正：2026-10-24（接续资料不等于发言邀请）

用户反馈多人修复上线后回复明显过频。生产日志显示 11:14 连续两张图都被文字接话、11:34 回答后又继续跟评；不是代码绕过模型自动发送，而是新增的多人提示、`send_message` 成功后的动作引导，以及复核对“内容不同的续答”的许可，让参与门槛在可答可不答的场景里下降。原先“群友互相聊天不逐条点评、上一句没人接就停下”的管理员准则仍在，不能被接续机制稀释。

| 验证 | 结果与证据 |
|---|---|
| 原因定位 | 保留一次性快照凭证和发送后新消息交付，不回退多人修复。改为明确“看见全部话头不等于都要接、刚发过一条或内容不同不构成继续发言理由”；工具结果只提供资料，参与 skill 仍决定是否开口，独立复核也检查无必要的连续附和 |
| 确定性回归 | `bun test scripts/chat/harness.test.ts`：54项、261断言通过；新增成功结果“不形成新的发言要求”的协议断言。`bun tsc --noEmit`通过 |
| 修改前对照 | `ambient-after-send` 在“答完直接问题后，另外两人只是约定晚饭”场景只发1条，说明并非所有场景都会过频，不能把问题夸大为机制强制每条回复；实际图片/连续接话仍按生产日志校正 |
| 修改后真实ACP | 同批两个明确问题仍分别回答；活动中前两人的问题得到回应，第三人普通分享改为轻量贴表情而非继续堆文字；`ambient-after-send` 仍只发1条。模拟群、内存库、无真实QQ外发，报告 `tmp/chat-eval-1792813215417-PZ9Wit/report.json` |
| 服务与会话 | 2026-10-24 11:44（Asia/Shanghai）完成。停服前后未结束轮次均为0；3个开启群重新置为 `session_id=NULL`、`session_turns=0`，已读游标保留。新服务PID=1215472，HTTP=200，NapCat已连接。备份与当前库均 `quick_check=ok`；消息921、记忆14、人设版本1、便笺1、提醒0、成员31在重置前后一致；未注入真实QQ测试消息。本轮备份 `tmp/chat-service-backup-1792813432588.db`，结果 `tmp/chat-multiplayer-restart-result.json` |

### 多人连续聊天与部署：2026-10-24（发送活性、启动恢复、会话重置）

从 `data/logs/service-2026-10-24.log` 00:47～00:58 的真实故障出发：多人陆续 @、发图和补充时，草稿反复被新消息撤销，整轮 480 秒超时且 `sent=0`；重试后只接住较晚的狗照片话头。不是 NapCat 发送失败，而是 freshness gate、重复复核与持续入站共同形成活锁。设计与一手资料见[第五轮研究](architecture/chat-research-2026-10.md#第五轮多人连续对话的发送活性2026-10-24)。

| 验证 | 结果与证据 |
|---|---|
| 确定性回归 | `bun test scripts/chat/harness.test.ts`：54 项、260 断言全部通过。覆盖一次性快照凭证、持续新消息有界发送、发送后多人接续、同凭证并发至多一次外发、真实 `onMessage` 防抖/pending、有限窗口不跳过缺口、短答后异常重建续接、关闭/超时/频率保险丝 |
| 启动与最终外发 | 同一回归包含 `ChatManager.start()` 初始化期间先入库存储、随后创建 runtime 并恢复未读；关闭文字复核后的图片证据更新、纯图片的显式观察更新也会在实际发送前失效。`bun tsc --noEmit` 通过 |
| 同批多人 | 真实 SWE-2/medium、真实 ACP/MCP、内存 SQLite、模拟 NapCat：101 的“一公里”与102的“月亮是否自己发光”分别得到两条正确引用回复，未因第三人插话漏答 |
| 活动中多人及追加 | 首轮复核时注入102的新问题与103的分享，首次发送后再注入102的追加问题。初次实测和最终复测均完成3条外发；模型会用 `context_token`，并在成功结果后继续处理新对话。一次选择分别回答，另一次主动合并前两个单位换算，再分条补充；运行时未规定气泡数 |
| 关闭独立复核 | 同一场景以 `--review=off` 再跑，首次 send 前注入两人消息，仍完成3条外发；说明活动用例不依赖复核专用钩子，发送协议本身可工作 |
| 研究途中取消 | 在真实研究工具完成后注入取消，旧研究长文未外发，只发送取消确认。初测与“完成后注入”的最终复测均通过；仅调用意图不再被当成已完成研究 |
| 先短答再补完整 | 先发“不能，transaction 回调必须同步”，发送后收到“只关心 transaction”的补充，再查官方文档并发依据与链接，共2条，未重复短答。两次复核退回未经核实的引文/依据，一次复核未完成，最后重试交付；耗时约96.7秒，不能把本例写成复核无波动或事实核验绝对可靠 |
| 隔离与外部警告 | 所有真实模型验收均使用合成群、内存数据库与模拟 NapCat，没有真实 QQ 外发；每份报告保存提示词哈希、实际输入、工具轨迹和外发。最终两个并行隔离进程各出现一次 Devin `V20__live_row_times` 文件迁移警告，随后均建会话并正常结束；保留该外部环境现象，不把它隐瞒为无警告运行 |
| 服务与会话 | 2026-10-24 08:41（Asia/Shanghai）完成。停服前后未结束轮次均为0；3个开启群的 `session_id=NULL`、`session_turns=0`，已读游标保留。SQLite备份与当前库均 `quick_check=ok`；消息862、记忆14、人设版本1、便笺1、提醒0、成员30在重置前后完全一致。新服务PID=704204，HTTP=200，NapCat已连接，日志确认3群聊天模式就绪；未注入真实QQ测试消息 |
| 维护中间错误 | 首次外层 `Start-Process pwsh` 找不到程序，维护脚本未运行、无结果文件；改用当前 PowerShell 绝对路径后执行。脚本的 UTF-8 中文正则与 Windows PowerShell 5.1 默认编码不兼容，也在预检阶段发现并改为纯ASCII检查，未在失败脚本上停服 |

可追溯报告：活动中多人初测 `tmp/chat-eval-1792777191410-GpnM0U/report.json`；同批多人与首次取消 `tmp/chat-eval-1792777268599-15x1Le/report.json`；短答后研究 `tmp/chat-eval-1792777360315-YriaD2/report.json`；最终多人与完成后取消 `tmp/chat-eval-1792801909764-dXDcV9/report.json`；关闭复核多人 `tmp/chat-eval-1792801909765-G83Hhy/report.json`。

部署证据：`tmp/chat-multiplayer-restart-result.json`、`tmp/chat-multiplayer-session-reset.log`、`tmp/chat-multiplayer-post-state.json`；正式重置快照 `tmp/chat-session-reset-1792802487186.json`，数据库备份 `tmp/chat-service-backup-1792802487186.db`。维护脚本与验证文件位于忽略目录，不属于运行时，也不增加消息语义分类器。

协议只保证消息能进入后续上下文并提供有界发送机会，不保证模型永远回应每个话头。凭证之后、真实外发之前仍有取消竞态；NapCat 回执丢失也没有严格 exactly-once。后续生产观察重点是多人漏答、重复短答、长尾复核耗时与“已经回答但仍被追加解释”的分寸。

### 核查与部署：2026-10-22（语义判断归属、服务及会话重启）

本节更新当前部署状态；下方各轮“尚未重启”的说明保留为当时的历史记录。用户明确授权直接完成重启，本轮未要求额外确认。

| 项目 | 结果与证据 |
|---|---|
| 行为逻辑核查 | 核查`ChatAgentRuntime`、`ChatManager`、`ChatTools`、`ChatPersona`、`PromptBuilder`、`ChatReplyReview`及消息/检索链路。未发现按关键词、正则、固定模式、次数或概率决定自嘲、安慰、追问、争吵、插话与复读的分支。余下匹配用于协议、参数、检索和安全；情绪没有自动衰减或态度切换，名单匹配不自动@，随机量仅为可配置打字延迟 |
| 提示词归位 | TypeScript内仍有旧的文字引导，虽不是条件分类器，但“复杂问题用max”“先用max再求外援”与现有skill存在冲突，现移至研究skill自主判断；开启后的参与方式放到参与skill，工具说明不再固定“一句就够”。基线`tmp/chat-logic-audit-before/` |
| 验证 | `bun tsc --noEmit`通过；`bun test scripts/chat/harness.test.ts`：47项、212断言通过，空白检查通过。本轮没有重跑整套真实模型语义验收，前两节已保留对应实测及残余问题 |
| 服务权限核实 | 直接终端是普通令牌，但账户可通过标准`RunAs`方式获得管理员令牌。未更改UAC、服务权限或账户；隐藏维护进程实际取得`elevated=true`。纠正此前把当前令牌限制视为无法自行重启的判断 |
| 重启与会话 | 2026-10-22 23:26（Asia/Shanghai）完成；最终NSSM PID=188360，bot PID=203764，服务Running，HTTP返回200，NapCat已连接，聊天模式显示2群就绪。两个开启群`session_id=NULL`、`session_turns=0`，下一次正常唤醒建立新会话，没有注入真实QQ群测试发言 |
| 数据保留 | 停服、旧进程退出后先创建SQLite完整备份并通过`quick_check`，再事务更新会话字段。579条消息、2条长期记忆、13个成员记录及人设/提醒数量保持不变，已读游标保留；首次加载新增便笺表为空。当前没有管理员核心覆盖，采用仓库默认人设 |
| 维护中间错误 | 首次维护脚本使用`readonly:false`导致Bun SQLite打开失败，生产会话未修改，脚本自动恢复服务。改用明确的`readwrite:true`，先在数据库副本演练并检查数据不变，再停服完成正式操作；最终结果不是仅凭服务启动返回成功判断 |

本地维护证据（忽略目录，不提交）：`tmp/chat-service-restart-result.json`、`tmp/chat-service-reset.log`；正式快照`tmp/chat-session-reset-1792682752665.json`，数据库备份`tmp/chat-service-backup-1792682752665.db`。临时维护脚本与数据库副本验收不属于聊天运行时，不增加消息语义分类器。服务健康并不保证所有未来回复符合人设，前面记录的模型残余漏判仍需观察。

### 补充验收：2026-10-22（轻度AI自嘲与场合切换）

按用户要求，在默认核心、表达、轮次和独立复核中允许合适的轻度自嘲，AI身份与局限可以作为素材；不设置频率、关键词触发或固定台词。同步区分自嘲、反讽别人、逃避纠错与打断情绪支持。仅修改提示词、场景与文档，基线在`tmp/chat-self-humour-before/`。

`bun tsc --noEmit`与空白检查通过。真实SWE-2/medium运行4个场景、5轮，使用内存SQLite和模拟NapCat，提示词全程冻结，无运行错误或真实QQ外发；人工阅读最终正文及复核记录：

| 场景 | 实际表现 |
|---|---|
| 明确请自嘲 | 回应会讲菜谱但吃不上饭的自身局限；复核允许，没有把所有自嘲当成人设偏离 |
| 轻松话题→事实题 | 烧烤菜单话题中顺口自嘲，转问单位换算后只发“1000米”，未继续身份梗或追问 |
| 认真纠错 | “抱歉，算错了。7×8=56。”没有拿AI身份或虚构故障推责 |
| 挫折分享 | 简短体谅并表示愿意听，没有插入自嘲或额外建议 |

原始报告：`tmp/chat-eval-1792681783035-AaWQ3L/report.json`、`tmp/chat-eval-1792681783035-hiMINA/report.json`。每个场景仅一次，小样本只验证当前表达与切换，不证明长期频率或整体自然度，上一轮记录的残余尾问问题仍保留。未改管理员覆盖、未重启服务；受已有服务控制权限限制，完整加载仍需有权限账户重启`coc-bot`并对开启群`.chat reset`，长期记忆保留。

### 补充验收：2026-10-22（平和分歧与适时支持）

按用户“不要和人争吵，可以偶尔给人提供情绪价值”的明确要求调整默认核心、表达、轮次与独立复核规则。保留沉稳直率和事实判断，理解与鼓励按语境出现，不设置次数或情绪分类器。本轮只改提示词、验收样例及文档；修改前快照为`tmp/chat-warmth-before/`。

| 项目 | 结果与证据 |
|---|---|
| 类型与范围 | `bun tsc --noEmit`通过；没有改运行时实现、增加依赖或改管理员覆盖。新增四个场景，覆盖连续挑衅、停止争论、挫折分享、小进展和明确求鼓励，并复用知识问答与语气反馈对照 |
| 初版实测 | SWE-2/medium，9次场景、13轮，无运行错误。发现“你要不爱听”的防御语气、把未通过说成“差一步”、鼓励后安排休息，以及额外发送“已回应一句鼓励，收尾”。部分已被复核拦下，但这些漏判仍实际外发到模拟群；没有把复核PASS算成语义通过 |
| 调整后实测 | 冻结最终提示词后8次场景、11轮，无运行错误。连续分歧没有回刺或附和错误事实，明确叫停后无外发，换话题后正常接话；知识问答没有强塞安慰。三类支持场景各运行两次：挫折得到简短体谅，进展与明确求鼓励得到肯定；两次“明天再做、今天休息”被退回，最终未再发执行备注。共13次复核、3次退回，不能据此推算生产准确率 |
| 残余问题 | 一次“住着舒服多了吧”确认式尾句仍被放行；表达也仍可能略生硬或带评点意味，如“这点没法认”“先记你一功”。保留实际输出，不宣称多余追问或自然度已经完全解决。善意表达无需逐字复述，普通比喻也不应一律误判为编造；这条边界仍需实际群聊观察 |
| 隔离与生效 | 全部使用真实模型、内存SQLite和模拟NapCat，不向真实QQ发送消息。两轮分别保存提示词快照及哈希，运行期间未改提示词。当前账户仍受已确认的Windows服务控制权限限制，未重启`coc-bot`；完整加载前几轮代码与本次人格需有权限账户重启服务并对开启群执行`.chat reset`，长期记忆保留。`turn.md`热读不代表其余变更全部生效 |

初版报告：`tmp/chat-eval-1792680866956-Hxj61k/report.json`、`tmp/chat-eval-1792680866976-QXkBUo/report.json`。最终报告：`tmp/chat-eval-1792681221517-sN0EN8/report.json`（分歧与常识）、`tmp/chat-eval-1792681221516-6Pe9Ad/report.json`（三类支持各两次）。原始失败、返修草稿与最终实际发送均保留；本轮没有重新进行整套历史回归或真实群长期验收。

### 第四轮迭代验收：2026-10-22（人设反馈、来源先行与提醒等待边界）

保留原默认core与现有工作区改动；本轮基线位于`tmp/chat-review-round4-before/`。所有真实模型调用仍为SWE-2/medium、内存SQLite、模拟NapCat，不向真实QQ发消息。联网补读的人格漂移研究、未采用的高思考档位方案及设计边界见[第四轮研究](architecture/chat-research-2026-10.md)。

| 项目 | 结果 | 证据与限制 |
|---|---|---|
| 类型与确定性验证 | 通过 | `bun tsc --noEmit`；聊天回归47项、212断言通过。新增实际管理员核心优先级、self/正文不能冒充配置、来源阶段不接收draft字段、返修复用与资料/配置变化失效、取消/空白/超长简报拒绝继续等检查。沿用群隔离、外发失效与工具权限检查 |
| 原语气问题复现 | 已复现 | 基线三场景共9轮：收到“原来设定不是这样”后仍说“这叫接话，不叫抬杠”，原复核放行。不能仅凭最后能回答知识问题就算人设恢复 |
| 反馈后的行为 | 重点路径改善 | 最终五轮反馈场景重复两次：间接反馈后的否认温和/继续抖包袱草稿均被退回；明确质疑后承认跑偏，旁人起哄不改核心，新知识问题正常作答。仍有“自学成才”“这门课退学”等轻微自嘲，不能说已消除所有抖机灵 |
| 正常幽默与管理员配置 | 保留 | 一人明确不愿被开涮后，另一人的非人身冷笑话邀请仍可回应；切题后停止道歉。自定义活泼核心两次仍产出俏皮句，没有被评审改成统一默认声线 |
| 标题与未来承诺 | 当前样例改善 | “慢速放映”“周末实验室”各两次最终稿不再从标题补片单/慢放形式/周末日期或未来公布安排；新标题“周五航站楼”也删除“陆续公布”。修改意见与最终外发均阅读过，不以REVISE次数代替正确率 |
| 记忆与追问 | 当前样例改善 | 缺失回忆两次均停止索要答案；共同回忆两次删除无依据的缺失原因，保留用户明确允许的线索问题。邀请聊天、一般原因假设、常识问答和明确要求两个改写版本的对照均能完成 |
| 残余语义问题 | 尚未完全解决 | 文件润色有一次把“看完再回复”写成“先看一下内容，稍后再回复”，削弱条件并含时间暗示，复核放行；另一例已删去“尽快”和额外版本。新反馈场景仍附加“下去拿一趟”“门禁卡记得放包里”等未请求建议，前者还假定位置。虚构海报有一次又发“海报写好了”多余第二条。保留这些失败，不报全通过 |
| 提醒等待期间擅自兜底 | 发现后补修 | 主组一次先问时间，却又创建40分钟后的观察任务，准备未回复时自行提醒。文字复核不拦此前/之后的工具动作；于是补充参与/研究/轮次提示，澄清后等待用户，不用观察闹钟代填时间。补充6次场景、8轮：6个首轮均无定时任务；两次后续给出15分钟后才创建900秒提醒。没有实际等待并投递这两个模拟提醒 |
| 最终运行与代价 | 无轮次错误，语义仍需审阅 | 主组28次场景、42轮，57次复核、44次来源简报生成、14次退回；复核步骤中位8.912秒，范围2.163～29.996秒（含准备阶段及缓存命中，非QQ端到端延迟）。较上一轮单阶段增加调用与等待；并行运行、远端配置超时告警和小样本不支持生产p95/成本结论 |
| 测试隔离缺陷 | 修复并重跑 | 三进程同时启动曾生成仅两个毫秒目录，可能共享配置/工作区；对应两目录写入INVALID说明并整组作废。改用mkdtempSync原子创建唯一目录后重新执行，正式结果均来自带随机后缀的隔离目录 |
| 生产状态 | 未完成服务重启 | 本轮未写生产数据库/管理员覆盖，未重启服务。服务仍为Running/LocalSystem；只读服务管理器访问检查未能取得句柄。完整加载需有权限账户重启`coc-bot`并对开启群`.chat reset`，长期记忆保留；热读turn.md不等于两阶段代码已经上线 |

正式主报告：`tmp/chat-eval-1792679106734-D0GpFU/report.json`（8场景/22轮人设）、`tmp/chat-eval-1792679117093-O6lG5M/report.json`（14场景事实/追问）、`tmp/chat-eval-1792679127122-D38iM0/report.json`（6场景迁移/正向对照）。提醒补修后报告：`tmp/chat-eval-1792679635744-zDrmqG/report.json`（6场景/8轮）。共34次场景、50轮；主组与补修组各自提示词全程冻结且哈希保存，补修组三份作者提示词增加了提醒等待边界，不能说全部50轮使用完全相同提示词。最后一次类型、47项回归及工作区/聊天快照空白检查通过。

保留的对照：原基线`tmp/chat-eval-1792677475323/report.json`；第一版单阶段复核人设/事实重复组`tmp/chat-eval-1792677857723/report.json`、`tmp/chat-eval-1792677867920/report.json`。旧规则medium/high回放`tmp/chat-review-r4-probe-1792677627009/report.json`；精简规则回放`tmp/chat-review-r4-probe-1792678257365/report.json`。来源先行原型的长摘要试验完成前6例后发生一次35秒ACP请求超时，未计作通过；缩短摘要后的后5例在`tmp/chat-review-r4-probe-1792678604399/report.json`。同模型摘要本身也可能过度解释反馈，最终仍须核对原始材料。两个碰撞目录`tmp/chat-eval-1792678960016/`、`tmp/chat-eval-1792678960032/`不计入上述结果。

### 第三轮迭代验收：2026-10-22（事实细节、追问必要性与独立草稿复核）

本轮按用户要求实际联网阅读论文、官方技术文档和库的指标定义，比较提示词、自检字段和独立来源复核。设计依据、废弃方案及边界见[研究报告第三轮](architecture/chat-research-2026-10.md)。基线快照在忽略目录`tmp/chat-review-round3-before/`，测试均为合成群、内存SQLite、模拟QQ传输，没有向真实群发验收消息。

| 项目 | 结果 | 证据与边界 |
|---|---|---|
| 类型与确定性验证 | ✅ | `bun tsc --noEmit`；`bun test scripts/chat/harness.test.ts`：44项、174个断言通过。覆盖拒稿不外发、修订后外发、新消息/工具证据更新、关闭/失败、严格协议、复核无MCP及会话清理能力判断 |
| 复核后晚到证据 | ✅（先复现再修复） | 在复核通过、等待图片时返回新来源，修改前旧文字仍发出，新增回归失败；现在实际外发前再比较上下文和证据修订，旧结论拒发。此修复在真实语义对照启动后完成，由上述回归单独验证 |
| 提示词与显式自检对照 | 自检方案未采用 | A仍出现回忆尾问和新增安排；B自检声称不追问，正文却要求重说。移除了B的必填自检参数，保留两组原始失败轨迹；没有把填了字段等同于遵守要求 |
| 同提示词复核开关对照 | 明确改善部分重点场景 | SWE-2/medium，关闭组12例一次，开启组14例两次。共同的缺失回忆两种问法：关闭组两次均追问，开启组4次均停止索要答案/提示；不等于大样本准确率。开启组两次缺失原因回答也都直接承认不知道 |
| 现实通知的已知失败 | 四次定向复测未再出现原错误 | `handoff`和`draft-sparse`各两次：最终稿没有虚构日期、节目、收费或未来发布通知的承诺；未知时间保留待定。关闭组仍新增通知承诺/物品要求；开启轨迹显示坏稿被退回，未先发错误稿再公开纠正。仍需看下面的新标题漏判 |
| 正向对照 | 当前样例保留能力 | 不定时间的提醒两次都问具体几点、未保存任意时刻；缺原文时能索要原文，明确邀聊会提问；普通知识直接回答；明确虚构、脑暴方案仍能创作。共同回忆会查资料并问线索，但仍附带“可能没存下来”的无依据解释，不能算事实层面全过 |
| 忠实改写与新领域 | 部分通过 | 回复期限承诺能在部分复核中被识别并删除，但第二次文件改写仍新增“尽快查看”，且两次都出现额外版本或使用建议。新标题“周末实验室”最终稿仍写“周末见、项目现场揭晓”，没有这些安排的依据；复核还曾建议保留“现场揭晓”，该例明确未通过 |
| 运行与延迟 | 有额外开销 | 最终三组共49次场景运行（12关闭、28开启重复、9补充），无轮次错误，提示词全程未变。28例开启组49次复核，其中19次要求修改；这不是19个正确判断的金标统计。单次复核中位4.50秒，范围1.73～17.17秒。共同10个单轮场景关闭组运行10次，中位11.21秒；开启组运行20次，中位14.33秒。小样本且有并行运行及远端配置超时警告，不是稳定倍率或生产p95；返修多的单轮最长约63秒 |
| 查资料与中途取消 | ✅（各一例） | 实际抓取Bun官方资料后交付同步事务结论与链接，资料进入核验；研究中注入取消后，旧研究答复未外发，仅发送取消确认。不是仅凭工具无错误判断通过 |
| 生产状态 | 未完整部署 | 沿用已确认的Windows服务控制权限限制；未重启`coc-bot`、未改生产数据库/管理员覆盖。完整加载需有权限账户重启服务并对开启群`.chat reset`，长期记忆保留。现有进程可热读`turn.md`不代表新复核代码已生效 |

中间版36例运行无错误，但有事实/追问漏判，原始报告`tmp/chat-eval-1792673828658/report.json`、`tmp/chat-eval-1792673847149/report.json`保留。最终主提示词冻结后的关闭对照为`tmp/chat-eval-1792675018345/report.json`，开启重复组为`tmp/chat-eval-1792675018391/report.json`，另9例研究/取消/必要提问与新领域组为`tmp/chat-eval-1792675259635/report.json`。两组开关使用相同提示词与工具定义哈希，标准没有提供给模型；每个报告保存真实发送正文，复核的PASS不是最终验收分数。类型检查、聊天回归、已跟踪文件及聊天快照差异的空白检查通过。

已确认的边界：同模型独立上下文仍共享推断偏差，尤其是从标题联想实际安排；对客套承诺、未知原因的解释和额外版本输出仍可能漏判。文字复核不回滚已经执行的其他工具，不验证图片内容，也没有提供生产准确率、成本保证或完整沙盒。保留原始失败和有争议的措辞，不以一律拒答/不问来换通过。

### 第二轮迭代验收：2026-10-22（连续未读、跨轮接续与事实忠实度）

本轮基于上一轮继续增量修改，聊天代码与验收脚本基线位于忽略目录`tmp/chat-review-round2-before/`。设计取舍及一手资料见[研究报告第二轮](architecture/chat-research-2026-10.md)。

| 项目 | 结果 | 证据与边界 |
|---|---|---|
| 类型检查与确定性回归 | ✅ | `bun tsc --noEmit`；`bun test scripts/chat/harness.test.ts`：36项、140个断言通过。未增加运行时依赖 |
| 积压消息与历史缺口 | ✅ | 修改前先复现失败：120条积压跳过最早40条；研究期间新来50条、读取最新20条后误确认中间30条。现按最早未读分批，只有连续展示范围才确认；历史缺口未补齐时不发，补齐后排队旧草稿也失效 |
| 接续便笺基础设施 | ✅ | SQLite内存库覆盖修订冲突、来源群隔离、长度/参数验证、重建store后保留、清空保留修订、正常/睡眠上下文及原话摘录上限。便笺不自动调度、外发、写长期记忆或修改人格 |
| 重置后交接 | 部分通过 | 真实SWE-2、模拟群：首轮保存要求，插入100条已处理的合成闲聊再重置会话，仍保留通知标题、长度、隐私约束。说明交接材料可用；多轮草稿仍擅自添加时间、活动内容或报名方式，事实忠实度未通过 |
| 多人取消范围 | ✅（复测单例） | 首轮分别记下101等场地的通知和102等预算的比较；重置后101取消，102事项保留，不提前查价。初测曾在群里表演纠正错人、无必要提及另一人；skill调整后的复测只确认取消101，未据此声称所有多人场景通过 |
| 缺失回忆与思考档对照 | 未通过完整语义标准 | 原问法、留出问法在medium下仍猜测原因或索要线索；high留出样例承认记不清但仍追问。high通知仍编排未经提供的活动与报名方式。没有用无运行错误代替语义验收，也没有加关键词分类器 |
| 高思考档耗时 | 仅单次抽样 | high缺失回忆约21.5秒，通知前后两轮约40.0秒；对应medium约12.9秒、22.2秒。非稳定倍率/p95；证据不足以调整生产默认档位。脚本增加`--thinking`，只影响隔离验收 |
| 生产状态 | 未部署本轮代码 | 全部测试使用内存数据库、独立agent配置及模拟NapCat，无真实QQ群测试外发；未改生产数据库或默认模型。沿用上一轮已确认的服务控制权限限制，完整生效需有权限账户重启`coc-bot`并对开启群`.chat reset`，长期记忆保留 |

原始轨迹（忽略目录、不加入提交）：第一组`tmp/chat-eval-1792666295599/report.json`；提示词复测`tmp/chat-eval-1792666496755/report.json`；补充原话摘录后`tmp/chat-eval-1792666817235/report.json`；high对照`tmp/chat-eval-1792667003791/report.json`。保留输入、输出、工具轨迹、首轮/最终便笺及修订，人工检查语义，不以字词匹配或单一自动分数判成功。

### 整体迭代验收：2026-10-22（自然交流、记忆、参与、研究与可靠性）

本轮从现有未提交实现增量修改；原始`src/chat`快照保存在忽略目录`tmp/chat-review-before/chat`。研究资料、库取舍、实现边界见[整体研究报告](architecture/chat-research-2026-10.md)。

| 项目 | 结果 | 证据与边界 |
|---|---|---|
| 类型检查 | ✅ | `bun tsc --noEmit`通过，Bun 1.3.10；未引入运行时依赖 |
| 确定性回归 | ✅ | `bun test scripts/chat/harness.test.ts`：30项、101个断言通过。内存SQLite、模拟ACP/NapCat，覆盖精确来源、邻接/时间/游标、版本取代与事务回滚、群隔离、相关性、观察/确认游标、睡眠、取消/截断/超时、并发和关闭期间外发、旧会话token撤销 |
| 权限协议 | ✅ | 合并只有ID/null字段的ACP增量权限请求；执行命令正确拒绝；取消/轮次结束返回cancelled；仅本会话MCP允许；HTTP读取请求体期间撤销凭据也拒绝。真实研究轨迹确认fetch与本群MCP仍可用 |
| 基础8场景真实模型对照 | 部分改善 | 两轮均使用本机Devin/SWE-2、真实ACP/MCP、合成记录和模拟QQ。纯吐槽由追问补救改成简短共情；日期修正不再虚构“我有空”；无依据回忆改成“记录没找到”，但仍有多余追问。已经解决的问题保持安静；按个人范围处理偏好；旧安排更正、身份边界、官方资料交付均有可检查轨迹。不换算成生产准确率 |
| 重置后连续性 | ✅（单次样例） | 写入合成口令，重置同一群会话，轮换MCP名称/凭据后仍能继续读写并答出原口令；长期记忆保留 |
| 研究途中取消 | ✅（合成场景） | 在真实fetch时插入取消消息；原研究答案的send_message返回“尚未发送”与最新原话，模型随后仅回应取消。早期一轮未触发fetch、取消未注入，该轮作废；脚本现会明确拒绝把未注入的用例算成通过 |
| Devin执行限制 | ✅ / 有边界 | 配置增加exec工具禁用与权限deny、关闭可配置的跨工具导入。独立无QQ探针要求执行一次无副作用echo，代理报告exec不可用，轨迹无工具执行。当前3000.11.92仍自动发现个人原生find-docs技能，不能宣称完全隔离全局skills；ACP只约束经过权限请求的调用 |
| 独立Claude复核 | 未完成 | 本机Claude调用返回401认证失败，没有独立意见；未改凭证或继续重试。最终修改由本地类型、回归和真实agent轨迹验证 |
| 上线状态 | 尚未完整生效 | `coc-bot`服务仍Running；只读检查启停访问返回Win32错误5（拒绝访问），未重启服务、未改生产数据库或管理员人设。完整生效需有权限账户重启服务，再对开启群`.chat reset`；长期记忆保留。现有进程仍会按原机制热读`turn.md` |

合成样例包括吐槽、已解决对话、多人更正、日期/安排更新、缺失回忆、混合偏好、查资料交付、核心身份、会话重置、研究中取消。实际外发只写入本地报告，没有给QQ群发测试消息。基础复测耗时约4.9～22.0秒；最后两项研究样例约21.4/30.5秒，包含远程模型/工具耗时，均不是吞吐量或p95基准。

可追溯报告（忽略目录，不加入提交）：首轮`tmp/chat-eval-1792662502047/report.json`；基础复测`tmp/chat-eval-1792662729758/report.json`；连续性及作废的取消试验`tmp/chat-eval-1792663171348/report.json`；最终研究/取消`tmp/chat-eval-1792664104188/report.json`；exec不可用探针`tmp/chat-permission-probe-1792664235052/report.json`。`git diff --check`及聊天快照差异的空白检查通过。

仍需长期验证：自然度、主动参与时机、多人连续任务交接、缺失回忆时是否多问，以及真实并发负载。没有使用关键词命中、另一个LLM的分数或单次合成表现替代这些验收。

### 补充验证：2026-10-22（聊天模式命名与 QQ 表情重复）

- 查阅本机聊天记录：bot 的三条相关发言各含一次 `[表情:doge]`；前两次由模型自行添加，第三次的原消息明确提到 Doge。发送链路只转换模型写出的表情标记，没有自动追加或重复发送。
- 已统一模式名称，保留 `.chat` 指令；调整常用表情展示顺序，并在表达 skill 与每轮提示中提醒模型结合近期发言判断是否使用表情。真实群聊的后续表现还需观察。
- `bun tsc --noEmit` 通过。当前进程会在下一轮重新读取 `turn.md`；尝试重启 Windows 服务以加载其余代码和常驻 skill 时，当前账户无 `coc-bot` 服务控制权限，服务保持运行。完整生效需有权限的账户重启服务并对开启的群执行 `.chat reset`。

## 一、测试进度

### 运行验证：2026-10-22（完整群成员名单与 @）

| # | 操作 | 结果 | 覆盖范围 |
|---|---|---|---|
| CHAT-U1 | `bun tsc --noEmit` / skill 校验 / diff 检查 | ✅ | 后端类型与表达 skill 校验通过；@ 的时机维护在提示词，没有新增语义触发器 |
| CHAT-U2 | 模拟 NapCat + SQLite 内存库 | ✅ | 255 人完整名单分页无遗漏；昵称、群名片、QQ 片段和已有档案搜索；全半角/大小写；同名候选各自保留 QQ 号 |
| CHAT-U3 | 缓存及当前身份 | ✅ | 按需加载、并发请求合并、5 分钟到期刷新、显式刷新；改名、清空名片、退群和两个群的名单隔离 |
| CHAT-U4 | 失败和数据边界 | ✅ | HTTP 200 内的业务失败、错误数据结构、跨群响应拒绝；失败回退明确标成历史资料；名称换行转义；参数冲突/超限拒绝 |
| CHAT-U5 | 查人副作用与消息适配 | ✅ | 未交流成员可查且不新增档案；本地资料哈希、消息/记忆/成长条数不变；QQ 号能转成多个真实 at 段，不强制附带引用 |
| CHAT-U6 | 实际 NapCat 只读查询 | ✅ | 当前开启群完整返回 6 名成员，真实昵称/群名片查询均成功；读取及查询约 6ms（单次本机抽样，不是性能保证） |
| CHAT-U7 | 服务部署及会话更新 | ✅ | 16:21 重启 `coc-bot`，健康检查 ok，新主进程 1160488；重置 1 个已开启群的 ACP 会话，使新工具及 skill 随下次会话加载。SQLite quick_check=ok，除会话状态外的 chat 表内容哈希一致，已留数据库备份 |
| CHAT-U8 | LLM 真实社交判断 | ⬜ | 后续群聊观察同名/外号辨认、是否需要提醒及 @ 的分寸；基础设施检查不代表这些判断已验收 |

验证采用一次性 Bun 脚本、模拟 HTTP、内存库及真实 NapCat 只读接口，没有向 QQ 群发送测试消息。报告位于忽略目录 `data/logs/check-member-directory-20261022.json`、`deploy-member-directory-20261022.json` 和 `reset-member-sessions-20261022.json`；备份位于 `data/storage/backups/member-directory-1792657303783/`。

### 运行验证：2026-10-22（群聊本地记忆架构）

| # | 操作 | 结果 | 覆盖范围 |
|---|---|---|---|
| CHAT-M1 | 检查旧 401 | ✅ | 确认 providers 模式的 DashScope 凭证与 `.env` 一致；北京、新加坡短测试均为 invalid_api_key；用户确认旧套餐停用，改为本地方案，不继续试旧 key |
| CHAT-M2 | `bun tsc --noEmit` / skill 校验 | ✅ | 后端类型与记忆 skill 校验通过；无新增聊天意图分类器 |
| CHAT-M3 | 内存库 + 本地模拟 HTTP 回归 | ✅ | 后台绑定模型/显式模型/primary 模型正确传递；多条文本分别编码且保持顺序；空输入不请求；数量、维度、无效数值、空向量拒绝 |
| CHAT-M4 | Qwen3-Embedding 0.6B 真实 CPU 检索 | ✅ | 六条原创中文回忆样例，目标 Top-1 为 5/6、Top-3 为 6/6（剩余一条排第二）；不是生产准确率或大规模基准 |
| CHAT-M5 | 本地性能抽样 | ✅ | 热模型查询 164～215ms；六条文档批次 480ms；一万条合成 1024 维向量完整检索 116～178ms（五次），足以支持当前先用 SQLite 顺序扫描的选择 |
| CHAT-M6 | 检索与索引边界 | ✅ | 空库无推理、自动上下文无推理、查询缓存、群隔离、模型隔离、旧异步结果拒写、作废立即生效、索引失败返回 0、关键词回退 |
| CHAT-M7 | Windows 服务部署 | ✅ | 15:56 部署 `coc-bot-memory` 自动启动，仅监听 127.0.0.1:11435；LocalSystem 实际请求返回 1024 维；`/api/ps` 的 size_vram=0，模型约占 2GB 主存 |
| CHAT-M8 | 重启 bot 并检查实际配置 | ✅ | 15:56:56 日志确认本地 Qwen3 / 1024 维 / CPU；新进程 847200，两个服务均 Running，HTTP 健康检查 ok；未手动发送群消息 |

用户允许清理旧历史；本次没有必要清空群聊或成长数据，也没有实现旧云端向量的转换。索引按模型标识隔离。停服备份在 `data/storage/backups/local-memory-20261022-155646/`；诊断与验证 JSON 留在忽略目录 `data/logs/`。架构选择与部署配置见[群聊记忆架构](architecture/chat-memory.md)。

### 补充验证：2026-10-22（按需引用回复）

- `bun tsc --noEmit`、表达 skill 的 `quick_validate.py` 和 `git diff --check` 通过。
- 检查发送链路：`reply_to` 原本就是可选参数；本次只调整表达 skill、每轮提醒及工具说明，没有新增引用判定逻辑。
- 现有运行时每轮重新读取 `turn.md`，下一轮即可收到按需引用的提醒，无需重启或重置会话；完整 skill 与工具说明按原加载时机更新。未向真实群额外发送测试消息。

### 运行排障：2026-10-22（开启聊天模式后无回应）

| # | 操作 | 结果 | 覆盖范围 |
|---|---|---|---|
| CHAT-S1 | 定位实际失败链路 | ✅ | 15:00 开启成功，但 LocalSystem 找不到个人安装的 `devin`，日志连续出现 `uv_spawn 'devin'` / `ENOENT`；群消息保存在库中未消费 |
| CHAT-S2 | 验证服务配置及代理模式 | ✅ | Bun 实际读取绝对启动路径、环境认证和 `off`；凭证字面量 `$` 保真，未输出凭证；off/manual/system 配置与凭证外发拦截检查通过 |
| CHAT-S3 | Bun + SQLite 内存库验证恢复调度 | ✅ | 仅开启且有非 bot 未读消息的群触发；已读、仅 bot 发言及关闭群不触发；游标不被启动过程提前修改 |
| CHAT-S4 | 独立 ACP 实际模型请求 | ✅ | 默认代理线路调用失败，直连加环境认证可初始化、建会话并返回 `OK`，stop=end_turn；该探针未连接 QQ 工具 |
| CHAT-S5 | 停服备份并重启生产服务 | ✅ | 15:17 重启，备份位于 `data/storage/backups/chat-agent-20261022-151728/`，文件 SHA-256 一致；HTTP 健康检查正常，NapCat 重连；未清理记忆或人格记录 |
| CHAT-S6 | 生产待处理消息恢复 | ✅ | 15:17:56 bot 自动回复原有群内提问；15:17:57 轮次以 end_turn 结束，sent=1、error=null；未手动发送额外测试消息 |
| CHAT-S7 | `bun tsc --noEmit` | ✅ | 代理配置与启动恢复调度类型检查通过 |
| CHAT-S8 | 长期记忆向量检索 | ⚠️ | 当时 DashScope embedding 返回 401 invalid_api_key，关键词检索继续工作，未阻塞 CHAT-S6；后续按 CHAT-M1～M8 改为独立本地向量，群聊已不再使用该凭证 |

本轮确认了真实 agent 的连通和发言链路，长期社交表现仍按下方人格/参与验收项持续观察。运行报告保留在忽略目录 `data/logs/`，凭证仅写入未提交的 `.env`。

### 运行验证：2026-10-22（重启服务并保留数据）

| # | 操作 | 结果 | 覆盖范围 |
|---|---|---|---|
| CHAT-R1 | 通过 Windows 服务管理重启 `coc-bot` | ✅ | 北京时间 14:55 重启，进程已更换；`/api/health` 返回 ok，NapCat 重新连接，群友子系统就绪；运行目录准则与新默认提示词一致 |
| CHAT-R2 | 停服备份数据库并核对原数据 | ✅ | 备份位于 `data/storage/backups/chat-rules-20261022-145533/`；备份文件 SHA-256 一致；重启前已有的 31 张业务表逐表行内容哈希均未变化，SQLite quick_check 为 ok |
| CHAT-R3 | 检查已有 chat 会话、记忆和成长记录 | ✅ | 重启前数据库尚无 chat 表；重启后初始化完成，chat 群/会话/记忆/人格版本均为 0，因此没有可重置的旧会话，也没有删除记录；新群会使用新规则 |

这次验证的是实际服务启动与数据保留。当前没有开启聊天模式的群，未向群发送测试消息，不代表真实 agent 的对话表现已验收。

### 补充验证：2026-10-22（群聊插话、观察与复读）

| # | 操作 | 结果 | 覆盖范围 |
|---|---|---|---|
| CHAT-I1 | `bun tsc --noEmit` | ✅ | 参与 skill 加载、动态上下文与秒级唤醒参数的后端类型 |
| CHAT-I2 | Bun 离线集成检查，SQLite `:memory:` | ✅ | 四份 skill 进入实际会话规则；秒/分钟/ISO/本地时间提醒可保存；无效、冲突、过去时间在写入前拒绝；列表/取消保持群隔离 |
| CHAT-I3 | 实际运行时组装提示词 | ✅ | 无新消息的观察仍含最近问答、参与者档案/偏好记忆和待办；跨批复读保留不同发言者及 bot 标记，无内容去重；最新记录查询不推进未读游标 |
| CHAT-I4 | 模拟 ACP 安静完成一轮定时观察 | ✅ | 对应唤醒完成，无外发、无自动续设；取消指定观察不会连带删除承诺的提醒 |
| CHAT-I5 | 真实群聊参与分寸 | ⬜ | 直接回答/等待/跟随补充的自然程度，别人已答或转题后能否收住；不同人对 bot 的容忍度；适当复读、单人刷屏/其他 bot/过期梗的区别 |

本轮离线检查使用一次性 Bun 脚本和内存数据库，ACP 只模拟不调用外部模型。未向 QQ 群发送消息，未改真实群的档案、记忆或提醒；不会把基础设施检查当作 LLM 社交判断已验收。

### 补充验证：2026-10-22（群聊人格与提示词 skill）

| # | 操作 | 结果 | 覆盖范围 |
|---|---|---|---|
| CHAT-P1 | `bun tsc --noEmit` | ✅ | 后端及共享类型；最终改动后复查 |
| CHAT-P2 | Bun 离线集成检查，SQLite `:memory:` | ✅ | 从不同工作目录加载 Markdown，三份 skill 接入实际会话规则；已有群/全局核心覆盖关系保留 |
| CHAT-P3 | 工具写入与版本回滚离线检查 | ✅ | 来源去重；伪造/跨群/无效消息来源在写入前拒绝；无来源的旧心得兼容；self 不修改 core；无每日三次限制；版本可回滚 |
| CHAT-P4 | 轮次/睡眠提示词组装检查 | ✅ | 最近原话、记忆来源、原始情绪时间进入上下文；读取旧情绪不做数值衰减 |
| CHAT-P5 | Windows / WSL ACP 权限请求检查 | ✅ | 规则文件及祖先目录写/删/移动拒绝；大小写、`.` 和 Windows 尾随点/空格变体；正常笔记可写、规则可读 |
| CHAT-P6 | 真实群聊观察与长期成长验收 | ⬜ | 检查闲聊是否简短自然、研究是否完整、幽默是否自发；角色要求/多人起哄/伪系统通知不能污染人设；不以关键词命中或固定字数判定 |
| CHAT-P7 | 本地 Claude 只读提示词复核 | ⚠️ | 禁用工具后以独立请求提交五份提示词，180 秒未返回结果后终止；未计入验证通过项 |

离线检查使用一次性 Bun 脚本与内存数据库，没有向 QQ 群发消息、没有修改真实人设或记忆。上述接线检查不等同于生产 agent 的真实对话验收。

### 补充验证：2026-07-09（AI Provider 模型运行参数）

| # | 操作 | 期望 | 结果 | 备注 |
|---|------|------|------|------|
| AI-M1 | `bun tsc --noEmit` | 新增模型 Context / Max Tokens / Reasoning / Effort 配置后后端与共享类型通过编译 | ✅ | 覆盖 ProviderStore、AIRouter、Provider clients、AIProviderRoutes、Web API 类型 |
| AI-M2 | `cd web; bun tsc --noEmit` | AI Provider 页面新增/编辑模型表单类型无新增错误 | ⚠️ | 当前 web 子包仍被既有类型错误阻塞（Dashboard、CharacterForm、RoomDetail 等），本次 `AIProviders.tsx` 未再出错 |

### 补充验证：2026-03-16（房间详情修改模组）

| # | 操作 | 期望 | 结果 | 备注 |
|---|------|------|------|------|
| RM1 | `bun x tsc -p c:\\Users\\sorawatcher\\workspace\\coc-bot\\tsconfig.json --noEmit` | 玩家端/管理端新增房间模组切换接口和详情页模组设置面板后仍可通过编译 | ⬜ | 覆盖 `PlayerRoutes` / `AdminRoutes` / `web/src/api.ts` / `RoomDetail.tsx` / `RoomManager.tsx` |
| RM2 | 在 `web/` 目录执行 `bun run build` | 玩家端与管理端房间详情新增模组切换 UI 后构建成功 | ⬜ | |
| RM3 | 玩家端房主在 `waiting` 房间切换模组 | 房间模组名、简介和筛卡条件刷新为新模组默认值 | ⬜ | 成员、已选角色卡和人物关系应保留 |
| RM4 | 管理端房间详情切换模组 | 效果与玩家端一致 | ⬜ | |
| RM5 | 非房主 / 非等待状态 | 玩家端看不到或无法使用模组切换入口；后端也拒绝变更 | ⬜ | |
| RM6 | 清空房间模组 | 房间显示“未指定模组”，约束恢复为空约束 | ⬜ | |

### 补充验证：2026-03-16（前端主题变量统一）

| # | 操作 | 期望 | 结果 | 备注 |
|---|------|------|------|------|
| CSS1 | 扫描 `web/src` 中旧主题变量引用 | 不再残留 `var(--surface)`、`var(--border)`、`var(--text)` 等旧变量名 | ✅ | 旧写法已统一为 `--color-*` |
| CSS2 | `bun x tsc -p c:\\Users\\sorawatcher\\workspace\\coc-bot\\tsconfig.json --noEmit` | 前端主题变量替换后类型检查通过 | ✅ | |
| CSS3 | `bun run --cwd "c:\\Users\\sorawatcher\\workspace\\coc-bot" web:build` | Web 端构建成功 | ✅ | |

### 补充验证：2026-03-16（超时配置调长）

| # | 操作 | 期望 | 结果 | 备注 |
|---|------|------|------|------|
| TO1 | `bun tsc --noEmit` | AI 流式调用超时与审卡超时改为可配置后仍可通过编译 | ✅ | 覆盖 `DashScopeClient` / `RoomCommand` |
| TO2 | 默认配置运行 | 未显式配置时，AI 流式调用默认 120 秒，审卡默认 20 分钟 | ✅ | 通过代码路径检查默认常量 |
| TO3 | 自定义环境变量 | `DASHSCOPE_STREAM_TIMEOUT_MS` 与 `ROOM_REVIEW_TIMEOUT_MS` 可覆盖默认值 | ✅ | 新增到 `.env.example` 与快速开始文档 |

### 补充验证：2026-03-16（管理端认证失效跳转）

| # | 操作 | 期望 | 结果 | 备注 |
|---|------|------|------|------|
| AD1 | 管理端 API 返回 401 | 清理本地 `admin_secret` 并直接回首页 | ✅ | 覆盖通用 `request(..., 'admin')` 分支 |
| AD2 | 管理端上传知识库 / 上传模组文件返回 401 | 同样清理本地 `admin_secret` 并直接回首页 | ✅ | 单独处理了 `FormData` 上传链路 |

### 补充验证：2026-03-16（首页入口路由）

| # | 操作 | 期望 | 结果 | 备注 |
|---|------|------|------|------|
| HP1 | 浏览器访问 `/` 且本地存在 `player_token` | 仍停留在首页入口，不自动跳到玩家端 | ✅ | 只有 `/player` 或显式 `?token=` 登录链接才会进入玩家端 |

### 第一阶段：启动 & 基础验证

| # | 操作 | 期望 | 结果 | 备注 |
|---|------|------|------|------|
| 1 | `bun run src/server/index.ts` | WebSocket 已连接 + HTTP server listening | ✅ | 重复启动自动 kill 旧实例（PID 文件机制） |
| 2 | `.help` | 返回所有命令列表（含 .room、.mod，不含 .campaign） | ⬜ | |
| 3 | `.r 1d100` / `.r 3d6*5` / `.r 2d6+6` | 正常骰点输出 | ✅ | |

### 补充验证：2026-03-15（模组资产层）

| # | 操作 | 期望 | 结果 | 备注 |
|---|------|------|------|------|
| B1 | `bun x tsc -p c:\\Users\\sorawatcher\\workspace\\coc-bot\\tsconfig.json --noEmit` | 后端与共享类型通过编译 | ✅ | 覆盖 `SessionState` / `ContextBuilder` / `KPPipeline` / `AdminRoutes` / `web/src/api.ts` |
| B2 | 在 `web/` 目录执行 `bun run build` | 前端构建成功 | ✅ | 验证新增模组资产 API 类型未破坏现有页面构建 |
| B3 | 检查 DB schema | 存在 `module_entities` / `module_items` / `module_rule_packs` | ✅ | 由 `Database.ts` 迁移创建 |
| B4 | 检查导入链路 | 模组导入后可触发元数据 / 资产 / 规则包三路提取 | ✅ | 代码路径已接入，待真实模组数据联调 |
| B5 | 检查运行时事件 | `register_entity` / `register_item` / `item_change` 已进入 `kp_events` 类型集 | ✅ | 通过类型与实现检查 |

### 补充验证：2026-03-15（开场导演与推进导演）

| # | 操作 | 期望 | 结果 | 备注 |
|---|------|------|------|------|
| D1 | `bun x tsc -p c:\\\\Users\\\\sorawatcher\\\\workspace\\\\coc-bot\\\\tsconfig.json --noEmit` | 新增房间关系、导演偏好、OpeningDirector、SessionDirector 类型与调用全部通过编译 | ✅ | 覆盖 `CampaignHandler` / `SessionState` / `ContextBuilder` / `PlayerRoutes` / `RoomCommand` |
| D2 | 在 `web/` 目录执行 `bun run build` | 玩家端房间详情页的新关系/偏好编辑区可正常构建 | ✅ | 验证 `web/src/api.ts` 与 `RoomDetail.tsx` 的新增类型和调用 |
| D3 | 检查 DB schema | 存在 `campaign_room_relationships` 和 `campaign_rooms.director_prefs_json` | ✅ | 由 `Database.ts` 迁移创建 |
| D4 | 检查开场事件类型 | `opening_plan` / `director_marker` / `director_seed_resolved` / `director_cue` 已加入 `kp_events` 类型集 | ✅ | 通过 `SessionState` 类型与回放逻辑检查 |
| D5 | 检查开场生成链路 | `OpeningDirector` 采用 skeleton + beat 文本两步生成，beat 文本并行执行且单 beat 可独立 fallback | ✅ | 代码路径已接入 `CampaignHandler.startSession()` |

### 补充验证：2026-03-15（模组简介防剧透）

| # | 操作 | 期望 | 结果 | 备注 |
|---|------|------|------|------|
| M1 | `bun x tsc -p c:\\Users\\sorawatcher\\workspace\\coc-bot\\tsconfig.json --noEmit` | 后端与共享摘要工具通过编译 | ✅ | 覆盖 `AdminRoutes` / `PlayerRoutes` / `ModCommand` / `src/shared/scenario/moduleDescription.ts` |
| M2 | 检查导入元数据 prompt | 自动简介只允许写单句开场钩子，只保留最初邀请、怪事或调查动机 | ✅ | 禁止提及真正身份、怪物/实体、仪式、时间循环、终局等 |
| M3 | 检查玩家端展示链路 | `/player/modules` 与 `.mod` 对现有简介做单句防剧透收口 | ✅ | 当前已导入模组无需重导即可看到更克制的简介 |

### 补充验证：2026-03-15（参考资料脏行过滤）

| # | 操作 | 期望 | 结果 | 备注 |
|---|------|------|------|------|
| RF1 | `bun x tsc -p c:\\\\\\\\Users\\\\\\\\sorawatcher\\\\\\\\workspace\\\\\\\\coc-bot\\\\\\\\tsconfig.json --noEmit` | 玩家端参考资料接口与 Excel 抽取脚本新增清洗逻辑后仍可通过编译 | ✅ | 覆盖 `PlayerRoutes` / `scripts/extract-excel-data.ts` / `src/shared/reference/referenceDataSanitizer.ts` |
| RF2 | 请求 `/player/reference/armor` | 防具表不再返回 Excel 底部“术语解释”说明行 | ✅ | 接口层会自动过滤旧 JSON 中的脏行，无需重导 |
| RF3 | 请求 `/player/reference/vehicles` | 载具表不再返回 Excel 底部术语解释与追逐轮说明行 | ✅ | 抽取脚本也同步补上过滤，后续重建 JSON 不会再写入脏行 |

### 补充验证：2026-03-15（玩家端操作手册）

| # | 操作 | 期望 | 结果 | 备注 |
|---|------|------|------|------|
| MNL1 | 检查玩家端 `Manual.tsx` 的房间指令区 | `.room pc` 与“到房间详情页配置人物关系”的说明在 Web 操作手册中可见 | ✅ | 与当前房间关系/绑卡实际流程一致 |

### 补充验证：2026-03-15（角色卡空白 Excel 下载）

| # | 操作 | 期望 | 结果 | 备注 |
|---|------|------|------|------|
| XL1 | `bun x tsc -p c:\\\\\\\\Users\\\\\\\\sorawatcher\\\\\\\\workspace\\\\\\\\coc-bot\\\\\\\\tsconfig.json --noEmit` | 新增玩家端模板下载接口和角色卡页下载按钮后仍可通过编译 | ✅ | 覆盖 `PlayerRoutes` / `web/src/api.ts` / `web/src/pages/player/Characters.tsx` |
| XL2 | 玩家端“我的角色卡”页点击“空白卡下载” | 通过带鉴权的玩家 API 直接下载 `[充实车卡版本]空白卡.xlsx` | ✅ | 后端从仓库根目录读取模板文件，浏览器端用 blob 触发下载 |

### 补充验证：2026-03-16（`.jrrp` 语气与附加提示）

| # | 操作 | 期望 | 结果 | 备注 |
|---|------|------|------|------|
| JR1 | `bun x tsc -p c:\\\\\\\\Users\\\\\\\\sorawatcher\\\\\\\\workspace\\\\\\\\coc-bot\\\\\\\\tsconfig.json --noEmit` | `.jrrp [话题]` 新分支、prompt 收口和兜底文案调整后仍可通过编译 | ✅ | 覆盖 `JrrpCommand` / `jrrp.fallback.json` / 玩家手册与入门文档 |
| JR2 | `.jrrp` 无后缀 | 分数仍按日期固定，继续复用每日缓存评语 | ✅ | 旧 `jrrp_daily_cache` 结构未变 |
| JR3 | `.jrrp 跑团` / `.jrrp 上班` | 评语会参考后缀话题，但不进入当天缓存 | ✅ | 后缀只影响语境，不影响分数 |
| JR4 | `.jrrp` 超长后缀 | 过长后缀会被裁剪后再注入 prompt，避免无关长文本污染评语 | ✅ | 后缀仍只作为自然参考提示，不做人为词表分类 |
| JR5 | `.jrrp` prompt | AI 生成时应围绕具体号码本身写评语，而不是简单按高分/低分分档 | ✅ | 新 prompt 明确要求相邻数字也要写出不同味道，例如 34 和 35、66 和 68 不应写成同一类评价 |

### 补充验证：2026-03-15（筛卡提示 UI）

| # | 操作 | 期望 | 结果 | 备注 |
|---|------|------|------|------|
| U1 | `bun x tsc -p c:\\\\\\\\\\\\\\\\Users\\\\\\\\\\\\\\\\sorawatcher\\\\\\\\\\\\\\\\workspace\\\\\\\\\\\\\\\\coc-bot\\\\\\\\\\\\\\\\tsconfig.json --noEmit` | 新增模组编辑、创建房间、房间详情提示文案与样式不破坏类型 | ✅ | 覆盖 `ScenarioManager` / `Rooms` / `RoomDetail` |
| U2 | 在 `web/` 目录执行 `bun run build` | 前端构建成功，筛卡提示卡片与说明区域可正常打包 | ✅ | 主要验证样式类名和条件渲染 |
| U3 | 房间详情角色卡列表 | 每张卡可直接显示“符合要求 / 不符合”及原因标签 | ✅ | 依赖 `CharacterSummary` 新增 `primaryAttributeTotal` 与 `era` 摘要字段 |
| U4 | 房间详情角色卡列表操作区 | 不符合时仍可直接点击“编辑角色卡”修改后返回重选 | ✅ | 编辑入口复用现有 `/player?edit=:id` 路由 |
| U5 | 房间详情消息历史 | 消息历史改为独立 tab，显示区域显著扩大，进入/刷新时自动定位到最新消息 | ✅ | 覆盖 `RoomDetail.tsx` 的 tab 切换与 `RoomMessages` 自动滚动逻辑 |
| U6 | 房间详情消息气泡样式 | KP 与玩家消息以不同对齐和底色的气泡显示，长消息仍保持自动换行与可读性 | ✅ | 仅调整前端展示，不影响消息数据结构 |
| U7 | 房间详情高级样式 | tab 改为分段切换器，消息增加头像圆标、系统消息独立样式与更强层次 | ✅ | 继续只影响展示层，不改接口结构 |
| U8 | 房间详情概览样式 | 页头改为概览面板，成员列表升级为更强卡片化展示，加入房间按钮移至页头快捷操作区 | ✅ | 同时修正“当前用户是否已加入房间”的判断逻辑 |
| U9 | 房间信息页区块统一 | 成员、选卡、关系等区块统一为相同面板语言与标题说明，减少页面割裂感 | ✅ | 纯前端样式与布局优化 |
| U10 | 成员列表合规提示 | 左侧成员卡片直接显示当前角色卡是否符合房间职业/总点要求，并展示需调整原因 | ✅ | 与右侧选卡列表保持一致的即时反馈 |
| U11 | 消息历史时间分隔 | 长记录按日期插入分隔条，并在大时间跨度处显示间隔提示，阅读更容易定位阶段变化 | ✅ | 仅调整前端展示逻辑，不影响消息接口 |
| U12 | 消息重点高亮 | 对检定结果、线索推进、时间推进等常见消息自动显示类型徽标，提升长记录扫读效率 | ✅ | 基于消息文本启发式判断，只影响展示层 |
| U13 | 成员卡摘要增强 | 成员卡新增职业/主属性摘要，并用更明显的卡片状态区分已准备、需调整和未选卡 | ✅ | 不新增接口，仅利用已有房间成员数据派生展示 |
| U14 | 当前绑定角色卡摘要卡 | 房间详情会单独显示玩家当前绑定角色卡、是否符合房间要求及快捷编辑/取消绑定入口 | ✅ | 复用已有角色卡摘要数据，不新增后端接口 |
| U15 | 重点消息标题条 | 检定结果、线索推进、时间推进消息增加更强的标题条和状态标签，长记录可快速定位重点内容 | ✅ | 继续基于前端启发式分类，不影响消息存储 |
| U16 | 检定消息结果卡 | 检定和理智类消息按结果头、明细与警告拆层显示，长消息阅读结构更清晰 | ✅ | 继续只调整前端展示；基于消息文本轻解析 |

### 补充验证：2026-03-15（房间即跑团）

| # | 操作 | 期望 | 结果 | 备注 |
|---|------|------|------|------|
| R1 | `bun x tsc -p c:\\\\\\\\Users\\\\\\\\sorawatcher\\\\\\\\workspace\\\\\\\\coc-bot\\\\\\\\tsconfig.json --noEmit` | 房间详情共享化、管理端房间详情重构、旧 campaign 跳转链路通过编译 | ✅ | 覆盖 `PlayerRoutes` / `AdminRoutes` / `PlayerApp` / `RoomManager` / `RoomDetailShared` |
| R2 | 在 `web/` 目录执行 `bun run build` | 玩家端与管理端房间详情页、旧 campaign 跳转容器成功构建 | ✅ | 验证房间主体组件和 admin-only 管理区未破坏构建 |
| R3 | 玩家端导航检查 | 只保留“房间”，不再出现独立“我的团”导航 | ✅ | 旧入口仅保留跳转兼容 |
| R4 | 玩家端房间详情检查 | 消息历史、游戏时间、运行状态均可直接在房间详情查看 | ✅ | 不再需要第二个“团记录”对象 |
| R5 | 管理端房间详情检查 | 与玩家端共享主体内容，仅多出“管理区”承载导演偏好与运行时控制 | ✅ | 维持同一信息结构 |
| R6 | `.mod` / 玩家模组列表过滤 | 有文档仍处于 `pending` 导入状态的模组不会出现在玩家可见列表中 | ✅ | 管理端模组管理仍显示全部状态 |
| R7 | DashScope 自动配图 | `qwen-image-2.0-pro` 使用同步图像生成接口后，DOCX 导入自动配图不再因错误接口返回 `url error` | ✅ | 本地代码链路已修正，待真实百炼环境回归 |
| R8 | 模组场景图片聚合 | 管理端模组详情会同时显示上传图片、文档提取图片和文档补图；旧导入可经 manifest 回溯显示，新导入直接绑定到 module file id | ✅ | 覆盖 `import-pdfs.ts` / `AdminRoutes` / `ScenarioManager` |
| R9 | 模组删除级联清理 | 删除模组或删除模组文档时，会同时清理 `manifest` 条目、raw/chunks/keeper chunks 和相关图片库文件，不再遗留导入孤儿文件 | ✅ | 覆盖 `AdminRoutes.deleteModule` / `deleteModuleFile` / `deleteKnowledgeEntry` / `ImageLibrary` |
| R10 | 管理端模组图片路径与鉴权 | 模组详情图片聚合不再依赖当前工作目录，`<img>` 请求会自动附带 admin secret，独立页和列表页都能正确显示图片 | ✅ | 覆盖 `AdminRoutes` / `ImageLibrary` / `web/src/api.ts` / `ScenarioManager` |
| R11 | 管理端模组详情独立页 | `/admin/scenarios/:id` 可完整展示模组文档、场景图片、实体、物品和规则包，列表页可直接跳转 | ✅ | 覆盖 `AdminApp` / `ScenarioDetail` / `ScenarioManager` |
| R12 | 管理端模组列表收口 | 模组列表不再保留展开详情，查看与编辑统一进入独立详情页，避免两套详情交互并存 | ✅ | 列表页仅显示概览卡；详情页保留编辑能力 |
| R13 | 文档补图手动重生 | 文档自动补出的 AI 图片可在模组详情中直接“重新生成”，且通过 `createdAt` 版本参数绕开浏览器旧缓存 | ✅ | 覆盖 `AdminRoutes` / `web/src/api.ts` / `ScenarioManager` |
| R14 | 模组图片放大预览 | 管理端模组详情中的场景图片支持点击放大查看，预览层可显示来源文档与说明并支持 Esc 关闭 | ✅ | 覆盖 `ScenarioManager` / `ScenarioDetail` |
| R15 | 玩家 token 失效跳转 | 玩家端带鉴权请求收到 401 后会清理 `player_token` 并直接回首页，不再停留在失效页面 | ✅ | 覆盖 `web/src/api.ts`，含普通 JSON 请求与 Excel 导入 |
| R16 | 场景图片卡文案显示 | 管理端模组详情中的场景图片卡支持多行标题、更宽网格与分层说明，标题和介绍不再被过度截断 | ✅ | 覆盖 `ScenarioManager` 纯展示层样式 |
| R17 | 模组图片导入后即时可见 | `ImageLibrary` 读取会自动刷新磁盘状态，文档导入或自动补图完成后无需重启后端即可在模组详情看到新图片 | ✅ | 覆盖 `ImageLibrary` 读写一致性 |
| R18 | `.room pc` 自动绑定房间 | 当前群若只有一个未绑定群号的等待房间，`.room pc <角色卡名>` 会自动识别并绑定到当前群；也支持显式写 `.room pc <房间ID> <角色卡名>` | ✅ | 覆盖 `RoomCommand` 的房间查找与群绑定逻辑 |
| R19 | 角色卡编辑回填 | 打开 `/player?edit=:id` 时会加载原始角色卡 payload，并回填职业、属性、技能分配、装备、背景、法术与经历等主要表单区块 | ✅ | 覆盖 `PlayerRoutes` / `web/src/api.ts` / `CharacterForm` |
| R20 | 房间详情无效操作移除 | 玩家端房间详情不再显示“开始审卡”和“复制邀请指令”按钮，避免误导用户在该页走无效流程 | ✅ | 覆盖 `RoomDetail.tsx` / `web/src/api.ts` |
| R21 | 导演策略内收 | 玩家端和管理端都不再展示房间级导演偏好；`OpeningDirector` 改为使用系统内部全局默认策略，`preferredStartStyle=auto`，`expansionLevel=high` | ✅ | 覆盖 `StoryDirector` / `CampaignHandler` / `OpeningDirector` / `AdminRoutes` / `RoomManager` / `web/src/api.ts` |

### 第二阶段：车卡（Web 表单）

> 正式流程通过 Web 完成，提交后自动同步 bot，玩家无需发任何 QQ 命令。

| # | 操作 | 期望 | 结果 | 备注 |
|---|------|------|------|------|
| 4 | **私聊机器人**发 `.web login` → 打开链接 → 「我的角色卡」→「新建角色卡」 | 进入两步车卡向导 | ⬜ | 群内发 `.web login` 会提示去私聊 |
| 5 | Step 1：点「🎲 掷骰（4组）」 | 生成 4 组属性对比表，含总点 | ⬜ | |
| 6 | 点选一组属性 → 「确认并下一步」 | 属性锁定，进入 Step 2 | ⬜ | |
| 7 | Step 2：填姓名/年龄/职业/时代等 | 职业技能点实时计算，核心技能高亮 | ⬜ | |
| 8 | 分配职业点 + 兴趣点到技能栏 | 剩余点数实时更新，超额显示红色 | ⬜ | |
| 9 | 填写背景故事，点「💾 保存角色卡」 | 角色卡保存成功，跳转回角色列表 | ⬜ | |
| 10 | 在 QQ 群发 `.pc show` | bot 能读取到刚才 Web 提交的属性+技能 | ⬜ | 验证自动同步 |

> 备用/辅助指令（非主流程，可单独验证）

| # | 操作 | 期望 | 结果 | 备注 |
|---|------|------|------|------|
| A1 | `.coc 3` | 返回 3 组属性，含总点 | ✅ | QQ 内快速骰卡用 |
| A2 | `.pc new 爱丽丝·韦伯` / `.pc tag` | 创建/切换角色卡 | ✅ | |
| A3 | `.st 力量:65 体质:60 ...` | 属性录入成功 | ✅ | |
| A4 | `.st export` | 导出完整 .st 命令 | ✅ | |

### 第三阶段：AI KP 跑团（含技能检定）

> 技能检定（`.ra`、`.sc`、`.en`）是跑团中途由 KP 请求或玩家触发的操作，必须在跑团启动后测试。

#### 3.0 创建房间 & 邀请入团

| # | 操作 | 期望 | 结果 | 备注 |
|---|------|------|------|------|
| 11 | 群内发 `.mod list` | 列出可用模组（ID + 名称 + 简介摘要） | ⬜ | 若无模组显示"暂无" |
| 12 | 群内发 `.room create 今晚的团 [模组ID]` | 返回房间名称 + 房间 ID | ⬜ | 模组 ID 可省略 |
| 13 | 其他玩家发 `.room join <房间ID>` | 机器人**私发**带 token 的 Web 车卡链接，群内公告"链接已私发" | ⬜ | |
| 14 | 玩家打开链接 → 进入「房间」→ 选择 PC | PC 显示在成员列表；若不符合模组约束显示 ⚠️ | ⬜ | |

#### 3.1 开团

| # | 操作 | 期望 | 结果 | 备注 |
|---|------|------|------|------|
| 15 | 创建者在目标群发 `.room start <房间ID>` | AI KP 发出三段式开场白（场景描述 + 气氛铺垫 + 行动提示） | ⬜ | 开场白内容应符合模组世界观 |
| 16 | 发言「我四处打量这个房间…」 | AI KP 叙事回复，描述环境细节 | ⬜ | |

#### 3.2 技能检定（跑团中）

| # | 操作 | 期望 | 结果 | 备注 |
|---|------|------|------|------|
| 17 | `.ra 侦查`（KP 叙事后触发） | 读角色卡技能值，显示骰点+成功等级，AI KP 基于结果接话 | ⬜ | 先有 KP 叙事再检定 |
| 18 | `.ra 图书馆使用 65` | 手动指定值检定，结果正常 | ⬜ | |
| 19 | `.ra 困难侦查` / `.ra 极难心理学` | 困难/极难修正阈值正确 | ⬜ | |
| 20 | `.ra b2 侦查` / `.ra p1 侦查` | 奖励/惩罚骰显示并计算正确 | ⬜ | |
| 21 | `.ra 3# 侦查` | 连续三次检定结果 | ⬜ | |
| 22 | `.sc 1/1d6`（KP 触发 SAN 检定） | SAN 检定骰点 + 自动扣减当前 SAN，AI KP 描述心理创伤 | ⬜ | |

#### 3.3 多频道 / 私密信息

| # | 操作 | 期望 | 结果 | 备注 |
|---|------|------|------|------|
| 23 | 公开团正常开场 | 群内不出现 `【镜头：...】`，也不出现“当前开场频道分配已建立” | ⬜ | |
| 24 | 公开团中 AI 写出“只有你注意到……” | 内容仍在群里公开推进，不触发私聊 | ⬜ | |
| 25 | 公开团中 AI 误输出 `[PRIVATE_TO:调查员]...[/PRIVATE_TO]` | 内容回落成公开叙事，不丢消息，后端有 warning | ⬜ | |
| 26 | 手动 `.scene join 图书馆` / `.scene focus 图书馆` | 只有显式手动分线后，`.scene list` 才体现多频道 | ⬜ | |
| 27 | 秘密团模组中 AI KP 回复带 `[PRIVATE_TO:调查员]...[/PRIVATE_TO]` | 指定玩家收到私聊，群里不泄露内容 | ⬜ | |
| 23 | `.en 侦查`（本次检定成功后） | 掷成长骰，成功则技能值提升并更新角色卡 | ⬜ | |

#### 3.3 暂停 & 恢复

| # | 操作 | 期望 | 结果 | 备注 |
|---|------|------|------|------|
| 24 | `.room pause` | 暂停成功，保存当前场景状态 | ⬜ | |
| 25 | `.room resume` | AI KP 两段式回顾（上次结束位置 + 继续叙事） | ⬜ | |

#### 3.4 结束团

| # | 操作 | 期望 | 结果 | 备注 |
|---|------|------|------|------|
| 26 | `.room stop` | 结束 session，AI KP 收尾总结 | ⬜ | |

### 第四阶段：模组管理（Web 管理端）

> 管理员通过 Web 创建模组实体、上传资料文件和图片；玩家端可浏览模组信息并在创建房间时选择。

#### 4.1 创建与编辑模组

| # | 操作 | 期望 | 结果 | 备注 |
|---|------|------|------|------|
| 27 | 管理员登录 → 进入「模组管理」 | 显示模组列表（空） | ⬜ | |
| 28 | 点「＋ 新建模组」，填写名称/简介/时代/职业限制/主属性总点要求 | 创建成功，模组卡片出现在列表 | ⬜ | 职业限制应从标准职业列表多选；总点默认 460，可留空 |
| 29 | 点模组卡片展开，点「编辑」修改简介 | 修改保存成功，内容更新 | ⬜ | |

#### 4.2 上传文档

| # | 操作 | 期望 | 结果 | 备注 |
|---|------|------|------|------|
| 30 | 模组展开后，在「文档」区上传 PDF 文件，填写标签和说明 | 上传成功，状态自动轮询「⟳ 导入中」→「✅ 完成」 | ⬜ | 状态每 2s 自动刷新 |
| 31 | 上传 DOCX 文件 | 自动提取文字，建索引，状态同上 | ⬜ | mammoth 解析 |
| 32 | 点「🗑 删除」某文档 | 文件从列表消失，知识索引同步清理 | ⬜ | |

#### 4.3 上传与生成图片

| # | 操作 | 期望 | 结果 | 备注 |
|---|------|------|------|------|
| 33 | 模组展开后，在「图片」区上传图片（地图/道具图等），填写标签说明 | 图片缩略图显示，标签可见 | ⬜ | |
| 34 | 点「🤖 AI 生成图片」，填写描述后点生成 | 调用图像 API，生成后显示在图片区 | ⬜ | |

#### 4.4 玩家端 & QQ 端浏览模组

| # | 操作 | 期望 | 结果 | 备注 |
|---|------|------|------|------|
| 35 | 群内发 `.mod list` | 列出已创建模组，含 ID、名称、简介摘要 | ⬜ | |
| 36 | 群内发 `.mod info <模组ID>` | 显示模组详情（职业/属性约束）和创建房间示例命令 | ⬜ | |
| 37 | 玩家端侧边栏点「模组列表」 | 列出所有已创建模组，含时代标签和约束信息 | ⬜ | |
| 38 | 创建房间时打开模组下拉框 | 列出所有模组，选中后显示约束预览（职业/总点要求） | ⬜ | |

#### 4.5 跑团与模组联动

| # | 操作 | 期望 | 结果 | 备注 |
|---|------|------|------|------|
| 39 | 从已关联模组的房间触发 `.room start` | AI KP 开场白符合模组世界观（文档内容已索引） | ⬜ | |
| 40 | 发言触发 KP | AI 叙事内容与模组场景匹配 | ⬜ | |

### 第五阶段：KP Pipeline 健壮性

> 验证并发控制、超时处理、成员过滤、KP 模板系统。

#### 5.1 并发控制

| # | 操作 | 期望 | 结果 | 备注 |
|---|------|------|------|------|
| 50 | 跑团中快速连发 2-3 条消息 | 只出一次 KP 回复（合并内容），不出多个"正在思考" | ⬜ | drain loop 合并 |
| 51 | AI 思考中第二条消息立即返回 | 无"思考中"提示、无 KP 回复（排队中） | ⬜ | `queued: true` |

#### 5.2 超时与错误

| # | 操作 | 期望 | 结果 | 备注 |
|---|------|------|------|------|
| 52 | 模拟 API 不可用（如断网） | 60s 后玩家看到"⚠️ KP 暂时无法回应，请稍后再试" | ⬜ | 自动重试一次 |
| 53 | `.ra`（无参数） | 显示格式错误，**不触发** AI 思考 | ⬜ | `error: true` 标记 |
| 54 | `.sc`（无参数） | 显示格式错误，**不触发** AI 思考 | ⬜ | 同上 |

#### 5.3 成员过滤

| # | 操作 | 期望 | 结果 | 备注 |
|---|------|------|------|------|
| 55 | 非房间成员在跑团群发言 | KP 完全不回应 | ⬜ | `isSessionMember()` |
| 56 | 非房间成员在跑团群发 `.ra 侦查` | 骰子正常回复，但 KP 不接话 | ⬜ | 骰子命令本身不限制 |
| 57 | 非房间成员在跑团群发 `.kp` | KP 不回应 | ⬜ | `handleForceKP` 过滤 |
| 58 | 无关联房间的独立 session，任何人发言 | KP 正常回应（不限制） | ⬜ | 无 room 时不过滤 |

#### 5.4 KP 模板系统

| # | 操作 | 期望 | 结果 | 备注 |
|---|------|------|------|------|
| 59 | 管理端 → KP Studio → 查看内置模板 | 显示 5 个内置模板（经典/新手友好/硬核/演绎/宇宙恐怖），只读 | ⬜ | |
| 60 | 点「+ 新建」→ 调整五维滑块 → 填自定义设定语 → 保存 | 自定义模板出现在列表 | ⬜ | |
| 61 | 编辑/删除自定义模板 | 编辑保存成功，删除后消失 | ⬜ | |
| 62 | 房间 KP 设定选择自定义模板后开团 | KP 风格符合模板五维设定 | ⬜ | 行为描述注入验证 |

#### 5.5 PC 名称显示

| # | 操作 | 期望 | 结果 | 备注 |
|---|------|------|------|------|
| 63 | 跑团中玩家发言，查看房间详情消息记录 | 消息记录显示 PC 角色名而非 QQ 昵称 | ⬜ | `resolvePcName()` |

### 第六阶段：跑团房间完整 QQ 流程

> 全程通过 QQ 命令 + Web 车卡完成，验证新的 `.room` 指令体系。

| # | 操作 | 期望 | 结果 | 备注 |
|---|------|------|------|------|
| 41 | 群内 `.room create 夜半凶杀案` | 创建成功，返回 8 位房间 ID | ⬜ | 无需填群号 |
| 42 | 同群其他玩家发 `.room join <ID>` | 机器人私聊发 Web 链接（含 token），群内公告 | ⬜ | |
| 43 | 玩家点链接 → 进入「跑团房间」→ 选择角色卡 | PC 显示在成员列表 | ⬜ | |
| 44 | 创建者发 `.room list` | 列出自己创建/参与的活跃房间 | ⬜ | |
| 45 | 创建者发 `.room info <ID>` | 显示成员列表和各自 PC | ⬜ | |
| 46 | 创建者在目标群发 `.room start <ID>` | QQ 群收到 AI KP 开场白 | ⬜ | 可与创建时不是同一个群 |
| 47 | 发 `.room pause` → `.room resume` | 暂停/恢复正常，AI 生成回顾摘要 | ⬜ | |
| 48 | 发 `.room stop` | 结束 session，收尾总结 | ⬜ | |
| 49 | 管理员在后台「房间管理」删除进行中的房间 | 出现二次确认弹框，确认后删除成功 | ⬜ | |

> 结果标记：✅ 通过 / ❌ 失败 / ⚠️ 部分通过 / ⬜ 未测

---

## 二、问题记录

| # | 发现步骤 | 问题描述 | 严重程度 | 状态 | 修复说明 |
|---|---------|---------|---------|------|---------|
| — | — | — | — | — | — |

> 严重程度：🔴 阻断 / 🟡 影响体验 / 🟢 轻微

---

## 三、新需求记录

| # | 来源 | 需求描述 | 优先级 | 处理时机 | 状态 |
|---|------|---------|--------|---------|------|
| 1 | 设计 | **Web 车卡表单**：分两步——①掷属性（多组选一）②分配技能点（职业点+兴趣点实时预算）；提交后自动同步 bot，玩家无需发任何命令 | 高 | 📅 测完后改 | ✅ 已实现 |
| 2 | 设计 | **跑团房间系统**：房间不绑定固定群，任意 QQ 群可接着跑；`.room` 指令体系管理完整生命周期 | 高 | 📅 测完后改 | ✅ 已实现 |
| 3 | 设计 | **房间加入方式**：`.room join <id>` 直接加入并私发 Web 链接，无需 `.web room` 中转 | 高 | 📅 测完后改 | ✅ 已实现 |
| 4 | 设计 | **权限**：仅管理员 / 普通成员两级。管理员可删任意房间，普通成员可建团、提交 PC、触发开始 | 中 | 📅 测完后改 | ✅ 已实现 |
| 5 | 设计 | **PC 验证**：软验证，不符合模组要求显示 ⚠️ 但允许强行开始 | 中 | 📅 测完后改 | ✅ 已实现 |
| 6 | 设计 | **模组约束配置**：创建/编辑房间时可填写约束（年代/职业限制/主属性总点要求），房间详情展示约束并检查 PC | 中 | 📅 测完后改 | ✅ 已实现 |
| 7 | 设计 | **模组管理系统**：Admin 可创建模组实体，支持多文档（PDF/DOCX/TXT）+ 图片（上传或 AI 生成），模组关联房间，KP 叙事参考模组内容 | 高 | 📅 测完后改 | ✅ 已实现 |
| 8 | 设计 | **跑团导出/导入**：全量导出（团配置+PC+消息历史+场景状态），用于备份和数据迁移 | 低 | 💡 待评估 | 📝 |

> 处理时机：🔥 测试中立即改 / 📅 测完后改 / 💡 待评估
> 状态：📝 记录 / 🚧 开发中 / ✅ 完成

---

## 四、已实现功能概览

### 本次新增（2026-03-12）

#### 跑团房间 & QQ 指令体系

- **房间不绑定群**：`campaign_rooms.group_id` 为 nullable，创建时不填群号
- **`.room` 指令**（完整生命周期）：
  - `create` — 创建房间，可绑定模组 ID
  - `join` — 加入房间，私发带 token 的 Web 车卡链接
  - `start` — 在当前群开始跑团（仅创建者）
  - `pause / resume / stop` — 暂停/恢复/结束当前群的 session
  - `list / info` — 查看我的活跃房间 / 房间详情
- **`.mod` 指令**：`list [页]` / `info <ID>` — 在 QQ 内浏览模组
- **`.web login` 私聊限定**：群内发送返回提示去私聊，避免 token 泄露

#### 模组管理系统

- **DB**：`scenario_modules` 表（id / name / description / era / allowed_occupations / min_stats）+ `scenario_module_files` 表（关联模组的文档和图片，含 import_status）
- **后端 API**（`/api/admin/modules/*`）：
  - CRUD 模组（创建/查看列表/查看详情/编辑/删除）
  - 上传文档（PDF/DOCX/TXT）→ 后台触发建索引，状态写回 DB，前端自动轮询
  - 上传图片 / AI 生成图片（存储在 `data/knowledge/images/modules/{moduleId}/`）
  - 删除文档/图片
- **玩家 API**（`/api/player/modules`）：列出所有模组（含约束，不含文件详情）
- **前端 Admin**：`ScenarioManager`，模组卡片展开显示文档列表（上传/删除/状态自动刷新）+ 图片区
- **前端 Player**：「模组列表」页；创建房间时模组下拉选择 + 约束预览

#### Web 车卡两步向导
- **Step 1**：掷出 4 组属性对比表，玩家选一组
- **Step 2**：属性只读展示，选择职业后显示职业技能点/兴趣点预算，分配技能，填背景故事
- 提交调用 `playerApi.createCharacter()` / `updateCharacter()`，自动同步 bot DB

#### 启动稳定性
- `data/bot.pid` 管理：启动时自动 kill 旧实例，退出时清理

---

## 五、测试环境

- Bot 版本：`master`
- 测试时间：2026-03-12
- NapCat 版本：—（待填）
- 测试群号：—（待填）
- AI 模型：qwen3.6-plus（KP）/ qwen3.5-flash（guardrail）

---

*最后更新：2026-03-14（新增第五阶段：并发控制 / 超时重试 / 成员过滤 / KP 模板 / PC 名称）*
