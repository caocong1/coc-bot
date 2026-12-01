/** A short-lived, offline TTS worker. It receives only the spoken text and operator-owned paths. */
import { createHash } from 'crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'fs';
import { isAbsolute, join, relative, resolve } from 'path';
import type { ChatAudioConfig } from './ChatAudioConfig';
import { ToolStateError } from './mcp/McpHttpServer';

export interface LocalSpeechInput { text: string; voice: string; instruction: string }
export interface LocalSpeechSynthesizer {
  available(voice?: string): boolean;
  synthesize(input: LocalSpeechInput, signal: AbortSignal): Promise<Uint8Array>;
}

async function boundedText(stream: ReadableStream<Uint8Array>, limit: number): Promise<string> {
  const reader = stream.getReader(); const chunks: Uint8Array[] = []; let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read(); if (done) break;
      size += value.length;
      if (size > limit) throw new Error('本地 TTS 进程输出超限');
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
  return Buffer.concat(chunks, size).toString('utf8');
}

export class LocalChatTts implements LocalSpeechSynthesizer {
  constructor(private readonly config: ChatAudioConfig) {}

  private model(voice?: string): string | undefined {
    const profile = this.config.tts.voices.find((item) => item.id === (voice ?? this.config.tts.defaultVoice));
    return profile?.engine === 'cosyvoice3' ? this.config.tts.local.cosyvoice?.modelDir
      : profile?.design ? this.config.tts.local.designModelDir : this.config.tts.local.modelDir;
  }

  available(voice?: string): boolean {
    const profile = this.config.tts.voices.find((item) => item.id === (voice ?? this.config.tts.defaultVoice));
    if (profile?.engine === 'cosyvoice3') {
      const cosy = this.config.tts.local.cosyvoice;
      if (!cosy) return false;
      try {
        return (!profile.postprocess || !!Bun.which(this.config.ffmpeg)) && existsSync(cosy.python)
          && ['cosyvoice/cli/cosyvoice.py', 'third_party/Matcha-TTS/matcha/__init__.py'].every(name => existsSync(join(cosy.sourceDir, name)))
          && ['cosyvoice3.yaml', 'llm.pt', 'flow.pt', 'hift.pt', 'campplus.onnx', 'speech_tokenizer_v3.onnx',
            'CosyVoice-BlankEN/config.json', 'CosyVoice-BlankEN/model.safetensors', 'CosyVoice-BlankEN/tokenizer_config.json',
            'CosyVoice-BlankEN/vocab.json', 'CosyVoice-BlankEN/merges.txt'].every(name => existsSync(join(cosy.modelDir, name)))
          && statSync(cosy.referenceFile).size <= 4 * 1024 ** 2
          && createHash('sha256').update(readFileSync(cosy.referenceFile)).digest('hex') === cosy.referenceSha256;
      } catch { return false; }
    }
    const { python } = this.config.tts.local;
    const modelDir = this.model(voice);
    const preset = profile?.local;
    const processing = preset && ((preset.pitchFactor ?? 1) !== 1 || (preset.speakingRate ?? 1) !== 1);
    return (!processing || !!Bun.which(this.config.ffmpeg)) && !!modelDir && existsSync(python) && ['config.json', 'model.safetensors', 'speech_tokenizer/model.safetensors']
      .every((name) => existsSync(join(modelDir, name)));
  }

  async synthesize(input: LocalSpeechInput, signal: AbortSignal): Promise<Uint8Array> {
    signal.throwIfAborted();
    const profile = this.config.tts.voices.find((voice) => voice.id === input.voice);
    const design = !!profile?.design;
    const cosy = profile?.engine === 'cosyvoice3' ? this.config.tts.local.cosyvoice : undefined;
    if (!this.available(input.voice)) {
      if (profile?.engine === 'cosyvoice3') throw new ToolStateError('本地CosyVoice3 B版、参考音频校验或所需FFmpeg未就绪，请检查CHAT_FFMPEG_BIN并运行 bun run chat:tts:cosyvoice:install；没有回退其他音色');
      throw new ToolStateError(`本地情感语音或所需FFmpeg尚未安装，请检查 CHAT_FFMPEG_BIN 并运行 bun run chat:tts:install${design ? ' --voice-design' : ''}；本次没有生成或发送`);
    }
    const { device, threads } = this.config.tts.local;
    const python = cosy?.python ?? this.config.tts.local.python;
    const modelDir = this.model(input.voice)!;
    const directory = mkdtempSync(join(this.config.directory, 'tts-'));
    const output = join(directory, 'speech.wav');
    const env: Record<string, string> = {
      HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1', HF_HUB_DISABLE_IMPLICIT_TOKEN: '1',
      PYTHONIOENCODING: 'utf-8', OMP_NUM_THREADS: String(threads), TOKENIZERS_PARALLELISM: 'false',
      MPLBACKEND: 'Agg',
    };
    for (const key of ['PATH', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR']) {
      if (process.env[key]) env[key] = process.env[key]!;
    }
    if (cosy && device === 'cpu') env.CUDA_VISIBLE_DEVICES = '-1';
    let proc: Bun.Subprocess<'pipe', 'pipe', 'pipe'> | undefined;
    let post: Bun.Subprocess<'ignore', 'pipe', 'pipe'> | undefined;
    const kill = () => { proc?.kill(); post?.kill(); };
    try {
      proc = Bun.spawn([python, '-I', '-X', 'utf8', '-u', resolve(import.meta.dir, cosy ? '../../scripts/chat/tts/cosyvoice.py' : '../../scripts/chat/tts/synthesize.py')], {
        stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', windowsHide: true, env,
      });
      signal.addEventListener('abort', kill, { once: true }); signal.throwIfAborted();
      proc.stdin.write(JSON.stringify({ ...(cosy ? { text: input.text, mode: 'cosyvoice3_zero_shot', source_dir: cosy.sourceDir,
        reference_file: cosy.referenceFile, reference_text: cosy.referenceText, reference_sha256: cosy.referenceSha256 }
        : { ...input, voice: profile?.local?.speaker ?? input.voice, mode: design ? 'voice_design' : 'custom_voice' }),
        model_dir: modelDir, output, device, threads, max_seconds: this.config.maxFileSeconds, max_bytes: this.config.maxBytes }));
      proc.stdin.end();
      const [stdout, _stderr, code] = await Promise.all([
        boundedText(proc.stdout, 16 * 1024), boundedText(proc.stderr, 64 * 1024), proc.exited,
      ]);
      signal.throwIfAborted();
      let value: { ok?: unknown; error?: unknown };
      try { value = JSON.parse(stdout); } catch { throw new ToolStateError('本地 TTS 进程未返回有效结果，请检查本地模型与运行环境'); }
      if (code !== 0 || value.ok !== true) {
        const known = value.error === 'out_of_memory' ? '显存不足，请设置 CHAT_TTS_DEVICE=cpu 或释放显存后重试'
          : value.error === 'cuda_unavailable' ? 'CUDA 不可用，请安装 GPU 运行时或设置 CHAT_TTS_DEVICE=cpu'
            : value.error === 'too_long' ? '生成音频超过时长上限，请缩短台词'
              : value.error === 'reference_changed' ? 'B版参考音频校验失败，请检查参考素材和SHA-256'
              : value.error === 'unsupported_model' ? '本地模型必须与所选音色和生成方式匹配'
                : '请检查本地模型、音色与 Python 运行环境';
        throw new ToolStateError(`本地 TTS 生成失败：${known}；尚未生成或发送`);
      }
      let finalOutput = output;
      const pitch = profile?.postprocess?.pitchFactor ?? profile?.local?.pitchFactor ?? 1;
      const rate = profile?.postprocess?.speakingRate ?? profile?.local?.speakingRate ?? 1;
      if (profile?.postprocess || pitch !== 1 || rate !== 1) {
        signal.throwIfAborted();
        const filters = (pitch === 1 ? `atempo=${rate}` : `asetrate=${Math.round(24000 * pitch)},aresample=24000,atempo=${rate / pitch}`)
          + (profile?.postprocess ? `,alimiter=limit=${profile.postprocess.peakLimit}:level=false` : '');
        finalOutput = join(directory, 'processed.wav');
        post = Bun.spawn([this.config.ffmpeg, '-nostdin', '-v', 'error', '-y', '-i', output,
          '-af', filters, '-ar', '24000', '-c:a', 'pcm_s16le', finalOutput], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', windowsHide: true, env });
        const [, , postCode] = await Promise.all([boundedText(post.stdout, 16 * 1024), boundedText(post.stderr, 64 * 1024), post.exited]);
        signal.throwIfAborted();
        if (postCode !== 0) throw new ToolStateError('本地音色后处理失败；没有使用未经处理的音频或回退其他音色');
      }
      const file = Bun.file(finalOutput);
      if (!file.size || file.size > this.config.maxBytes) throw new ToolStateError('本地 TTS 输出为空或超过大小上限');
      const bytes = new Uint8Array(await file.arrayBuffer()); signal.throwIfAborted();
      return bytes;
    } finally {
      signal.removeEventListener('abort', kill); kill(); await Promise.allSettled([proc?.exited, post?.exited]);
      const childPath = relative(resolve(this.config.directory), directory);
      if (!childPath || isAbsolute(childPath) || childPath === '..' || childPath.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`)) throw new Error('TTS临时目录超出音频目录');
      rmSync(directory, { recursive: true, force: true });
    }
  }
}
