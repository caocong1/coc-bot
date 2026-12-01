# 聊天音频

聊天模式通过 `send_audio` 发送独立QQ语音气泡或音频文件。默认`tianjin_male`采用本地CosyVoice3 B版参考音频零样本合成，加上用户选定的第一档轻微提亮：音高×1.08、基础语速×1、限峰0.98；保持B的参考音频和台本，不使用A版方言指令或旧Dylan降调。Doge每次发人声语音前仍先将实际台本改写成评书、相声口吻，保留事实与原意，再合成、后处理并复核。无需语音API密钥，音效来自本地素材，音乐生成尚未接入。

## 安装与配置

1. 默认轻微提亮需要服务进程可运行FFmpeg和FFprobe；不在PATH时在.env分别设置CHAT_FFMPEG_BIN和CHAT_FFPROBE_BIN的绝对路径。NapCat语音转码也需正常工作；语音气泡通常经其转换为QQ支持的SILK，音频文件保留原容器。
2. 安装uv和git，执行`bun run chat:tts:cosyvoice:install`。安装独立Python 3.10、PyTorch/torchaudio 2.3.1 CUDA 12.1和固定推理依赖，准备约5.1GiB官方模型、固定源码提交及参考音频；权重和参考素材核对SHA-256，已有源码若版本不同或存在修改会停止，不覆盖。仅CPU的机器加`--cpu`。全部运行文件保存在忽略目录`data/chat/tts/cosyvoice3/`。
3. 默认`CHAT_TTS_PROVIDER=local`、`CHAT_TTS_DEFAULT_VOICE=tianjin_male`，无需Key。CosyVoice的`CHAT_TTS_DEVICE=auto`在CUDA可用时使用GPU，可显式选`cpu`或`cuda`；显存不足会报错，不改用别的声音。默认4线程、单个作业、300秒超时。每次使用短生命周期进程，结束释放模型资源；冷启动和CPU合成可能较慢。Qwen的auto另保留5GiB空闲显存阈值。
4. 重启bot加载新的生成器；账号规则纳入会话规则摘要，下一轮按摘要变化自动换新原生会话，保留QQ历史、长期记忆和人设版本。`.env.example`列出模型/源码/参考音频路径、参考台词与SHA-256、音色和时长/字符限额。

可选的Dylan（北京男声）和Serena（温暖女声）仍使用Qwen3-TTS 1.7B CustomVoice，另运行`bun run chat:tts:install`准备独立Python 3.12、PyTorch 2.9.1 CUDA 12.8及约4.5GB模型。它们的`instruction`交给`generate_custom_voice(..., instruct=...)`；不按情绪词映射语气。0.6B CustomVoice不支持该指令，不能替代需要情感控制的1.7B模型。

`tianjin_male`调用`inference_zero_shot`，固定使用B试听的参考音频、参考台词、种子42及`text_frontend=False`。合成后按第一档试听的确切滤镜`asetrate=25920,aresample=24000,atempo=0.9259259259259258,alimiter=limit=0.98:level=false`提亮，保持接近原时长，不截断或补静音。B没有任意情感指令控制能力；`instruction`仅记录文案意图供复核，不输入零样本模型。评书相声风格仍落实在实际`text`：自然叙述、铺陈、停顿、设问自接或合适包袱；认真内容克制，事实/数字/名字/条件/承诺准确，不设固定开场、触发词或笑点配额，不改变文字聊天风格。

运营者配置的Qwen固定音色仍支持[FFmpeg音高/速度后处理](https://ffmpeg.org/ffmpeg-filters.html#asetrate)。旧Dylan的音高×0.85、基础速度×1.088属于旧配方，不是当前B版的第一档轻微提亮。所有需要后处理的音色在FFmpeg缺失、处理失败或取消时都不返回未处理原声，也不回退其他音色；后处理完成后仍校验实际大小、时长、哈希并进入发送复核。

仍支持运营者自定义描述式设计音色：`bun run chat:tts:install --voice-design`额外准备约4.5GB的独立**1.7B VoiceDesign**模型，调用`generate_voice_design`，不传Dylan的speaker。固定模型提交`5ecdb67327fd37bb2e042aab12ff7391903235d3`并校验权重；相同解码权重可经哈希验证后复用。默认目录`data/chat/tts/voice-design`，可用`CHAT_TTS_DESIGN_MODEL_DIR`迁移。`list_audio_voices`逐项返回实际模型和就绪状态；固定配方检查FFmpeg，设计配方检查独立模型，未就绪不回退其他音色或收费服务。设计时固定随机种子以复用配方，描述式声线/口音仍需试听。

`CHAT_TTS_VOICES_JSON`覆盖整个音色表，普通项包含`id/name/description`。本地固定配方可增加`local:{speaker,instruction,pitchFactor,speakingRate}`，例如`{"id":"my_male","name":"固定男声","description":"已试听的男声配方","local":{"speaker":"Dylan","instruction":"天津口音，情感按本句要求调整。","pitchFactor":0.85,"speakingRate":1.088}}`。音高与基础速度系数范围均为0.8至1.2；`instruction`最多500字。自定义设计项改用最多500字的`design`声线描述，与`local`互斥；两种扩展都只允许local提供者。运营者基础声线要求与模型本句表达一起记录和复核，固定speaker/音高/速度也记入来源与缓存键，配方变化不沿用旧音频。

离线进程只接收本次确切台本和所需生成参数、运营者模型/源码/参考素材路径及输出路径，不接收整段群聊、API密钥、代理或个人Python配置。使用`-I -X utf8`、离线标志和环境白名单；CosyVoice每次核对参考SHA-256，拒绝网络连接与DNS解析，关闭不需要的可选文本前端初始化，只读取已安装的官方模型，PyTorch权重由官方实现按`weights_only=True`加载。Qwen读取本地safetensors。安装需联网，生成无按次API费用；取消先回收子进程，再清理已验证位于音频目录内的临时子目录。

百炼适配器保留为显式可选项：只有管理员设置 `CHAT_TTS_PROVIDER=bailian` 才使用云接口并按供应商收费。已有 `DASHSCOPE_API_KEY` 不会自动开启收费语音，也没有本地失败转云的回退。云接口的地域/业务空间域名、模型、音色和专用密钥须与账号实际权限一致；SWE/Coding Plan登录不代表语音模型权限。当前默认实现与验收均不依赖此项。

CosyVoice音色可在`CHAT_TTS_VOICES_JSON`项中配置`postprocess:{pitchFactor,speakingRate,peakLimit}`，与`engine:"cosyvoice3"`一起使用。音高/基础速度范围0.8至1.2，限峰范围0.1至0.99；默认第一档为`{pitchFactor:1.08,speakingRate:1,peakLimit:0.98}`。参数作为数值验证，不接受任意滤镜字符串；完整配方进入缓存和来源，避免复用未处理B或第二档样音。

## 模型工具与人设

| 工具 | 用途 |
| --- | --- |
| `list_audio_voices` | 查询实际提供者、是否收费API、可用性、音色与限额 |
| `synthesize_speech` | 按确切 `text`、`voice`、`instruction` 准备本群 `audio_ref` |
| `search_sound_effects` | 检索素材描述/标签，返回候选，由模型自行选择 |
| `get_sound_effect` | 校验选中素材字节、音轨、来源和许可，准备本群引用 |
| `import_audio` | 从本群任务产物或公网HTTPS导入现成音频；不接受任意宿主路径 |
| `send_audio` | 显式指定 `delivery=voice/file`，复核后发送并返回实际回执 |

语气、音色、是否使用声音、形式和发送时机都由模型结合人设、账号角色、表达与参与 skill 判断。没有情绪关键词分类、随机语音比例或角色自动叫声。狗角色不强制犬吠；真实狗叫/猫叫使用录音素材，不能用朗读“汪汪”冒充。规则维护在 `src/chat/prompts/skills/conversation/SKILL.md`，与 `reply-review`、`reply-basis`、轮次提示一致。

账号语音偏好由对应账号characters.json交给作者和独立复核。Doge默认选tianjin_male B版加第一档轻微提亮，每次人声语音先将实际台本改写成评书相声口吻，再合成、后处理和复核；叙述节奏与贴切包袱服从语境，认真内容克制，事实和承诺准确。文字聊天保持原风格，后续当次明确请求优先，不把该账号偏好推广给其他账号。模型仍显式指定voice，来源元数据包含实际提亮/速度/限峰配方。

口音偏好不设定角色籍贯。账号可另有不主动讲述的玩笑背景，由同一角色描述约束作者与复核；普通聊天、口音评价和随口玩梗不自动打开身世介绍。持续明确追问或少见贴切情境下仅可点到为止，不能变成真实外星来源、设备或功能的声明；无触发词、透露概率或计数器，也不增加实际翻译器服务。

准备成功不等于发出。发送复用文字发送的串行交互、群开关/跑团互斥、上下文刷新/一次性凭证、取消、共享频率保险丝、独立来源简报/裁决和未交付接续记录。待审音频的台词、语气、音色、时长、来源与形式交给最终裁决，不进入独立来源简报；成功音频回执进入后续复核，避免同一句又以文字无故重复交付。复核不可用时不静默放行，接续需重新复核；改台词或语气需重新生成音频。

复核没有听感能力：合成台词是生成输入，不能宣称已逐字听过或情感效果已验证。导入音频只核实文件、格式与时长，说明文字不等于真实声音内容。默认审查机制可由现有 `CHAT_REPLY_REVIEW=false` 管理配置关闭，未交付接续仍强制复核。

传输限时与本地生成对齐：原生HTTP端点仅在鉴权及读完请求后取消Bun的连接空闲计时，由现有活动轮次/工具截止时间约束工作。隔离聊天的MCP桥与控制帧分别保留950/960秒外层等待，容纳配置允许的最多900秒本地合成；普通后台任务控制仍为175/180秒。轮次关闭或超时会提前撤销工具并终止本地进程，不会因加长传输等待获得额外外发权限。

## 资产与传输

`chat_audio` 持久保存本群引用、SHA-256、路径、时长、来源、许可和过期时间，`chat_audio_usage` 保存按UTC日计算的每群字符保险丝。每次生成先原子预留字符，失败计入，同参数有效缓存不重复预留；本地单作业，显式云服务最多两作业。引用随机生成且绑定群，读取与复核后发送均再次检查实际大小与哈希，不能换文件绕过复核。

FFprobe只允许音频容器与本地文件协议，拒绝空文件、无时长、图片/视频轨、伪装格式以及超过限制的输入；默认20MiB，语音气泡120秒，文件600秒。HTTP导入逐跳验证公网HTTPS并按实际流量限制下载，任务产物核对群归属、大小、哈希与有效期。默认缓存7天，后台只清理本模块创建的平铺缓存，不删除音效库。

默认用OneBot `record` / `file` 消息段和 `base64://` 字节发送，兼容NapCat与bot不共享磁盘的部署；确认共享路径后可配置 `CHAT_AUDIO_TRANSPORT=file`。NapCat成功状态、返回码与非零消息号才算成功；HTTP200中的业务失败不记成功。观察器和聊天历史只保存 `audio_ref` 与台词/元数据，不存Base64、模型路径或签名下载URL。NapCat/QQ转码、禁言、风控和网络错误按实际失败处理，工具不提前声称“已发送”。

本地库包括狗叫、猫叫、脚步、树叶和蟋蟀，授权与校验值见 [`assets/chat/sounds/README.md`](../../assets/chat/sounds/README.md) 和清单。新增素材由运营者登记，搜索本身只匹配元数据，不决定聊天行为。

## CosyVoice 3 本地试听实验

2026-11-06在独立目录`data/chat/tts/cosyvoice3/`准备官方`FunAudioLLM/Fun-CosyVoice3-0.5B-2512`，固定模型提交`29e01c4e8d000f4bcd70751be16fa94bf3d85a18`、代码提交`074ca6dc9e80a2f424f1f74b48bdd7d3fea531cc`。下载的约5.1GiB模型文件逐项核对大小，主要权重核对官方LFS的SHA-256。独立Python 3.10环境使用PyTorch/torchaudio 2.3.1 CUDA 12.1、Transformers 4.51.3；依赖与来源记录保留在该忽略目录，不进入仓库或改变现有Qwen环境。

试听使用官方演示页的3.51秒天津话参考音频及同一段KP台词，分别调用`inference_instruct2`的官方天津话指令和`inference_zero_shot`的参考台词。`preview/kp-tianjin-instruct.wav`为20.68秒，生成21.89秒；`preview/kp-tianjin-reference.wav`为20.60秒，生成15.22秒。RTX 3070 8GB实测模型冷加载44.80秒、峰值CUDA分配4355MiB。推理子进程只继承必要环境变量，并通过审计钩子拒绝网络连接；安装阶段需要联网。可在当前已准备的本机执行`bun run data/chat/tts/cosyvoice3/run-preview.ts`复跑。

两份初始样音均完成本地解码和ASR回识，主要内容可识别，但有短词遗漏、同音字及儿化误识；回识不证明逐字发音或天津口音达标。2026-11-06用户试听后评价A不像中国人、B还行，并明确选择B为默认语音，要求语音实际台本改写为评书相声风格。当前实现因此采用B的zero_shot参考条件，A和旧Dylan降调不作为默认或故障回退。初始样音、版本及回识见preview/report.json和preview/verification.json；参考来源见reference.json，模型许可不等于参考素材再分发许可。生产进程需重启加载新生成器。

## 验证

- `bun tsc --noEmit`：类型检查。
- `bun test ./scripts/chat/audio.test.ts ./scripts/chat/local-tts.test.ts`：资产边界、本地离线协议/取消、模型输入、两阶段复核来源隔离、复核拒发/故障接续、上下文凭证、实际模拟OneBot字节/历史与共享频率。
- `bun run chat:audio:smoke`：真实FFprobe检查5份素材，并对每份模拟气泡与文件发送。
- `bun run chat:audio:smoke --tts`：额外实际生成默认男女声，再对合成音频模拟两种发送；只允许本地提供者，输出音频路径、耗时与JSON报告。
- `bun run chat:audio:agent:smoke`：使用已配置的真实聊天模型与独立复核，分别执行女声气泡、狗叫原文件和只要文字；TTS仍为本地，QQ仍为独立录制HTTP服务，生产群/数据库不变。报告保留实际工具参数、复核和历史，形式与回执的结构检查通过不等于主观语气效果验证。
- `bun run scripts/chat/smoke-audio-agent.ts --live --tianjin --character-account=<运营者已配置的QQ号>`：复制该账号描述到合成账号，验证默认天津男声/轻微口语改写、原样朗读、明确女声覆盖偏好、只要文字四场景。原账号QQ不作为发送目标，全部仍走独立模拟QQ；保留样音路径，方言与幽默听感需人工听取。

上述模拟传输均不向真实QQ发消息；实际生成/格式校验不等于主观听感通过。真实群中的转码、文件显示和播放需在部署后按实际客户端验证。

依据：[Qwen3-TTS官方代码与模型能力](https://github.com/QwenLM/Qwen3-TTS)、[固定模型快照](https://huggingface.co/Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice/tree/0c0e3051f131929182e2c023b9537f8b1c68adfe)、[PyTorch官方安装](https://pytorch.org/get-started/previous-versions/)、[NapCat消息构建](https://github.com/NapNeko/NapCatQQ/tree/main/packages/napcat-onebot).
