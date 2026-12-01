/** 受控音频资产、本地情感 TTS 和素材；不决定说话语气、参与时机或发送形式。 */
import { createHash, randomBytes } from 'crypto';
import { mkdirSync, readFileSync, realpathSync, unlinkSync } from 'fs';
import { basename, dirname, extname, isAbsolute, relative, resolve } from 'path';
import { COSYVOICE_MODEL_REVISION, COSYVOICE_SOURCE_REVISION, localVoiceModel, type ChatAudioConfig } from './ChatAudioConfig';
import type { ChatAudioStore } from './ChatAudioStore';
import type { AudioDelivery, ChatAudioRecord } from './ChatAudioTypes';
import type { EgressGuard } from './EgressGuard';
import { assertPublicUrl } from './acp/PermissionPolicy';
import { ToolInputError, ToolStateError } from './mcp/McpHttpServer';
import { LocalChatTts, type LocalSpeechSynthesizer } from './LocalChatTts';

export interface AudioMetadata { durationSeconds: number; mimeType: string; ext: string }
interface SoundEffect {
  id: string; file: string; name: string; description: string; tags: string[];
  sourceUrl: string; author: string; license: string; licenseUrl: string; sha256: string;
}
interface AudioDeps {
  fetcher?: typeof fetch;
  assertUrl?: (url: string) => Promise<unknown>;
  probe?: (path: string, signal: AbortSignal) => Promise<AudioMetadata>;
  localTts?: LocalSpeechSynthesizer;
}

const hash = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');

function inside(root: string, path: string): boolean {
  const part = relative(root, path);
  return part !== '' && !isAbsolute(part) && part !== '..' && !part.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`);
}

/** 下载与子进程输出均实际计数，不依赖声明的 Content-Length。 */
async function limited(stream: ReadableStream<Uint8Array> | null, max: number): Promise<Uint8Array> {
  if (!stream) throw new Error('没有可读取的数据');
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) throw new Error('音频或接口数据超过大小上限');
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
  return Buffer.concat(chunks, size);
}

export class ChatAudio {
  private readonly fetcher: typeof fetch;
  private readonly assertUrl: (url: string) => Promise<unknown>;
  private readonly pending = new Set<string>();
  private activeSyntheses = 0;
  private readonly localTts: LocalSpeechSynthesizer;

  constructor(readonly store: ChatAudioStore, readonly config: ChatAudioConfig, private readonly guard: EgressGuard,
    private readonly deps: AudioDeps = {}) {
    this.fetcher = deps.fetcher ?? fetch;
    this.assertUrl = deps.assertUrl ?? assertPublicUrl;
    this.localTts = deps.localTts ?? new LocalChatTts(config);
    mkdirSync(config.directory, { recursive: true });
  }

  voices() {
    const tts = this.config.tts;
    const voices = tts.voices.map((voice) => ({ ...voice,
      model: tts.provider === 'local' ? localVoiceModel(voice) : tts.model,
      expressionControl: voice.engine === 'cosyvoice3' ? 'reference_audio_and_authored_text' : 'instruction',
      available: this.config.enabled && tts.enabled && (tts.provider === 'local' ? this.localTts.available(voice.id) : !!tts.apiKey),
    }));
    return { available: voices.some((voice) => voice.available),
      provider: tts.provider, paidApi: tts.provider === 'bailian',
      model: this.config.tts.model, voices, defaultVoice: this.config.tts.defaultVoice,
      maxCharacters: this.config.tts.maxCharacters, dailyCharacters: this.config.tts.dailyCharacters,
      note: 'defaultVoice 是通用基础音色，当前账号有语音偏好时优先按账号偏好显式选 voice；本次明确要求可覆盖偏好。音色和表达指令由你按人设与对话选择；生成不等于发送。可用性只表示本地配置/文件就绪，不表示已成功生成或听感通过。设计音色的口音与跨句声线需试听，local 离线运行，无付费 API 回退。' };
  }

  private enabled(): void {
    if (!this.config.enabled) throw new ToolStateError('聊天音频功能已关闭');
  }

  private checkText(...values: string[]): void {
    for (const value of values) {
      const blocked = this.guard.checkContent(value);
      if (blocked) throw new ToolInputError(blocked);
    }
  }

  private signal(parent?: AbortSignal): AbortSignal {
    return AbortSignal.any([AbortSignal.timeout(this.config.tts.timeoutMs), ...(parent ? [parent] : [])]);
  }

  async synthesize(groupId: number, input: { text: string; voice?: string; instruction?: string }, parent?: AbortSignal): Promise<ChatAudioRecord> {
    this.enabled();
    const tts = this.config.tts;
    if (!tts.enabled) throw new ToolStateError('语音合成已关闭');
    if (tts.provider === 'bailian' && !tts.apiKey) throw new ToolStateError('百炼语音缺少 CHAT_TTS_API_KEY / DASHSCOPE_API_KEY');
    const text = input.text.trim();
    const requestedInstruction = input.instruction?.trim() || '';
    if (!text || [...text].length > tts.maxCharacters) throw new ToolInputError(`台词需要 1 至 ${tts.maxCharacters} 字`);
    if ([...requestedInstruction].length > 500) throw new ToolInputError('表达指令最多 500 字');
    const voice = input.voice || tts.defaultVoice;
    const profile = tts.voices.find((item) => item.id === voice);
    if (!profile) throw new ToolInputError('音色未配置，请先 list_audio_voices 获取可用 id');
    if ((profile.design || profile.engine) && tts.provider !== 'local') throw new ToolStateError('所选本地音色不支持收费语音服务回退');
    if (tts.provider === 'local' && !this.localTts.available(voice)) throw new ToolStateError(`所选本地音色尚未安装或参考音频未通过校验，请运行 bun run ${profile.engine === 'cosyvoice3' ? 'chat:tts:cosyvoice:install' : 'chat:tts:install' + (profile.design ? ' --voice-design' : '')}`);
    // 声线/口音配方来自运营者配置，本句的情感、节奏与措辞仍由模型选择。
    const baseInstruction = profile.design || profile.local?.instruction;
    const instruction = profile.engine === 'cosyvoice3' ? 'B版零样本参考音频合成；风格由实际台本与参考韵律表达，不使用方言/情感指令。'
      + (requestedInstruction ? `\n本句文案表达意图（仅供复核，不作为模型指令）：${requestedInstruction}` : '')
      : baseInstruction ? baseInstruction + (requestedInstruction ? `\n本句表达：${requestedInstruction}` : '') : requestedInstruction;
    const model = tts.provider === 'local' ? localVoiceModel(profile) : tts.model;
    this.checkText(text, instruction);
    const signal = this.signal(parent);
    signal.throwIfAborted();
    const cacheKey = hash(JSON.stringify({ kind: 'speech', provider: tts.provider,
      endpoint: tts.provider === 'bailian' ? tts.endpoint : profile.engine === 'cosyvoice3' ? tts.local.cosyvoice?.modelDir : profile.design ? tts.local.designModelDir : tts.local.modelDir,
      ...(profile.engine === 'cosyvoice3' ? { reference: tts.local.cosyvoice, modelRevision: COSYVOICE_MODEL_REVISION, sourceRevision: COSYVOICE_SOURCE_REVISION, mode: 'zero_shot' } : {}),
      ...(profile.postprocess ? { postprocess: profile.postprocess } : {}),
      model, text, instruction, voice, localVoice: profile.local ?? null, format: 'wav', sampleRate: 24000 }));
    const cached = this.store.cached(groupId, cacheKey);
    if (cached) { await this.read(groupId, cached.ref, signal); return cached; }
    const key = `${groupId}:${cacheKey}`;
    if (this.pending.has(key)) throw new ToolStateError('相同台词正在生成，请等待原工具结果，不要并发重复生成');
    if (this.activeSyntheses >= (tts.provider === 'local' ? 1 : 2)) throw new ToolStateError('音频生成并发已满，请等待当前生成完成');
    if (!this.store.reserveCharacters(groupId, [...text].length, tts.dailyCharacters)) throw new ToolStateError('本群今日 TTS 字符预算不足，未启动生成；可改用文字');
    this.activeSyntheses++;
    this.pending.add(key);
    const promise = (async () => {
      try {
        if (tts.provider === 'local') {
          const bytes = await this.localTts.synthesize({ text, voice, instruction }, signal);
          return await this.register(groupId, bytes, { kind: 'speech', name: '语音回复.wav', transcript: text,
            description: '本地合成语音（台词与表达指令已记录，未进行听感验证）', voice, instruction,
            source: `本地 ${model}` + (profile.engine === 'cosyvoice3' ? `；B版 zero_shot；参考SHA-256 ${tts.local.cosyvoice!.referenceSha256}`
              : profile.local ? `；固定音色 ${profile.local.speaker}；音高×${profile.local.pitchFactor ?? 1}；速度×${profile.local.speakingRate ?? 1}` : '')
              + (profile.postprocess ? `；后处理音高×${profile.postprocess.pitchFactor}；基础速度×${profile.postprocess.speakingRate}；限峰${profile.postprocess.peakLimit}` : ''),
            license: '模型许可 Apache-2.0；非素材授权声明', cacheKey }, signal);
        }
        const response = await this.fetcher(tts.endpoint, { method: 'POST', redirect: 'error', signal,
          headers: { Authorization: `Bearer ${tts.apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: tts.model, input: { text, voice, instruction, format: 'wav', sample_rate: 24000, enable_ssml: false } }),
        });
        if (!response.ok) { await response.body?.cancel(); throw new Error(`百炼 TTS HTTP ${response.status}，请核对密钥、地域、模型权限和配额`); }
        const value = JSON.parse(Buffer.from(await limited(response.body, 256 * 1024)).toString('utf8')) as {
          code?: unknown; request_id?: unknown; output?: { finish_reason?: unknown; audio?: { url?: unknown } };
        };
        if (value.code || value.output?.finish_reason !== 'stop' || typeof value.output?.audio?.url !== 'string') {
          throw new Error('百炼未返回完整音频，请核对模型权限、音色与接口配置；本次没有生成成功');
        }
        // 百炼部分结果给出 HTTP OSS URL；对官方 OSS 地址升级 HTTPS 后下载，不带 API 鉴权头。
        const url = new URL(value.output.audio.url);
        if (url.protocol === 'http:' && url.hostname.endsWith('.aliyuncs.com')) url.protocol = 'https:';
        const bytes = await this.download(url.href, signal);
        return await this.register(groupId, bytes, { kind: 'speech', name: '语音回复.wav', transcript: text,
          description: '百炼合成语音（台词与表达指令已记录，未进行听感验证）', voice, instruction,
          source: `百炼 ${tts.model}`, license: '按百炼服务条款使用', cacheKey }, signal);
      } catch (error) {
        signal.throwIfAborted();
        // 不把带签名链接、供应商响应体或凭据的底层 fetch 错误透出给 agent。
        if (error instanceof ToolInputError || error instanceof ToolStateError) throw error;
        if (tts.provider === 'local') throw new ToolStateError('本地语音生成失败，尚未生成；请检查本地模型与运行环境');
        throw new ToolStateError(error instanceof Error && /^(百炼|音频)/.test(error.message) ? error.message : '百炼语音生成或音频下载失败，尚未生成；请核对配置及网络');
      } finally { this.activeSyntheses--; this.pending.delete(key); }
    })();
    return promise;
  }

  searchSounds(query: string, limit = 8): Array<Omit<SoundEffect, 'file' | 'sha256'>> {
    this.enabled();
    const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    // 仅检索管理员登记的素材元数据，不据关键词判断聊天意图或选择要发送的声音。
    return this.library().filter((sound) => terms.every((term) => `${sound.id} ${sound.name} ${sound.description} ${sound.tags.join(' ')}`.toLowerCase().includes(term)))
      .slice(0, Math.min(Math.max(limit, 1), 20)).map(({ file: _file, sha256: _sha256, ...sound }) => sound);
  }

  async sound(groupId: number, id: string, parent?: AbortSignal): Promise<ChatAudioRecord> {
    this.enabled();
    const sound = this.library().find((item) => item.id === id);
    if (!sound) throw new ToolInputError('找不到该音效，请先 search_sound_effects 查找素材 id');
    const root = realpathSync(dirname(this.config.libraryManifest));
    const path = realpathSync(resolve(root, sound.file));
    if (!inside(root, path)) throw new ToolInputError('音效文件路径超出素材库');
    const signal = this.signal(parent);
    signal.throwIfAborted();
    const file = Bun.file(path);
    if (file.size > this.config.maxBytes) throw new ToolInputError('音效超过大小上限');
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (hash(bytes) !== sound.sha256) throw new ToolInputError('音效文件与素材清单校验值不符，尚未使用');
    const cacheKey = hash(JSON.stringify(sound));
    const cached = this.store.cached(groupId, cacheKey);
    if (cached) { await this.read(groupId, cached.ref, signal); return cached; }
    return this.register(groupId, bytes, { kind: 'sound', name: `${sound.name}${extname(sound.file)}`, transcript: '',
      description: sound.description, voice: '', instruction: '', source: `${sound.author} · ${sound.sourceUrl}`,
      license: `${sound.license} ${sound.licenseUrl}`, cacheKey }, signal);
  }

  async import(groupId: number, input: { bytes: Uint8Array; name: string; source: string; description: string }, parent?: AbortSignal): Promise<ChatAudioRecord> {
    this.enabled();
    this.checkText(input.name, input.source, input.description);
    return this.register(groupId, input.bytes, { kind: 'imported', name: input.name, source: input.source,
      description: input.description, transcript: '', voice: '', instruction: '', license: '', cacheKey: '' }, this.signal(parent));
  }

  async importUrl(groupId: number, input: { url: string; name: string; description: string }, parent?: AbortSignal): Promise<ChatAudioRecord> {
    this.enabled();
    this.checkText(input.url, input.name, input.description);
    const signal = this.signal(parent);
    const bytes = await this.download(input.url, signal);
    const source = new URL(input.url); source.search = ''; source.hash = '';
    return this.import(groupId, { bytes, name: input.name, description: input.description, source: source.href }, signal);
  }

  async read(groupId: number, ref: string, signal?: AbortSignal): Promise<{ audio: ChatAudioRecord; bytes: Uint8Array }> {
    this.enabled(); signal?.throwIfAborted();
    if (!/^aud-[0-9a-f]{24}$/.test(ref)) throw new ToolInputError('audio_ref 必须是工具实际返回的 aud-xxx');
    const audio = this.store.get(groupId, ref);
    if (!audio) throw new ToolInputError('本群没有该音频或已到期，请重新生成、选择素材或导入');
    const root = realpathSync(this.config.directory);
    const path = realpathSync(audio.filePath);
    if (!inside(root, path) || dirname(path) !== root) throw new ToolInputError('音频缓存路径异常，尚未发送');
    const file = Bun.file(path);
    if (file.size !== audio.size || file.size > this.config.maxBytes) throw new ToolInputError('音频文件已改变或超过上限，尚未发送');
    const bytes = new Uint8Array(await file.arrayBuffer());
    signal?.throwIfAborted();
    if (bytes.byteLength !== audio.size || hash(bytes) !== audio.sha256) throw new ToolInputError('音频内容已改变，尚未发送');
    return { audio, bytes };
  }

  assertDelivery(audio: ChatAudioRecord, delivery: AudioDelivery): void {
    if (delivery !== 'voice' && delivery !== 'file') throw new ToolInputError('delivery 必须是 voice / file');
    const limit = delivery === 'voice' ? this.config.maxVoiceSeconds : this.config.maxFileSeconds;
    if (audio.durationSeconds > limit) throw new ToolInputError(`音频 ${audio.durationSeconds.toFixed(2)} 秒，超过${delivery === 'voice' ? '语音气泡' : '文件'}上限 ${limit} 秒${delivery === 'voice' ? '，可在文件时长上限内选择 delivery=file' : ''}`);
  }

  cleanup(): void {
    for (const audio of this.store.expired()) {
      // 只删本模块创建的平铺缓存；绝不沿数据库中的任意路径清理其他目录。
      const path = resolve(audio.filePath);
      if (dirname(path) !== resolve(this.config.directory) || !/^aud-[0-9a-f]{24}\.(wav|mp3|ogg|flac|m4a)$/.test(basename(path))) continue;
      try { unlinkSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') continue; }
      this.store.remove(audio.ref);
    }
  }

  private library(): SoundEffect[] {
    const value = JSON.parse(readFileSync(this.config.libraryManifest, 'utf8')) as { version?: unknown; sounds?: unknown };
    if (value.version !== 1 || !Array.isArray(value.sounds) || value.sounds.length > 500) throw new ToolStateError('音效素材清单格式错误');
    const ids = new Set<string>();
    for (const item of value.sounds) {
      if (!item || typeof item !== 'object') throw new ToolStateError('音效条目格式错误');
      const sound = item as SoundEffect;
      if (!/^[a-z0-9][a-z0-9-]{0,79}$/.test(sound.id) || ids.has(sound.id)
        || !['file', 'name', 'description', 'sourceUrl', 'author', 'license', 'licenseUrl', 'sha256'].every((key) => typeof (item as Record<string, unknown>)[key] === 'string' && (item as Record<string, string>)[key]!.length > 0 && (item as Record<string, string>)[key]!.length <= 1000)
        || isAbsolute(sound.file) || !inside(dirname(this.config.libraryManifest), resolve(dirname(this.config.libraryManifest), sound.file))
        || !/^[0-9a-f]{64}$/.test(sound.sha256) || !Array.isArray(sound.tags) || sound.tags.length > 50
        || sound.tags.some((tag) => typeof tag !== 'string' || tag.length > 80)) throw new ToolStateError('音效条目字段、路径或校验值错误');
      ids.add(sound.id);
    }
    return value.sounds as SoundEffect[];
  }

  private async download(input: string, signal: AbortSignal): Promise<Uint8Array> {
    let url = input;
    for (let hops = 0; hops < 5; hops++) {
      const parsed = new URL(url);
      if (parsed.protocol !== 'https:') throw new ToolInputError('音频下载只接受公网 HTTPS 地址');
      await this.assertUrl(url); signal.throwIfAborted();
      const response = await this.fetcher(url, { redirect: 'manual', signal });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location'); await response.body?.cancel();
        if (!location) throw new ToolInputError('音频重定向缺少目标');
        url = new URL(location, url).href; continue;
      }
      if (!response.ok) { await response.body?.cancel(); throw new ToolInputError(`音频下载 HTTP ${response.status}`); }
      if (Number(response.headers.get('content-length')) > this.config.maxBytes) { await response.body?.cancel(); throw new ToolInputError('音频超过下载大小上限'); }
      return limited(response.body, this.config.maxBytes);
    }
    throw new ToolInputError('音频重定向次数过多');
  }

  private async register(groupId: number, bytes: Uint8Array,
    metadata: Pick<ChatAudioRecord, 'kind' | 'name' | 'transcript' | 'description' | 'voice' | 'instruction' | 'source' | 'license' | 'cacheKey'>,
    signal: AbortSignal): Promise<ChatAudioRecord> {
    signal.throwIfAborted();
    if (!bytes.length || bytes.length > this.config.maxBytes) throw new ToolInputError('音频为空或超过大小上限');
    this.checkText(metadata.name, metadata.transcript, metadata.description, metadata.voice, metadata.instruction, metadata.source, metadata.license);
    const ref = `aud-${randomBytes(12).toString('hex')}`;
    const temporary = resolve(this.config.directory, `${ref}.tmp`);
    let path = temporary;
    try {
      await Bun.write(temporary, bytes);
      const info = await (this.deps.probe ? this.deps.probe(temporary, signal) : this.probe(temporary, signal));
      if (!Number.isFinite(info.durationSeconds) || info.durationSeconds <= 0 || info.durationSeconds > this.config.maxFileSeconds) throw new ToolInputError('音频无有效时长或超过文件时长上限');
      if (!['wav', 'mp3', 'ogg', 'flac', 'm4a'].includes(info.ext)) throw new ToolInputError('不支持的音频格式');
      path = resolve(this.config.directory, `${ref}.${info.ext}`);
      await Bun.write(path, bytes); signal.throwIfAborted();
      // 文件名只用于显示，不能携带路径、控制字符或无穷长度。
      const name = basename(metadata.name.replace(/\\/g, '/')).replace(/[\x00-\x1f\x7f<>:"|?*]/g, '').slice(0, 100).trim() || `audio.${info.ext}`;
      const audio: ChatAudioRecord = { ...metadata, name: `${name.replace(/\.[^.]+$/, '')}.${info.ext}`, ref, groupId,
        filePath: path, mimeType: info.mimeType, size: bytes.length, sha256: hash(bytes), durationSeconds: info.durationSeconds,
        createdAt: Date.now(), expiresAt: Date.now() + this.config.retentionMs };
      this.store.put(audio);
      return audio;
    } catch (error) {
      if (path !== temporary) try { unlinkSync(path); } catch { /* 注册失败只清理自己创建的文件。 */ }
      throw error;
    } finally { try { unlinkSync(temporary); } catch { /* 无临时文件。 */ } }
  }

  private async probe(path: string, signal: AbortSignal): Promise<AudioMetadata> {
    const command = Bun.which(this.config.ffprobe);
    if (!command) throw new ToolStateError('音频校验需要 ffprobe，请安装 FFmpeg 或配置 CHAT_FFPROBE_BIN');
    const process = Bun.spawn([command, '-v', 'error', '-protocol_whitelist', 'file,pipe', '-format_whitelist', 'wav,mp3,ogg,flac,mov,m4a',
      '-show_entries', 'format=format_name,duration:stream=codec_type,codec_name,duration', '-of', 'json', path],
    { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', windowsHide: true });
    const kill = () => { process.kill(); };
    signal.addEventListener('abort', kill, { once: true });
    try {
      signal.throwIfAborted();
      const [output, _error, code] = await Promise.all([limited(process.stdout, 32 * 1024), limited(process.stderr, 16 * 1024), process.exited]);
      signal.throwIfAborted();
      if (code !== 0) throw new ToolInputError('音频不能解码；仅接受 WAV、MP3、OGG、FLAC 或 M4A 音频文件');
      const metadata = JSON.parse(Buffer.from(output).toString('utf8')) as { format?: { format_name?: string; duration?: string }; streams?: Array<{ codec_type?: string; codec_name?: string; duration?: string }> };
      const streams = metadata.streams ?? [];
      if (!streams.length || streams.some((stream) => stream.codec_type !== 'audio')) throw new ToolInputError('文件必须只包含音轨，不能包含视频、图片或其他流');
      const format = metadata.format?.format_name?.split(',')[0];
      const ext = format === 'mov' ? 'm4a' : format;
      const mime = { wav: 'audio/wav', mp3: 'audio/mpeg', ogg: 'audio/ogg', flac: 'audio/flac', m4a: 'audio/mp4' };
      if (!ext || !(ext in mime)) throw new ToolInputError('不支持的音频容器');
      return { ext, mimeType: mime[ext as keyof typeof mime], durationSeconds: Number(metadata.format?.duration ?? streams[0]?.duration) };
    } finally { signal.removeEventListener('abort', kill); kill(); await process.exited; }
  }
}
