import { createHash } from 'crypto';
import type { ToolRuntime, ChatToolContext } from './ChatTools';
import type { AudioDelivery, ChatAudioRecord } from './ChatAudioTypes';
import { AUDIO_PREPARED_MARKER, audioDraft } from './ChatAudioTypes';
import { textResult, ToolInputError, type McpToolDefinition } from './mcp/McpHttpServer';

function string(args: Record<string, unknown>, key: string, max: number, required = true): string | undefined {
  const value = args[key];
  if (value === undefined && !required) return undefined;
  if (typeof value !== 'string' || !value.trim() || [...value].length > max) throw new ToolInputError(`${key} 必须是非空字符串（最多 ${max} 字）`);
  return value.trim();
}

function prepared(audio: ChatAudioRecord) {
  const { delivery: _delivery, ...description } = audioDraft(audio, 'voice');
  return textResult(JSON.stringify({ type: AUDIO_PREPARED_MARKER, audio_ref: audio.ref, ...description, size: audio.size,
    note: '已准备，尚未发送或通过外发复核。是否此刻发送由你结合最新对话判断，发送用 send_audio；不要先声称已发。' }));
}

export function buildAudioTools(runtime: ToolRuntime): Array<McpToolDefinition<ChatToolContext>> {
  const audio = runtime.audio;
  if (!audio || !audio.config.enabled) return [];
  const schema = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
  return [
    {
      name: 'list_audio_voices',
      description: '查看当前语音模型、音色、是否本地运行与字符限制。选择音色和表达方式按当前人设与群聊表达 skill；配置可用不等于已生成或通过听感验证。',
      inputSchema: schema({}),
      handler: async () => textResult(JSON.stringify(audio.voices())),
    },
    {
      name: 'synthesize_speech',
      description: '将确切台本合成为语音，默认本地B版参考音频零样本男声，返回本群 audio_ref，尚不发送。text 就是实际说出的台词，先按当前账号要求完成文案改写：若账号要求评书相声口吻，每次语音都先把台本写成有铺陈、停顿、设问自接和自然包袱的口语叙述，保留事实/数字/名字/承诺，不能只在instruction里写风格而text仍是普通书面话；认真内容收住逗趣和夸张。voice 显式使用 list_audio_voices 的可用id。B版跟随参考声线/韵律，instruction只记录文案表达意图供复核，不输入该零样本模型；支持instruction的其他音色可用它控制表达。语音选择、台本强度和发送时机结合对话判断，本次明确请求优先。需要外发再send_audio，真实台本与表达一起复核；成功缓存可复用，不为发送失败重复生成。',
      inputSchema: schema({ text: { type: 'string' }, voice: { type: 'string' }, instruction: { type: 'string' } }, ['text', 'voice']),
      handler: async (args) => prepared(await audio.synthesize(runtime.groupId, {
        text: string(args, 'text', audio.config.tts.maxCharacters)!, voice: string(args, 'voice', 160)!,
        instruction: string(args, 'instruction', 500, false),
      }, runtime.toolAbortSignal)),
    },
    {
      name: 'search_sound_effects',
      description: '在管理员维护的本地音效库查找狗叫、猫叫、脚步、环境声等素材。query 是素材描述/标签，可省略以列出；返回匹配项供你选择，不会自动选中、生成或发送音效。',
      inputSchema: schema({ query: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 20 } }),
      handler: async (args) => {
        if (args.query !== undefined && (typeof args.query !== 'string' || args.query.length > 100)) throw new ToolInputError('query 必须是不超过 100 字的字符串');
        if (args.limit !== undefined && (typeof args.limit !== 'number' || !Number.isInteger(args.limit) || args.limit < 1 || args.limit > 20)) throw new ToolInputError('limit 必须为 1 至 20 的整数');
        return textResult(JSON.stringify(audio.searchSounds((args.query as string | undefined) ?? '', args.limit as number | undefined)));
      },
    },
    {
      name: 'get_sound_effect',
      description: '将 search_sound_effects 中选定的 sound_id 准备为本群 audio_ref；核对真实文件、校验值、时长和来源，尚不发送。是否使用及此时是否合适由你按参与和表达 skill 判断。',
      inputSchema: schema({ sound_id: { type: 'string' } }, ['sound_id']),
      handler: async (args) => prepared(await audio.sound(runtime.groupId, string(args, 'sound_id', 80)!, runtime.toolAbortSignal)),
    },
    {
      name: 'import_audio',
      description: '导入一份现成音频，返回本群 audio_ref，尚不发送。artifact_id 为本群真实任务产物，或提供公网 https url（两者二选一）。name 是显示文件名，description 说明来源及用途，不可冒充已经听过；导入只校验音频格式与时长，不核实人声台词、语气或其他声音内容。禁止用导入绕过生成语音的台词复核。',
      inputSchema: schema({ artifact_id: { type: 'string' }, url: { type: 'string' }, name: { type: 'string' }, description: { type: 'string' } }, ['description']),
      handler: async (args) => {
        const artifactId = string(args, 'artifact_id', 100, false);
        const url = string(args, 'url', 4000, false);
        if (Boolean(artifactId) === Boolean(url)) throw new ToolInputError('artifact_id 与 url 必须且只能提供一个');
        const description = string(args, 'description', 500)!;
        const name = string(args, 'name', 100, false);
        if (url) return prepared(await audio.importUrl(runtime.groupId, { url, description, name: name || 'audio' }, runtime.toolAbortSignal));
        const artifact = runtime.tasks?.store.artifact(runtime.groupId, artifactId!);
        if (!artifact) throw new ToolInputError('本群没有该任务产物或已经到期');
        const file = Bun.file(artifact.filePath);
        if (file.size !== artifact.size || file.size > audio.config.maxBytes) throw new ToolInputError('产物文件已改变或超过音频上限');
        const bytes = new Uint8Array(await file.arrayBuffer());
        if (bytes.length !== artifact.size || createHash('sha256').update(bytes).digest('hex') !== artifact.sha256) throw new ToolInputError('产物内容已改变，不能导入');
        return prepared(await audio.import(runtime.groupId, { bytes, name: name || artifact.name, description,
          source: `本群任务 ${artifact.taskId}，产物 ${artifactId}` }, runtime.toolAbortSignal));
      },
    },
    {
      name: 'send_audio',
      description: '发送本群工具准备好的 audio_ref。delivery=voice 为独立语音气泡，file 为原音频文件；由你按请求、音质与时长选择。复用普通外发的独立复核、上下文凭证、频率限制及成功回执；生成成功不等于已发送。返回尚未发送和 context_token 时读完变化再决定是否携带凭证继续；成功后不要换成文字再重复交付同一内容。',
      inputSchema: schema({ audio_ref: { type: 'string' }, delivery: { type: 'string', enum: ['voice', 'file'] },
        context_token: { type: 'string' }, recovery_id: { type: 'integer', minimum: 1 } }, ['audio_ref', 'delivery']),
      handler: async (args) => {
        if (args.delivery !== 'voice' && args.delivery !== 'file') throw new ToolInputError('delivery 必须是 voice / file');
        if (args.recovery_id !== undefined && (typeof args.recovery_id !== 'number' || !Number.isSafeInteger(args.recovery_id) || args.recovery_id < 1)) throw new ToolInputError('recovery_id 必须是宿主给出的正整数');
        return textResult(await runtime.sendAudio!({ ref: string(args, 'audio_ref', 80)!, delivery: args.delivery as AudioDelivery,
          contextToken: string(args, 'context_token', 100, false), recoveryId: args.recovery_id as number | undefined }));
      },
    },
  ];
}
