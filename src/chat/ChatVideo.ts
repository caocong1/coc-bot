/** 按需读取本群视频：刷新 QQ 临时链接，下载后以本地 FFmpeg 抽帧，不把链接交给模型。 */
import { mkdirSync, mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import type { NapCatActionClient } from '../adapters/napcat/NapCatActionClient';
import type { ChatStore } from './ChatStore';
import type { ChatMediaRecord } from './ChatTypes';
import { registerVideo, toSegments } from './MessageRenderer';
import { assertPublicUrl } from './acp/PermissionPolicy';
import { ToolInputError } from './mcp/McpHttpServer';
import { ChatTranscription, type AudioTranscript, type VideoTranscriber } from './ChatTranscription';

const MAX_VIDEO_BYTES = 50 * 1024 ** 2;
const MAX_FRAME_BYTES = 80 * 1024;
const INPUT_OPTIONS = ['-protocol_whitelist', 'file,pipe', '-format_whitelist', 'mov,matroska,webm,avi,flv,mpeg,mpegts'];

export interface VideoViewInput {
  videoRef?: string;
  messageId?: string;
  startSeconds?: number;
  endSeconds?: number;
  frameCount?: number;
  transcribeAudio?: boolean;
}

export interface VideoView {
  ref: string;
  messageId: string | null;
  durationSeconds: number;
  hasAudio: boolean;
  window: { startSeconds: number; endSeconds: number; hasMore: boolean };
  transcription: AudioTranscript;
  frames: Array<{ seconds: number; data: Uint8Array; mimeType: 'image/jpeg' }>;
}

/** 有界读取，不能信任 Content-Length；超限时取消底层下载或进程输出。 */
async function readLimited(stream: ReadableStream<Uint8Array>, maxBytes: number): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new Error('视频或抽帧数据超过大小上限');
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
  const result = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.byteLength; }
  return result;
}

export class ChatVideo {
  private readonly transcriber: VideoTranscriber;
  constructor(private store: ChatStore, private dataDir: string, private napcat?: Pick<NapCatActionClient, 'callAction'>, transcriber?: VideoTranscriber) {
    this.transcriber = transcriber ?? new ChatTranscription(dataDir);
  }

  async loadForModel(groupId: number, input: VideoViewInput, parent?: AbortSignal): Promise<VideoView> {
    if (Boolean(input.videoRef) === Boolean(input.messageId)) throw new ToolInputError('video_ref 和 message_id 必须且只能填一个');
    const start = input.startSeconds ?? 0;
    const count = input.frameCount ?? 6;
    if (!Number.isFinite(start) || start < 0 || (input.endSeconds !== undefined && (!Number.isFinite(input.endSeconds) || input.endSeconds <= start))) {
      throw new ToolInputError('时间范围必须是非负秒数，end_seconds 必须大于 start_seconds');
    }
    if (!Number.isInteger(count) || count < 1 || count > 8) throw new ToolInputError('frame_count 必须是 1 至 8 的整数');
    if (input.transcribeAudio !== undefined && typeof input.transcribeAudio !== 'boolean') throw new ToolInputError('transcribe_audio 必须是布尔值');
    const includeAudio = input.transcribeAudio !== false;
    const video = this.resolve(groupId, input);
    const ffmpeg = this.binary('ffmpeg');
    const ffprobe = this.binary('ffprobe');
    const signal = AbortSignal.any([AbortSignal.timeout(includeAudio ? 150_000 : 75_000), ...(parent ? [parent] : [])]);
    signal.throwIfAborted();
    const root = join(this.dataDir, 'video-tmp');
    mkdirSync(root, { recursive: true });
    const dir = mkdtempSync(join(root, 'view-'));
    const path = join(dir, 'input.video');
    try {
      try { await this.download(video.url, path, signal); }
      catch (error) {
        signal.throwIfAborted();
        // 原消息来自本群数据库；不能让 agent 猜一个其他群的消息号来刷新。
        if (!this.napcat || !video.messageId) throw error;
        const fresh = await this.napcat.callAction<{ group_id?: number | string; message?: unknown }>('get_msg', { message_id: video.messageId });
        if (Number(fresh?.group_id) !== groupId) throw new Error('NapCat 返回的视频不属于本群');
        const url = await this.findRefreshedUrl(groupId, fresh.message, video.file, signal, video.messageId);
        if (!url) throw new Error('已追溯引用和合并转发，但 NapCat 未返回该视频可用的 HTTP 下载地址；不能据此判断已撤回或过期');
        await this.download(url, path, signal);
      }
      const metadata = JSON.parse(new TextDecoder().decode(await this.run(ffprobe, [
        '-v', 'error', ...INPUT_OPTIONS, '-show_entries', 'format=duration:stream=codec_type,duration,width,height', '-of', 'json', path,
      ], signal, 32 * 1024))) as { format?: { duration?: string }; streams?: Array<{ codec_type?: string; duration?: string; width?: number; height?: number }> };
      const stream = metadata.streams?.find((s) => s.codec_type === 'video');
      const duration = Number(metadata.format?.duration ?? stream?.duration);
      if (!stream || !Number.isFinite(duration) || duration <= 0) throw new Error('视频没有可读取的画面或有效时长');
      if ((stream.width ?? 0) * (stream.height ?? 0) > 3840 * 2160) throw new Error('视频分辨率超过 4K 抽帧上限');
      if (start >= duration) throw new ToolInputError(`start_seconds 必须小于视频时长 ${duration.toFixed(2)} 秒`);
      const requestedEnd = Math.min(input.endSeconds ?? duration, duration);
      const end = includeAudio ? Math.min(requestedEnd, start + 180) : requestedEnd;
      const hasAudio = metadata.streams?.some((s) => s.codec_type === 'audio') ?? false;
      const frames: VideoView['frames'] = [];
      for (let i = 0; i < count; i++) {
        // 取每个区间的中点，避开片头/片尾空帧；可通过时间范围再看细节。
        const seconds = start + (end - start) * (i + 0.5) / count;
        const data = await this.run(ffmpeg, [
          '-v', 'error', '-nostdin', '-threads', '1', ...INPUT_OPTIONS, '-ss', seconds.toFixed(3), '-i', path,
          '-map', '0:v:0', '-an', '-sn', '-dn', '-frames:v', '1', '-vf', 'scale=768:768:force_original_aspect_ratio=decrease',
          '-threads', '1', '-filter_threads', '1', '-c:v', 'mjpeg', '-q:v', '8', '-f', 'image2pipe', 'pipe:1',
        ], signal, MAX_FRAME_BYTES);
        if (data.length < 3 || data[0] !== 0xff || data[1] !== 0xd8) throw new Error(`无法读取 ${seconds.toFixed(2)} 秒处的画面`);
        frames.push({ seconds, data, mimeType: 'image/jpeg' });
      }
      let transcription: AudioTranscript = { status: hasAudio ? 'skipped' : 'no_audio', segments: [] };
      if (hasAudio && includeAudio) {
        try {
          const wav = join(dir, 'audio.wav');
          await this.run(ffmpeg, ['-v', 'error', '-nostdin', '-y', '-threads', '1', ...INPUT_OPTIONS, '-ss', start.toFixed(3), '-i', path,
            '-t', (end - start).toFixed(3), '-map', '0:a:0', '-vn', '-sn', '-dn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wav], signal, 1024);
          if (Bun.file(wav).size > 6 * 1024 ** 2) throw new Error('音轨超过本地转写大小上限');
          const result = await this.transcriber.transcribe(wav, signal);
          transcription = { ...result, segments: result.segments.map((s) => ({ ...s, startSeconds: s.startSeconds + start, endSeconds: s.endSeconds + start })) };
        } catch (error) {
          parent?.throwIfAborted();
          transcription = { status: 'failed', error: error instanceof Error ? error.message.slice(0, 600) : '音轨转写失败', segments: [] };
        }
      }
      return { ref: video.ref, messageId: video.messageId, durationSeconds: duration, hasAudio, frames, transcription,
        window: { startSeconds: start, endSeconds: end, hasMore: end < requestedEnd } };
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }

  private resolve(groupId: number, input: VideoViewInput): ChatMediaRecord {
    let ref = input.videoRef;
    if (input.messageId) {
      const message = this.store.findMessage(groupId, input.messageId.replace(/^#/, ''));
      if (!message) throw new ToolInputError('本群找不到这条视频消息');
      const videos = toSegments(this.store.getSegments(message.id)).filter((s) => s.type === 'video');
      if (!videos.length) throw new ToolInputError('这条原消息没有视频段，请核对视频本身的消息号');
      const refs = videos.map((s) => registerVideo(this.store, groupId, message.messageId, s.data));
      if (refs.length !== 1) throw new ToolInputError(`原消息有多个视频，请用 video_ref 选择：${refs.join('、')}`);
      ref = refs[0];
    }
    if (!/^vid-[0-9a-f]{12}$/.test(ref ?? '')) throw new ToolInputError('video_ref 必须是群聊里的 vid-xxx 引用，旧视频可填 message_id');
    const record = this.store.getMedia(ref!);
    if (!record || record.groupId !== groupId) throw new ToolInputError('只能查看本群已保存的视频');
    return record;
  }

  private binary(name: 'ffmpeg' | 'ffprobe'): string {
    const configured = process.env[name === 'ffmpeg' ? 'CHAT_FFMPEG_BIN' : 'CHAT_FFPROBE_BIN'];
    const path = Bun.which(configured || name);
    if (!path) throw new Error(`视频读取需要 ${name}：请安装 FFmpeg，或配置 ${name === 'ffmpeg' ? 'CHAT_FFMPEG_BIN' : 'CHAT_FFPROBE_BIN'} 的可执行文件路径`);
    return path;
  }

  /** 从本群根消息沿引用和合并转发刷新；每条消息先核对群号，循环ID/对象只读取一次。 */
  private async findRefreshedUrl(groupId: number, message: unknown, file: string, signal: AbortSignal, rootMessageId: string): Promise<string | null> {
    const pending: unknown[] = [message];
    const seen = new Set<object>();
    const forwardIds = new Set<string>();
    const messageIds = new Set<string>([rootMessageId]);
    while (pending.length) {
      signal.throwIfAborted();
      const value = pending.pop();
      if (typeof value === 'string') { pending.push(toSegments(value)); continue; }
      if (!value || typeof value !== 'object' || seen.has(value)) continue;
      seen.add(value);
      if (Array.isArray(value)) { for (let i = value.length - 1; i >= 0; i--) pending.push(value[i]); continue; }
      const record = value as Record<string, unknown>;
      const data = record.data && typeof record.data === 'object' ? record.data as Record<string, unknown> : {};
      if (record.type === 'video' && String(data.file ?? '') === file && typeof data.url === 'string' && /^https?:\/\//i.test(data.url)) return data.url;
      if (record.type === 'reply') {
        const id = String(data.id ?? '');
        if (id && !messageIds.has(id) && this.napcat) {
          messageIds.add(id);
          const quoted = await this.napcat.callAction<{ group_id?: number | string; message?: unknown }>('get_msg', { message_id: id });
          signal.throwIfAborted();
          if (Number(quoted?.group_id) !== groupId) throw new Error('NapCat 返回的引用消息不属于本群');
          pending.push(quoted.message);
        }
      } else if (record.type === 'forward') {
        let content = data.content ?? data.messages;
        if (content === undefined && typeof data.id === 'string' && !forwardIds.has(data.id) && this.napcat) {
          forwardIds.add(data.id);
          content = await this.napcat.callAction<unknown>('get_forward_msg', { id: data.id });
        }
        pending.push(content);
      } else if (record.type === 'node') {
        pending.push(Array.isArray(data.content) && !data.content.length ? data.message : data.content ?? data.message ?? data.messages);
      } else {
        pending.push(record.message ?? record.content ?? record.messages);
      }
    }
    return null;
  }

  private async download(rawUrl: string, path: string, signal: AbortSignal): Promise<void> {
    let target = rawUrl;
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(25_000)]);
    for (let redirects = 0; redirects <= 3; redirects++) {
      const url = await assertPublicUrl(target);
      const response = await fetch(url, { redirect: 'manual', signal: timeout, headers: { 'User-Agent': 'Mozilla/5.0' } });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        const location = response.headers.get('location');
        if (!location) throw new Error('视频下载重定向缺少地址');
        target = new URL(location, url).href;
        continue;
      }
      if (!response.ok) { await response.body?.cancel(); throw new Error(`视频下载 HTTP ${response.status}（QQ 临时链接可能已过期）`); }
      if (!response.body) throw new Error('视频下载响应为空');
      if (Number(response.headers.get('content-length')) > MAX_VIDEO_BYTES) { await response.body.cancel(); throw new Error('视频超过 50 MiB 下载上限'); }
      const data = await readLimited(response.body, MAX_VIDEO_BYTES);
      await Bun.write(path, data);
      return;
    }
    throw new Error('视频下载重定向次数过多');
  }

  private async run(command: string, args: string[], signal: AbortSignal, maxBytes: number): Promise<Uint8Array> {
    signal.throwIfAborted();
    const proc = Bun.spawn([command, ...args], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', windowsHide: true });
    let timedOut = false;
    const kill = () => { proc.kill(); };
    const timer = setTimeout(() => { timedOut = true; kill(); }, 15_000);
    signal.addEventListener('abort', kill, { once: true });
    try {
      const [data, stderr, code] = await Promise.all([readLimited(proc.stdout, maxBytes), readLimited(proc.stderr, 16 * 1024), proc.exited]);
      signal.throwIfAborted();
      if (timedOut) throw new Error('视频解析超时');
      if (code !== 0) throw new Error(`视频解析失败：${new TextDecoder().decode(stderr).slice(-500)}`);
      return data;
    } finally { clearTimeout(timer); signal.removeEventListener('abort', kill); kill(); await proc.exited; }
  }
}
