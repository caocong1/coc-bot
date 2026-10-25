# 群聊记忆与本地语义检索

更新：2026-10-22。

当前采用 SQLite + FTS5 + 本地 Qwen3-Embedding 0.6B，不引入独立向量数据库或重排服务。长期事实、偏好和经历需要能按不同说法找回，因此保留向量检索；当前每群的精炼记忆规模适合按群读取向量并计算余弦相似度。原始聊天记录继续走全文检索，不把每句闲聊都向量化。

本机 i9-14900K / 96GB 内存的初步测量：CPU 热模型单次查询 164～215ms；六条短记忆批量编码 480ms；合成一万条 1024 维向量的完整检索 116～178ms。这不是多群并发或生产 p95 测试。以后若真实数据与并发使扫描成为瓶颈，再评估 SQLite 向量扩展或外部 ANN 引擎。

## 检索流程

```mermaid
flowchart TD
  A[群消息] --> B[最近对话、成员档案、关键词匹配记忆]
  B --> C[LLM 理解语境]
  C --> D[直接交流或保持安静]
  C --> E[需要回忆时调用 memory_search]
  E --> F[SQLite 全文检索 + 本地查询向量]
  F --> G[按群检索当前模型的有效记忆]
  G --> C
```

- 自动上下文不调用 embedding。是否回忆、查询什么、候选是否能支持回答，由 LLM 按 `prompts/skills/memory/SKILL.md` 判断；没有关键词触发器或固定聊天分类。
- 查询补足指代、聚焦人和事；Qwen 的检索指令单独维护在 `prompts/memory-query.md`，文档向量不附查询指令。
- 新建或改变内容/标签时异步编码；相同内容不重复编码。后台约每五分钟补齐缺失索引。
- 空库或没有当前模型的有效向量时不调用推理；查询向量缓存最多 128 条、十分钟，按群隔离。
- 记忆向量直接读取 SQLite，避免旧的最大 ID 游标缓存漏掉较早记录的补齐或保留已失效内容。异步编码结果只有在原内容/标签仍一致且记忆有效时才能写入。
- `embedding_key` 区分模型、端点、维度和查询指令；不同模型即使维度相同也不混算。更换同名模型权重时需清除向量索引后重新计算，不直接复用旧向量。
- 推理请求最多等待 30 秒；服务失败时保留关键词和成员关联检索，十分钟后再尝试语义检索。补齐返回实际成功写入数，不把失败批次报成成功。

## 来源核对与纠错（2026-10-22 整体迭代）

- `recall_chat_history` 支持 `message_ids` 精确读原话、`around_message_id` 读前后各 5 条；普通历史可用 `before_row_id` 翻页或 `since` / `until`（带时区 ISO 时间）限制日期。关键词检索按相关度取样后排序，不能当作完整时间线。所有查询绑定本群。
- `memory_read(ids)` 可读当前及已作废的旧版本，显示记录时间、来源和取代 ID。历史日期包含年份；记录/更新时间不等于事件发生时间。
- `memory_edit(action="update")` 改变内容或来源时生成新 ID，旧版保留并指向新记录。纠正时重新提供 `source_message_ids`，省略则不继承旧证据；仅调整重要度保留 ID。`memory_write(supersedes)` 的校验、写入、FTS 与作废在同一同步 SQLite 事务内完成，无效/跨群/已失效目标整笔拒绝。
- 自动上下文设置 `touch=false`，不增加访问次数；排序的新近度使用 `updated_at`，不把模型经常看到的旧印象当成最新事实。没有关键词、足够语义相似度或成员关联的候选不靠重要度加分混入结果。
- 以上是检索和数据完整性约束。结论是否被来源支持、偏好范围和矛盾解释仍由模型判断；检索无结果不能断言对方从未说过。

## 部署和配置

临时委托另存于`chat_work_notes`，通过`read_work_note`/`update_work_note`维护，不进入长期向量记忆。按群和修订号保存历史，更新校验本群原话；新会话自动看到当前便笺及有限来源摘录。清空保留历史版本，不代表物理删除，也不自动安排唤醒。与长期记忆的区别及验证见[第二轮迭代](chat-research-2026-10.md#第二轮接续便笺与连续未读2026-10-22)。首次加载新代码自动创建表，不重建或清空原有记忆。

群聊向量通过 `ChatEmbedding.ts` 独立组装，不再读取 DashScope key 或 `knowledge.embedding` 绑定。知识库/AI KP 的配置不因此变化。

```env
CHAT_MEMORY_EMBEDDING=ollama
CHAT_MEMORY_OLLAMA_URL=http://127.0.0.1:11435
CHAT_MEMORY_MODEL=qwen3-embedding:0.6b
CHAT_MEMORY_NUM_GPU=0
```

`CHAT_MEMORY_EMBEDDING=off` 关闭语义检索。`CHAT_MEMORY_NUM_GPU=0` 使用 CPU，`-1` 让 Ollama 尝试全部 GPU 层，其他非负值指定层数；先测本机资源再调整。当前输出 1024 维、上下文 2048 token，超过上下文报错而不是静默截断；模型五分钟未使用即可卸载。模型名改变后，新索引在后台补齐。

Windows 使用独立服务 `coc-bot-memory`（NSSM 托管 `ollama.exe serve`），自启动，仅监听 `127.0.0.1:11435`，不依赖个人登录会话，也不接管个人 Ollama 的 11434 端口。模型位于 `data/chat/embedding-models/`；服务环境设置 `OLLAMA_MODELS` 为该目录的绝对路径，`OLLAMA_HOST=127.0.0.1:11435`、`OLLAMA_NO_CLOUD=1`、`OLLAMA_NUM_PARALLEL=1`、`OLLAMA_CONTEXT_LENGTH=2048`。首次使用在相同端口执行 `ollama pull qwen3-embedding:0.6b`。

代码或环境变量更新后重启 `coc-bot`；向量服务独立启停，故障不会阻止 bot 启动。服务日志位于 `data/logs/chat-embedding-service*.log`。查询 skill 的简短提醒每轮加载，完整 skill 在新会话规则组装时加载。

## 验证范围

六个原创中文回忆样例中，目标记忆有五个排第一，一个排第二。候选召回仍需 LLM 核对，不能据此宣称真实群聊准确率。已覆盖空库无请求、自动上下文无请求、重复查询缓存、群隔离、模型隔离、修改期间旧向量拒写、作废后不再召回、失败时关键词回退；测试数据仅在内存数据库中。

参考：[Qwen 模型卡](https://huggingface.co/Qwen/Qwen3-Embedding-0.6B)、[Ollama 模型](https://ollama.com/library/qwen3-embedding:0.6b)、[Ollama 批量向量 API](https://docs.ollama.com/api/embed)、[SQLite FTS5](https://www.sqlite.org/fts5.html)。
