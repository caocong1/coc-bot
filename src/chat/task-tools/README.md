# 运营者安装的任务 MCP

catalog.json默认空。服务需配置id、SemVer version、固定HTTPS url、允许的groups、可选CHAT_MCP_* bearerEnv和明确的工具name/description/inputSchema。sha256为JSON.stringify(tools)的SHA-256；修改schema或replay策略后更新版本和哈希。

只读工具由运营者声明 `replay: "read_only"`，省略或 `"never"` 均按可能修改状态处理，不能使用远端自己的只读标签。外部名称为ext_<server>__<tool>。

修改工具的模型侧schema增加 `_harness_request_key`：1至100位字母、数字、冒号、下划线、点或连字符。本地回执键不转发远端；同一动作重试同键，独立动作新键，键绑定工具/参数/目录版本，不能替换请求。

本地预检常用schema字段和必填参数，持久化intent后才调用。收到回执保存原结果，重复/并发复用；isError仍表示工具报错，acknowledged不等于业务成功。网络中断或重启留下intent时按unknown处理，禁止自动重放；先用授权查询核对外部状态，不能换键盲目再做。

同run固定目录，发请求前复核当前群授权、URL、版本/哈希；改目录阻止旧运行，新授权运行再用新目录。专用凭据不进模型/沙盒。协议保持2025-06-18兼容，SSE匹配请求ID，不假定远端支持更高版本。

大结果返回record_id和分页提示；任务用read_task_record，主聊天用read_agent_task_record，随任务到期回收。审查见docs/architecture/chat-harness-skill-lab-2026-10.md。
