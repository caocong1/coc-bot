/** Offline native ASR. Only extracted audio and operator-owned model paths reach the child. */
import { existsSync } from 'fs';
import { join, resolve } from 'path';

export interface AudioTranscript {
  status: 'completed' | 'no_speech' | 'no_audio' | 'skipped' | 'disabled' | 'unavailable' | 'failed';
  model?: string;
  language?: string;
  error?: string;
  segments: Array<{ startSeconds: number; endSeconds: number; text: string }>;
}

export interface VideoTranscriber {
  /** Segment positions are relative to this WAV; caller adds the video window offset. */
  transcribe(audioPath: string, signal: AbortSignal): Promise<AudioTranscript>;
}

let queue: Promise<void> = Promise.resolve();

async function boundedText(stream: ReadableStream<Uint8Array>, limit: number): Promise<string> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error('本地音轨转写输出超限');
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
  return Buffer.concat(chunks).toString('utf8');
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise((accept, reject) => {
    const abort = () => reject(new Error('音轨转写已取消或超时'));
    signal.addEventListener('abort', abort, { once: true });
    promise.then(accept, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

export class ChatTranscription implements VideoTranscriber {
  constructor(private readonly dataDir: string) {}

  async transcribe(audioPath: string, parent: AbortSignal): Promise<AudioTranscript> {
    const mode = process.env.CHAT_VIDEO_ASR?.trim() || 'local';
    if (mode === 'off') return { status: 'disabled', segments: [] };
    if (mode !== 'local') throw new Error('CHAT_VIDEO_ASR 只支持 local / off');
    const root = resolve(this.dataDir, 'asr');
    const python = process.env.CHAT_ASR_PYTHON?.trim() || join(root, 'venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
    const modelDir = resolve(process.env.CHAT_ASR_MODEL_DIR?.trim() || join(root, 'model'));
    if (!existsSync(python) || !existsSync(join(modelDir, 'model.bin'))) {
      return { status: 'unavailable', segments: [], error: '本地语音模型未安装，请运行 bun run chat:asr:install 或配置 CHAT_ASR_PYTHON / CHAT_ASR_MODEL_DIR' };
    }
    const device = process.env.CHAT_ASR_DEVICE?.trim() || 'cpu';
    if (device !== 'cpu' && device !== 'cuda') throw new Error('CHAT_ASR_DEVICE 只支持 cpu / cuda');
    const signal = AbortSignal.any([parent, AbortSignal.timeout(120_000)]);
    // A timed-out queued request never starts an inference process or reads an already-removed WAV.
    let started = false;
    const job = queue.then(async () => { signal.throwIfAborted(); started = true; return this.run(python, modelDir, audioPath, device, signal); });
    queue = job.then(() => undefined, () => undefined);
    try { return await abortable(job, signal); }
    catch (error) {
      // Windows cannot remove a WAV that the decoder still has open. Reap an active child first.
      if (started) await job.catch(() => undefined);
      throw error;
    }
  }

  private async run(python: string, modelDir: string, audioPath: string, device: 'cpu' | 'cuda', signal: AbortSignal): Promise<AudioTranscript> {
    signal.throwIfAborted();
    const env: Record<string, string> = { HF_HUB_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1', HF_HUB_DISABLE_IMPLICIT_TOKEN: '1',
      PYTHONIOENCODING: 'utf-8', OMP_NUM_THREADS: '4' };
    for (const key of ['PATH', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR']) {
      if (process.env[key]) env[key] = process.env[key]!;
    }
    const proc = Bun.spawn([python, '-I', '-X', 'utf8', '-u', resolve(import.meta.dir, '../../scripts/chat/asr/transcribe.py')], {
      stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', windowsHide: true, env,
    });
    const kill = () => { proc.kill(); };
    signal.addEventListener('abort', kill, { once: true });
    try {
      proc.stdin.write(JSON.stringify({ audio_path: audioPath, model_dir: modelDir, device }));
      proc.stdin.end();
      const [stdout, stderr, code] = await Promise.all([boundedText(proc.stdout, 128 * 1024), boundedText(proc.stderr, 16 * 1024), proc.exited]);
      signal.throwIfAborted();
      const value = JSON.parse(stdout) as { error?: unknown; language?: unknown; durationSeconds?: unknown; segments?: unknown };
      if (code !== 0) throw new Error(`本地音轨转写失败：${typeof value.error === 'string' ? value.error : stderr.slice(-500)}`);
      if (typeof value.durationSeconds !== 'number' || !Number.isFinite(value.durationSeconds) || value.durationSeconds <= 0 || value.durationSeconds > 180.1
        || typeof value.language !== 'string' || value.language.length > 16 || !Array.isArray(value.segments) || value.segments.length > 256) throw new Error('本地转写返回格式异常');
      let previous = 0;
      let characters = 0;
      const segments = value.segments.map((raw): AudioTranscript['segments'][number] => {
        const item = raw as Record<string, unknown>;
        if (!item || typeof item.startSeconds !== 'number' || typeof item.endSeconds !== 'number'
          || !Number.isFinite(item.startSeconds) || !Number.isFinite(item.endSeconds) || item.startSeconds < previous
          || item.endSeconds < item.startSeconds || item.endSeconds > (value.durationSeconds as number) + 0.1
          || typeof item.text !== 'string' || !item.text.trim()) throw new Error('本地转写的时间点或文字无效');
        previous = item.startSeconds;
        characters += item.text.length;
        if (characters > 12000) throw new Error('音轨转写文字超过上下文上限');
        return { startSeconds: item.startSeconds, endSeconds: item.endSeconds, text: item.text };
      });
      return { status: segments.length ? 'completed' : 'no_speech', model: 'faster-whisper-large-v3-turbo', language: value.language, segments };
    } finally { signal.removeEventListener('abort', kill); kill(); await proc.exited; }
  }
}
