# 群聊 AI 图片鉴别：调研与接入方案

调研与实现日期：2026-11-06。状态：本地通用和二次元两条检测路线已安装并激活，已完成原生验证、真实模拟群及公开二次元保留集的本地压缩模拟评测。候选比较表引用的论文/发布者指标与本项目实测分开；实测数据、置信区间和局限见[二次元专项报告](chat-ai-image-benchmark-20261106.md)，真实QQ往返仍未验证。生产激活记录见[测试日志](../TEST_LOG.md)。

同日后续测出：旧通用模型在二次元原图保留集手绘误报83/100；增加Apache-2.0的AI-Anime-ViT INT8专用路线后为5/100，720缩图＋JPEG60为3/100。整图AI检出约62%—66%，局部改绘原图仅5/100，不能把低分解释成手绘或排除AI参与。现在根据实际图片选择`domain=anime`或`general`；图像类型与调用时机仍由模型判断，没有关键词分类器。专用模型缺失时不退回通用模型对二次元下结论。

## 通用首版与后续二次元扩展

工具为 `inspect_image_authenticity(image_ref)`，只接受本群登记或本群来源的图片。使用上述接收文件的原始字节，先保留并检查 C2PA，再运行本地 Community Forensics Frontier ONNX 检测器；实际代码将图片解码/视图准备与原字节凭据读取分别处理，两者不会相互覆盖。它不是 OwensLab 官方模型更新，而是模型卡标明 MIT 的第三方微调版。选择它作轻量实验首版，不表示已验证它优于候选中的大模型。

Bun 负责群权限、排队、原文件读取、子进程和回传校验；独立 Python 3.12 环境用 Pillow、ONNX Runtime CPU 和官方 `c2pa-python==0.38.0` 推理/验签。该版本实际提供 Windows 轮子；探针发现较新的 0.38.2 当时没有对应轮子，因此没有采用。模型约43.8MB，固定提交和 SHA-256；C2PA 使用固定提交的官方信任列表，安装阶段下载并校验，运行时不读取远端清单或在线 OCSP。

原文件最多30MiB、6000万像素、单边32768；单进程 CPU 两线程，全局串行、最多4项等待、包含排队的60秒期限，输出64KiB/错误16KiB，取消后等待实际退出。原图短边不足256像素，或缩放中间图超出32768单边/1600万像素时，保留凭据检查，像素分数和范围为 `null`、信号为 `not_assessed`。其余按模型卡几何/归一化，采用 Pillow bicubic 缩放短边440、中心384裁切，并报告实际中心区域；尚未复现发布者全部数值对齐或完成 QQ 校准。

低分辨率退出来自实际失败：第一轮模拟群中，96×96程序绘制圆形得到偏 AI 分数，说明不能将它作为可靠参考。修正后同图不再运行像素分类。第一轮和修正后的作者草稿仍出现来源/痕迹的过度推断，既有独立复核均拦截并返修；不能据此宣称作者每次都判断正确。仅摘要 C2PA 活动清单，不把当前签发者信任扩大到所有历史素材声明；本版没有通用 EXIF/PNG 工作流鉴别和 SynthID 检测。

安装及本地验证：

```powershell
bun run chat:image-authenticity:install
bun run chat:image-authenticity:smoke
bun run chat:image-authenticity:smoke --image=C:/path/to/image.jpg
bun test ./scripts/chat/image-authenticity.test.ts
bun tsc --noEmit
```

默认 `CHAT_IMAGE_AUTHENTICITY=local`，可设 `off`。缺少安装、失败或超时明确返回没有可用检测，不自动联网下载或回退付费服务。`smoke` 默认用程序绘制图、模拟群和本地文件，不连接 QQ 或读生产数据库；它验证接入，不给准确率背书。权重、信任快照、解释器和报告位于忽略目录 `data/chat/image-authenticity/`。代码和工具定义需重启 bot 加载；不要求重启 Broker、清空记忆或手动重置群会话。

本机已于2026-11-06北京时间12:40空闲重启并确认HTTP/QQ/聊天就绪，新工具代码已激活；没有手动会话重置，聊天、记忆、人设、便笺和成员数据哈希一致。真实群效果仍不能用模拟验收代替。

## 结论

可以内置一个按需调用的 AI 图片辅助鉴别工具。建议将来源凭据、模型检测分数、原始出处分别返回，让聊天模型结合证据回答，并允许无法判断。只靠大模型看手指、画风、文字等视觉细节，不足以做可靠的生成来源鉴别。

优先采用本地方案：C2PA 凭据验证，加一个通用检测器；用真实 QQ 转发样本比较 Smaug、Community Forensics 和轻量 ONNX 候选，再确定生产模型。二次元插画单独评估。现有反搜和看图工具可辅助查出处。商业 API 保留为可选提供方，不预设其效果优于本地模型。

## 可用的库、模型与服务

| 方向 | 已核实资料 | 能提供什么 | 对本项目的判断 |
|---|---|---|---|
| 签名来源凭据 | [当前 @contentauth/c2pa-node](https://github.com/contentauth/c2pa-js/blob/main/packages/c2pa-node/README.md)、[官方文档](https://contentauth.github.io/c2pa-js/) | 读取、验证 C2PA 清单，查看创建/编辑和数字来源声明 | 值得接入；不是通用像素检测器。必须区分内容绑定、签名和签发者信任。官方文档要求 Node.js 22+，没有据此证明 Bun 兼容 |
| 新通用检测器 | [Abacus.AI Smaug](https://huggingface.co/abacusai/Smaug-AI-Image-Detector) | 439M 参数图像编码器和分类头，支持本地推理，Apache-2.0 | 优先参加离线比较；发布者报告 OpenFake Reddit AUC 0.973、固定 5% 误报率时召回 86.7%，不能换算成本群正确率。速度、内存和二次元效果待测 |
| 学术基线 | [Community Forensics 作者仓库](https://github.com/JeongsooP/Community-Forensics)、[官方 384 权重](https://huggingface.co/OwensLab/commfor-model-384) | 已发布 224/384 输入模型和单图推理示例，代码与该模型卡标明 MIT | 适合作为来源清楚、可复现的基线；推理不需要下载论文的 TB 级训练集 |
| 轻量部署候选 | [Thermostatic Frontier 2026-08](https://huggingface.co/Thermostatic/community-forensics-frontier-detector-2026-08) | 基于 Community Forensics 的第三方微调，发布约 43.8MB FP16 ONNX 和校准/鲁棒性报告，模型卡标明 MIT | 可以试 CPU；不是 OwensLab 官方升级版。发布者明确报告小面积 AI 合成、极低分辨率等失败项，不能只引用好看的总分 |
| 二次元研究 | [AnimeDL-2M / AniXplore 论文](https://arxiv.org/abs/2504.11015)、[作者项目](https://flytweety.github.io/AnimeDL2M/)、[仓库](https://github.com/FlyTweety/AnimeDL2M) | 包含整图生成与局部改绘，研究二次元检测和定位 | 适合指导样本和任务设计；公开论文/数据入口不等于已经核实可直接部署的模型权重、许可证和完整推理包 |
| 二次元现成候选 | [Slopscan-Anime 模型卡](https://huggingface.co/Dominik72/Slopscan-Anime) | ConvNeXt V2、1024 输入，有 ONNX，模型卡为 CC-BY-NC-4.0 | 可作为非商业实验候选；同源站点标签划分的高准确率不能代表本群效果，插画和照片不能混用结论 |
| 较早的开源方法 | [UniversalFakeDetect](https://github.com/WisconsinAIVision/UniversalFakeDetect)、[NPR](https://github.com/chuangchuangtan/NPR-DeepfakeDetection)、[AIDE](https://github.com/shilinyan99/AIDE) | 特征分类、邻近像素关系、混合特征等检测路线，有论文和实现 | 适合方法对照，不能因为论文基准分高就默认适配今天的新生成器；采用前分别复核代码、权重和依赖许可 |
| 扩散重建 | [DIRE 作者仓库](https://github.com/ZhendongWang6/DIRE)、[ICCV 2023 论文](https://openaccess.thecvf.com/content/ICCV2023/html/Wang_DIRE_for_Diffusion-Generated_Image_Detection_ICCV_2023_paper.html) | 用扩散模型重建误差辅助分类 | 多一道重建过程，工程复杂度更高，不优先作为群聊首版；作者仓库已归档 |
| 商业通用 API | [Sightengine 文档](https://sightengine.com/docs/ai-generated-image-detection)、[Hive 文档](https://docs.thehive.ai/reference/ai-generated-image-and-video-detection-1) | 上传图片获得生成检测分数；另有生成器分类输出 | Bun 可通过 HTTP 接入，需要账号、调用预算和图片外传取舍；本次没有申请账号、付费或上传群图，价格与实际效果未验证 |
| 隐形水印 | [Google SynthID 官方说明](https://deepmind.google/models/synthid/)、[2026-10 官方开放公告](https://blog.google/innovation-and-ai/models-and-research/google-deepmind/synth-id-ai-content/) | 检查采用 SynthID 的生成系统留下的信号 | 有价值但覆盖有边界。本次核实了公开检测网站，没有核实适合本项目自动调用的通用 API；不把开源 synthid-text 当作图片检测库 |

### 凭据和元数据怎样解释

C2PA 存在不等于整图由 AI 生成，也可能记录相机拍摄或普通编辑。需要检查实际的创建/编辑动作、数字来源类型和素材链，并报告签名信任情况。可信凭据声明的 AI 编辑也不能自动扩大为整图生成。普通 EXIF、PNG 文本块、生成参数和工作流只属于可自行修改的元数据线索；相机信息也不能单独证明画面为真人创作。

截图、转码和分享可能丢失凭据。没有 C2PA、没有生成参数、没有检出水印都不能证明非 AI。凭据与水印有各自覆盖范围，不能把“未检出”合并成人工创作结论。[来源凭据说明](https://ori.hhs.gov/content-provenance)、[C2PA 当前实现与数字来源类型](https://github.com/contentauth/c2pa-js/blob/main/packages/c2pa-node/README.md)。

## 值得读的论文，以及它们影响的工程选择

1. [Community Forensics，CVPR 2025](https://openaccess.thecvf.com/content/CVPR2025/html/Park_Community_Forensics_Using_Thousands_of_Generators_to_Train_Fake_Image_CVPR_2025_paper.html)：研究增加训练生成器多样性带来的泛化收益。其数据包含 4803 个模型生成的 270 万张图片；工程上更值得关注训练覆盖与新生成器，而不是只比较网络名字。
2. [How well are open sourced AI-generated image detection models out-of-the-box，2026，10 月修订预印本](https://arxiv.org/abs/2602.07814)：比较 23 个检测器版本、12 个数据集，显示排名随数据集变化，新生成器仍难检测。其摘要与正文表格的部分汇总数字存在差异，不把某个平均准确率用作上线保证。
3. [NTIRE 2026 Robust AI-Generated Image Detection in the Wild](https://arxiv.org/abs/2604.11487)：评估包含裁切、缩放、压缩和模糊等变换，覆盖 42 个生成器、36 种变换。直接支持把 QQ 转发、缩图和截图纳入验收，而不是只测原始大图。
4. [AnimeDL-2M，2025](https://arxiv.org/abs/2504.11015)：显示自然图像领域的检测/定位方法迁移到二次元有明显差距，并区分整图生成与局部修改。支持为插画、漫画、游戏截图分别建立验证集。
5. [WildFakeToolBench，2026-10-22 预印本](https://arxiv.org/abs/2610.31152)：研究实际图像处理对检测的影响。对本项目的启示是记录输入和变换，承认二次处理会改变检测结果；本次仅阅读论文，没有执行其中的图像处理工具。

## 与当前项目怎样接

### 现有能力

- `src/chat/ChatMedia.ts` 的 `loadOriginal` 是私有方法，已有 30MiB 原文件读取上限、本地登记文件读取和 QQ 过期链接刷新。这里的“原文件”是当前可以从 QQ 或收藏取到的字节，不保证是创作者未经处理的原始导出。
- `src/chat/ChatImage.ts` 的 `prepareImageForModel` 负责预览、方向纠正、分块和编码。这些视图适合看图，但不能直接当取证原文件，也不能擅自代替检测模型规定的预处理。
- `src/chat/ChatTools.ts` 已有本群 `image_ref` 校验、`view_image`、`reverse_image_search`，可以复用来源登记和按需工具调用。
- `src/chat/prompts/skills/vision/SKILL.md` 已要求不靠画风整齐、不认识出处等线索猜 AI。新的证据解释仍放在这个 skill，参与时机继续按参与准则判断。

### 拟议工具

新增 `inspect_image_authenticity(image_ref)`，首版只接受本群已登记图片，不接受模型提供的任意本地路径、任意模型下载地址或可执行命令。实现时为 `ChatMedia` 新增有明确群范围校验的取证读取接口，复用私有原文件读取；不能直接将其开放给任意引用。

顺序建议：

1. 校验群归属、取消信号、大小，取得接收文件字节，计算 SHA-256。
2. 在任何重新编码前检查 C2PA 和有界元数据，区分凭据缺失、损坏、签名不可信、验证成功及验证未完成。
3. 根据选定模型的官方流程从同一份字节解码和预处理，运行本地检测器，记录模型版本、权重哈希、输入处理和原始分数。
4. 将结果作为证据交给聊天模型；需要查出处时另用现有反搜、读取来源和实际图片比较。反搜候选或页面上的 AI 标签同样需要核实。

建议返回的业务字段，以下不是已实现的 API：

```text
imageRef / sourceSha256 / receivedBytes / receivedDimensions
provenance: status, contentBinding, signatureTrust, claimedActions, aiUseScope
metadata: status, unverifiedHints
detectors: modelId, revision, weightsSha256, preprocessingId, rawScore, calibrationScope
limitations / checksNotPerformed / elapsedMs
```

不要直接返回一个合成的“AI 概率”。不同模型的分数、模型间一致、作者自测的校准值都不等于本群图片的真实后验概率；未经本群代表性样本校准，也不宜简单平均几个模型分数。

### 运行方式与依赖

Bun 继续作为项目宿主。C2PA 和 ONNX Runtime 都含原生模块，需要在当前 Windows/Bun 版本单独做安装、加载和实际推理验证。ONNX 官方预编译表列出 Windows CPU/DirectML，不能直接假设 Windows 的 Node 包支持 CUDA，也不能从 Node 支持表推出 Bun 兼容。[ONNX Runtime 官方安装与平台表](https://onnxruntime.ai/docs/get-started/with-javascript/node.html)。

如果 Bun 原生模块兼容或取消回收不合适，可以沿用项目已有本地音频模型的独立进程模式：Bun 宿主调度，专用本地 Python 环境负责推理。单次 JSON 协议、进程超时和终止、独立缓存、串行执行和全局有界排队；不把推理塞进未受限的聊天工作任务。实际 CPU 延迟与显存预算要实测，不能直接照抄作者硬件结果。

权重在安装阶段固定 revision、哈希和许可证，放忽略的运行目录；运行时离线，避免从模型卡示例动态下载并执行远端 Python。原生凭据解析也宜放可回收进程内。远端清单、证书在线查询和信任列表更新是不同网络动作，需显式限制；离线无法完成的检查返回未完成，不能声称全部验证通过。

二次元扩展使用固定约88.9MB的Apache-2.0 ONNX权重，双线安装后模型文件共约132.7MB。二次元整图按bilinear缩放512×512、均值/标准差0.5归一化；两类logit之差形成模型分数，0.65阈值仅在100组公开配对图的校准部分选择。与原通用中心裁切分别记录实际检测范围，并由宿主按请求模型绑定权重、版本和分数公式。`requestedDomain`只记录调用者选用的领域。具体来源、固定提交与完整结果见[专项报告](chat-ai-image-benchmark-20261106.md)。

`c2pa-node` 旧仓库已归档。Context7 这次返回的 `createC2pa().read()` 属旧接口资料；落地应以当前 `@contentauth/c2pa-node` 的 `Reader` 等接口为准，并固定版本。[旧仓库](https://github.com/contentauth/c2pa-node)、[当前维护入口](https://contentauth.github.io/c2pa-js/)。

### 回复与参与

群友引用图片询问时，模型决定调用工具。普通发图不自动鉴别或点评，不加关键词触发器。视觉细节只是可见观察；检测模型分数、凭据声明和确认出处分别叙述。判断照片/插画、是否需要追查和如何解释仍由模型结合画面与问题决定，不用关键词分类器替代。

可以这样回答：

> 检测器偏向 AI 生成，不过目前只拿到了转发图，没有可验证的来源凭据，这个结果只能参考。

> 这份文件的可信来源凭据记录了 AI 编辑；它说明用过 AI，不能据此说整张图都是生成的。

> 这次没检出明显生成信号，但这不能证明是手绘；这类插画也还没在本群样本上验证过。

工具错误、未安装模型、超时、未知领域、只检查首帧、局部生成覆盖不足都要实际报告。具体语气由现有表达 skill 决定，不把上述示例变成固定回复模板。

## 接入前的比较与验收

先冻结一组来源明确的本地样本，涵盖照片、手绘二次元、常规数码绘画、3D 渲染、游戏截图、表情包，以及多个新旧生成器的 AI 图。局部 AI 修改单列。作者原稿、可靠创作记录或受控生成任务才作标签依据；不能用另一个检测器给样本当真值，也不能把未经核实的站点标签当作确定标签。

同一原图制作原尺寸、缩图、不同 JPEG 质量、截图和实际 QQ 往返副本。来自同一原图、作者或近重复系列的变体保持在同一划分，避免用压缩副本在验证和测试之间泄漏。实际 QQ 样本需另行明确授权发送和取得；本次没有发送实验图片。没有足够可核实的二次元样本时，结果只适用于已测领域。

对每个领域分别报告：人工作品误报率、AI 召回、无法判断比例、固定低误报率下的召回、样本数和区间，以及冷启动/热推理延迟、峰值 RAM/显存。AUC 是排序指标，不能写成准确率；不能只报将 AI 图和照片各取一半之后的总准确率。检测器阈值从验证集选择，测试集只作一次冻结评估；保留冲突和失败样本。

小样本中没有误报，也不足以证明误报率低于 1%。例如 300 个独立人工样本零误报，一侧 95% 二项上界仍约为 1%；按领域划分之后更需要说明证据量。若限定条件下的检测收益不足，就保留凭据和查出处能力，模型检测明确标为实验。

工程验证另覆盖跨群拒绝、过期链接刷新、格式/像素/元数据载荷上限、取消超时、进程退出和并发预算；样本与权重不进 Git。完成代码后运行 `bun tsc --noEmit`，并只添加与这些真实边界有关的针对性回归。

## 实施顺序与当前边界

1. 离线对比：官方 Community Forensics 作基线，Smaug 作新模型候选，44MB ONNX 作轻量候选；二次元另测。
2. 接入本地来源凭据和选出的一个检测器，补充可验证证据、未知状态与 skill 解释，不必一开始装一组大模型。
3. 用隔离 QQ 替身验收工具调用和回复，再决定生产启用；真实群效果另有代表性样本评估。
4. 本地结果不足且需要外部检测时，再比较有正式 API 的供应商、调用成本和外传范围。

上面的实施顺序保留后续比较方向；当前完成通用/二次元两模型的公开样本比较、独立保留集本地压缩模拟评测和专项模型接入，其余候选、照片准确率、真实QQ和新生成器泛化仍未覆盖。用户明确选择本轮只做本地压缩模拟，没有调用付费检测 API 或向真实 QQ 发送实验图片。实际安装、测试与生产状态分别记在[测试日志](../TEST_LOG.md)，不把这批公开样本结果当作所有图片的保证。
