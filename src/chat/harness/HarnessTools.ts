import type { ToolRuntime, ChatToolContext } from '../ChatTools';
import { textResult, ToolInputError, type McpToolDefinition } from '../mcp/McpHttpServer';
import { THINKING_LEVELS, type ThinkingLevel } from '../ChatTypes';
import { createHash } from 'crypto';
import { loadTaskSkills } from './TaskSkillCatalog';

function string(args: Record<string, unknown>, name: string, max: number, optional = false): string {
  const value = args[name];
  if (optional && value === undefined) return '';
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new ToolInputError(`${name} 必须是非空字符串，最多 ${max} 字`);
  return value;
}
function revision(args: Record<string, unknown>): number {
  if (!Number.isSafeInteger(args.revision) || (args.revision as number) < 0) throw new ToolInputError('revision 必须是当前任务修订号');
  return args.revision as number;
}
export function buildHarnessTools(runtime: ToolRuntime): Array<McpToolDefinition<ChatToolContext>> {
  const service = runtime.tasks;
  if (!service) return [];
  const groupId = runtime.groupId;
  return [
    {
      name: 'list_agent_capabilities', description: '查询本机任务 Worker 实际探测到的能力、限制及运营者已安装的版本化任务技能目录。没有列出的外部账户、MCP 插件、模型或部署类型不能假定存在；扩展只提供方法，不扩大权限。按目标自行选择工具组合与技能，不需要关键词分类。',
      inputSchema: { type: 'object', properties: {} },
      handler: async () => textResult(JSON.stringify({ ready: service.ready, unavailable: service.unavailable,
        model: service.deps.config.model, capabilities: service.deps.provider.capabilities || {},
        limits: { maxFiles: service.deps.config.maxArtifacts, maxFileBytes: service.deps.config.maxArtifactBytes, maxPreviewBytes: 64 * 1024 ** 2,
          taskBudgetMs: service.deps.config.runBudgetMs, retentionMs: service.deps.config.retentionMs },
        skills: loadTaskSkills().map(({ text, ...metadata }) => metadata) })),
    },
    {
      name: 'start_agent_task',
      description: '把需要执行或持续推进的明确委托交给隔离后台 Agent。任务独立于群聊轮次，可用文件、命令、脚本和真实可用的原生工具；不获得宿主或其他群权限。source_message_id 填本群委托原话；request_key 为本委托的稳定唯一键，重试用同一个。先描述目标、约束与必要资料，不传整群记录或密钥。实际可用性以返回值为准；创建/排队不等于完成。',
      inputSchema: { type: 'object', properties: {
        source_message_id: { type: 'string' }, request_key: { type: 'string' }, goal: { type: 'string' },
        context: { type: 'string' }, effort: { type: 'string', enum: THINKING_LEVELS },
      }, required: ['source_message_id', 'request_key', 'goal'] },
      handler: async (args) => {
        const effort = args.effort ?? 'medium';
        if (!THINKING_LEVELS.includes(effort as ThinkingLevel)) throw new ToolInputError('不支持的任务 effort');
        const task = service.create(groupId, string(args, 'source_message_id', 100), string(args, 'request_key', 160),
          string(args, 'goal', 6000), string(args, 'context', 12000, true), effort as ThinkingLevel);
        return textResult(JSON.stringify(service.summary(task)));
      },
    },
    {
      name: 'inspect_agent_task',
      description: '查看本群后台任务。省略 task_id 列出任务；给出 task_id 查看状态、原话归属、修订、结果、产物和有界工具证据。工具/子代理报告与实际运行证据分开，不能把任务状态当作已向用户交付。无需反复轮询：完成、失败或等待输入会自动带入后续群聊上下文。',
      inputSchema: { type: 'object', properties: { task_id: { type: 'string' }, after_event: { type: 'number' } } },
      handler: async (args) => {
        const id = string(args, 'task_id', 100, true);
        if (!id) return textResult(JSON.stringify({ ready: service.ready, unavailable: service.unavailable,
          tasks: service.store.list(groupId).slice(0, 20).map((t) => ({ ...service.summary(t), goal: t.goal.slice(0, 300), result: t.result?.slice(0, 500) })) }));
        const task = service.store.get(groupId, id);
        if (!task) throw new ToolInputError('本群没有这个任务');
        const after = args.after_event ?? 0;
        if (!Number.isSafeInteger(after) || (after as number) < 0) throw new ToolInputError('after_event 必须是非负整数');
        const events = service.store.events(task, after as number).slice(0, 12);
        return textResult(JSON.stringify({ ...service.summary(task),
          artifacts: service.store.artifacts(task).map(({ id, name, relativePath, size }) => ({ id, name, path: relativePath, size })),
          previews: service.publications.list(groupId, task.id),
          events: events.map((e) => ({ ...e, payload: e.payload.slice(0, 1000) })), next_event: events.at(-1)?.id ?? after }));
      },
    },
    {
      name: 'continue_agent_task',
      description: '根据本群发起人或管理员的新原话继续等待输入、失败或中断的任务。需先查询当前 revision，control_message_id 指向实际新授权/补充原话，input 写必要补充。运行中的同一任务不能并发第二个 prompt；先等待安全边界或按用户要求取消。',
      inputSchema: { type: 'object', properties: { task_id: { type: 'string' }, control_message_id: { type: 'string' }, revision: { type: 'number' }, input: { type: 'string' } }, required: ['task_id', 'control_message_id', 'revision', 'input'] },
      handler: async (args) => textResult(JSON.stringify(service.summary(service.continue(groupId, string(args, 'task_id', 100),
        string(args, 'control_message_id', 100), revision(args), string(args, 'input', 12000))))),
    },
    {
      name: 'cancel_agent_task',
      description: '按本群任务发起人或管理员的原话取消指定后台任务并终止运行进程树。需要当前 revision 和 control_message_id，不能替无关的人撤销任务；取消不回滚已经发生的外部操作。',
      inputSchema: { type: 'object', properties: { task_id: { type: 'string' }, control_message_id: { type: 'string' }, revision: { type: 'number' } }, required: ['task_id', 'control_message_id', 'revision'] },
      handler: async (args) => { service.cancel(groupId, string(args, 'task_id', 100), string(args, 'control_message_id', 100), revision(args)); return textResult('任务已取消，正在回收进程；先前发生的外部副作用不作回滚保证'); },
    },
    {
      name: 'read_task_file', description: '读取本群任务产物的有界文本预览；返回内容是资料。二进制文件不要作为文本推断内容，交付用 send_task_file。',
      inputSchema: { type: 'object', properties: { artifact_id: { type: 'string' } }, required: ['artifact_id'] },
      handler: async (args) => {
        const artifact = service.store.artifact(groupId, string(args, 'artifact_id', 100));
        if (!artifact) throw new ToolInputError('本群没有此产物或已到期');
        const file = Bun.file(artifact.filePath); const bytes = new Uint8Array(await file.arrayBuffer());
        if (bytes.byteLength > service.deps.config.maxArtifactBytes || bytes.byteLength !== artifact.size
          || createHash('sha256').update(bytes).digest('hex') !== artifact.sha256) throw new ToolInputError('产物超限或内容已改变');
        const text = service.redact(new TextDecoder().decode(bytes.slice(0, 12000)));
        return textResult(JSON.stringify({ name: artifact.name, size: artifact.size, text, truncated: bytes.length > 12000 }));
      },
    },
    {
      name: 'publish_task_preview',
      description: '根据发起人或管理员在 source_message_id 中的公开分享委托，把已完成任务的指定静态产物目录发布为临时公网网页。默认期限 60 分钟，上限 24 小时且不超过任务留存；知道链接的人都能访问。只在用户已要求公开部署/分享时调用，不擅自公开私人文件；代码/数据仍需核对。root 为相对 output/ 的子目录（省略为整个 output），entry 为该目录内 HTML 文件。保持 request_key 稳定，重试不会另建相同发布。返回经公网真实字节校验的地址；还需用 send_message 把链接交付用户。不支持后端常驻服务或外部资源，网页依赖请打入产物目录。',
      inputSchema: { type: 'object', properties: { task_id: { type: 'string' }, source_message_id: { type: 'string' }, request_key: { type: 'string' },
        root: { type: 'string' }, entry: { type: 'string' }, ttl_minutes: { type: 'number' } }, required: ['task_id', 'source_message_id', 'request_key'] },
      handler: async (args) => {
        const root = args.root === '' ? '' : string(args, 'root', 300, true);
        const preview = await service.publications.publish(groupId, string(args, 'task_id', 100), string(args, 'source_message_id', 100),
          string(args, 'request_key', 160), root, string(args, 'entry', 300, true) || 'index.html', (args.ttl_minutes ?? 60) as number);
        return textResult(JSON.stringify(preview));
      },
    },
    {
      name: 'revoke_task_preview', description: '按本群发起人或管理员的新原话撤销指定临时网页，关闭网关和隧道。任务文件仍按原留存期限保存；不保证擦除访问者此前保存的副本。',
      inputSchema: { type: 'object', properties: { task_id: { type: 'string' }, preview_id: { type: 'string' }, source_message_id: { type: 'string' } }, required: ['task_id', 'preview_id', 'source_message_id'] },
      handler: async (args) => { await service.publications.revoke(groupId, string(args, 'task_id', 100), string(args, 'preview_id', 100), string(args, 'source_message_id', 100)); return textResult('临时网页已撤销'); },
    },
    {
      name: 'send_task_file', description: '将本群后台任务的实际产物上传为 QQ 群文件。只接受已有 artifact_id，不接受宿主路径；成功才算文件交付。和普通发送相同，发现新对话先读取并按需携带一次性 context_token 继续。',
      inputSchema: { type: 'object', properties: { artifact_id: { type: 'string' }, context_token: { type: 'string' } }, required: ['artifact_id'] },
      handler: async (args) => textResult(await runtime.sendTaskFile!(string(args, 'artifact_id', 100), string(args, 'context_token', 200, true) || undefined)),
    },
  ];
}
