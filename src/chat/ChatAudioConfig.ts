import { join, resolve } from 'path';

export interface ChatVoice {
  id: string; name: string; description: string; design?: string; engine?: 'cosyvoice3';
  local?: { speaker: string; instruction: string; pitchFactor?: number; speakingRate?: number };
  postprocess?: { pitchFactor: number; speakingRate: number; peakLimit: number };
}
export const LOCAL_DESIGN_MODEL = 'Qwen3-TTS-12Hz-1.7B-VoiceDesign';
export const LOCAL_CUSTOM_MODEL = 'Qwen3-TTS-12Hz-1.7B-CustomVoice';
export const LOCAL_COSYVOICE_MODEL = 'Fun-CosyVoice3-0.5B-2512';
export const COSYVOICE_MODEL_REVISION = '29e01c4e8d000f4bcd70751be16fa94bf3d85a18';
export const COSYVOICE_SOURCE_REVISION = '074ca6dc9e80a2f424f1f74b48bdd7d3fea531cc';
export const TIANJIN_REFERENCE_SHA256 = '8ddfe616bb6dc3f936db2c2e5d00f79cd106113a58c501b56d4d02fdf99f73d9';
export const TIANJIN_REFERENCE_TEXT = '就问问，这锣是哪儿的人告诉是天津的。';
export function localVoiceModel(voice?: ChatVoice): string {
  return voice?.engine === 'cosyvoice3' ? LOCAL_COSYVOICE_MODEL : voice?.design ? LOCAL_DESIGN_MODEL : LOCAL_CUSTOM_MODEL;
}

export interface ChatAudioConfig {
  enabled: boolean;
  directory: string;
  libraryManifest: string;
  transport: 'base64' | 'file';
  maxBytes: number;
  maxVoiceSeconds: number;
  maxFileSeconds: number;
  retentionMs: number;
  ffprobe: string;
  ffmpeg: string;
  tts: {
    enabled: boolean; provider: 'local' | 'bailian'; apiKey: string; endpoint: string; model: string;
    voices: ChatVoice[]; defaultVoice: string; timeoutMs: number;
    maxCharacters: number; dailyCharacters: number;
    local: { python: string; modelDir: string; designModelDir?: string; device: 'auto' | 'cpu' | 'cuda'; threads: number;
      cosyvoice?: { python: string; sourceDir: string; modelDir: string; referenceFile: string; referenceText: string; referenceSha256: string } };
  };
}

function integer(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (!raw?.trim()) return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error(`${name} 必须是 ${min} 至 ${max} 的整数`);
  return n;
}

export function loadChatAudioConfig(dataDir: string): ChatAudioConfig {
  const provider = process.env.CHAT_TTS_PROVIDER?.trim() || 'local';
  if (provider !== 'local' && provider !== 'bailian') throw new Error('CHAT_TTS_PROVIDER 仅支持 local / bailian');
  const voices: ChatVoice[] = process.env.CHAT_TTS_VOICES_JSON?.trim()
    ? JSON.parse(process.env.CHAT_TTS_VOICES_JSON) : provider === 'local' ? [
      { id: 'tianjin_male', name: '天津年轻男声（B版轻微提亮）', engine: 'cosyvoice3', postprocess: { pitchFactor: 1.08, speakingRate: 1, peakLimit: 0.98 }, description: '用户选定的B版零样本男声加第一档轻微提亮：音高×1.08、语速保持、限峰0.98；参考声线与韵律仍用B，不使用A版方言指令。发语音前先把实际text台本改写成评书相声口吻，保留事实与原意；instruction只记录文案意图，不控制这个模型。' },
      { id: 'Dylan', name: '年轻男声', description: '清晰自然的年轻北京男声；自然语言指令控制语气和感情' },
      { id: 'Serena', name: '年轻女声', description: '温暖柔和的年轻女声；自然语言指令控制语气和感情' },
    ] : [
      { id: 'longanyang_v3.1', name: '年轻男声', description: '阳光大男孩，中文系统音色；表达方式由 instruction 指定' },
      { id: 'longxing_v3.1', name: '年轻女声', description: '温婉邻家女，中文系统音色；表达方式由 instruction 指定' },
    ];
  if (!Array.isArray(voices) || !voices.length || voices.length > 100 || voices.some((voice) => !voice
    || typeof voice.id !== 'string' || !/^[\w.-]{1,160}$/.test(voice.id)
    || typeof voice.name !== 'string' || !voice.name.trim() || voice.name.length > 100
    || typeof voice.description !== 'string' || voice.description.length > 500
    || (voice.engine !== undefined && (voice.engine !== 'cosyvoice3' || provider !== 'local' || !!voice.design || !!voice.local))
    || (voice.postprocess !== undefined && (provider !== 'local' || voice.engine !== 'cosyvoice3'
      || !voice.postprocess || typeof voice.postprocess !== 'object' || Array.isArray(voice.postprocess)
      || !Number.isFinite(voice.postprocess.pitchFactor) || voice.postprocess.pitchFactor < 0.8 || voice.postprocess.pitchFactor > 1.2
      || !Number.isFinite(voice.postprocess.speakingRate) || voice.postprocess.speakingRate < 0.8 || voice.postprocess.speakingRate > 1.2
      || !Number.isFinite(voice.postprocess.peakLimit) || voice.postprocess.peakLimit < 0.1 || voice.postprocess.peakLimit > 0.99))
    || (voice.design !== undefined && (provider !== 'local' || typeof voice.design !== 'string' || !voice.design.trim() || [...voice.design].length > 500))
    || (voice.local !== undefined && (provider !== 'local' || !!voice.design || !voice.local || typeof voice.local !== 'object' || Array.isArray(voice.local)
      || typeof voice.local.speaker !== 'string' || !/^[\w.-]{1,100}$/.test(voice.local.speaker)
      || typeof voice.local.instruction !== 'string' || [...voice.local.instruction].length > 500
      || (voice.local.pitchFactor !== undefined && (typeof voice.local.pitchFactor !== 'number' || !Number.isFinite(voice.local.pitchFactor) || voice.local.pitchFactor < 0.8 || voice.local.pitchFactor > 1.2))
      || (voice.local.speakingRate !== undefined && (typeof voice.local.speakingRate !== 'number' || !Number.isFinite(voice.local.speakingRate) || voice.local.speakingRate < 0.8 || voice.local.speakingRate > 1.2)))))
    || new Set(voices.map((voice) => voice.id)).size !== voices.length) {
    throw new Error('CHAT_TTS_VOICES_JSON 必须是音色数组，每项包含唯一 id、name、description');
  }
  const defaultVoice = process.env.CHAT_TTS_DEFAULT_VOICE?.trim() || voices[0]!.id;
  if (!voices.some((voice) => voice.id === defaultVoice)) throw new Error('CHAT_TTS_DEFAULT_VOICE 必须在配置的音色列表中');
  const region = provider === 'bailian' ? process.env.CHAT_TTS_REGION?.trim() || 'cn-beijing' : 'cn-beijing';
  if (!['cn-beijing', 'ap-southeast-1'].includes(region)) throw new Error('CHAT_TTS_REGION 仅支持 cn-beijing / ap-southeast-1');
  const workspace = provider === 'bailian' ? (process.env.CHAT_TTS_WORKSPACE_ID || process.env.DASHSCOPE_WORKSPACE_ID || process.env.SFM_WORKSPACE_ID)?.trim() : undefined;
  if (workspace && !/^[\w-]{1,100}$/.test(workspace)) throw new Error('百炼业务空间 ID 格式错误');
  const host = workspace ? `${workspace}.${region}.maas.aliyuncs.com`
    : region === 'cn-beijing' ? 'dashscope.aliyuncs.com' : 'dashscope-intl.aliyuncs.com';
  const endpoint = new URL((provider === 'bailian' ? process.env.CHAT_TTS_ENDPOINT?.trim() : undefined) || `https://${host}/api/v1/services/audio/tts/SpeechSynthesizer`);
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error('CHAT_TTS_ENDPOINT 必须是无凭据、无查询参数的 HTTPS 语音接口地址');
  }
  const transport = process.env.CHAT_AUDIO_TRANSPORT?.trim() || 'base64';
  if (transport !== 'base64' && transport !== 'file') throw new Error('CHAT_AUDIO_TRANSPORT 仅支持 base64 / file');
  const device = process.env.CHAT_TTS_DEVICE?.trim() || 'auto';
  if (!['auto', 'cpu', 'cuda'].includes(device)) throw new Error('CHAT_TTS_DEVICE 仅支持 auto / cpu / cuda');
  const localRoot = resolve(dataDir, 'tts');
  const cosyRoot = join(localRoot, 'cosyvoice3');
  const referenceText = process.env.CHAT_COSYVOICE_REFERENCE_TEXT?.trim() || TIANJIN_REFERENCE_TEXT;
  const referenceSha256 = process.env.CHAT_COSYVOICE_REFERENCE_SHA256?.trim() || TIANJIN_REFERENCE_SHA256;
  if (!/^[a-f0-9]{64}$/.test(referenceSha256) || [...referenceText].length > 500) throw new Error('CosyVoice参考音频需要有效SHA-256和不超过500字的参考台词');
  return {
    enabled: process.env.CHAT_AUDIO_ENABLED !== 'false', directory: resolve(dataDir, 'audio'),
    libraryManifest: resolve(process.env.CHAT_SOUND_LIBRARY || resolve(import.meta.dir, '../../assets/chat/sounds/manifest.json')),
    transport, maxBytes: integer('CHAT_AUDIO_MAX_BYTES', 20 * 1024 ** 2, 1024, 50 * 1024 ** 2),
    maxVoiceSeconds: integer('CHAT_AUDIO_MAX_VOICE_SECONDS', 120, 1, 600),
    maxFileSeconds: integer('CHAT_AUDIO_MAX_FILE_SECONDS', 600, 1, 3600),
    retentionMs: integer('CHAT_AUDIO_RETENTION_HOURS', 168, 1, 720) * 3_600_000,
    ffprobe: process.env.CHAT_FFPROBE_BIN?.trim() || 'ffprobe',
    ffmpeg: process.env.CHAT_FFMPEG_BIN?.trim() || 'ffmpeg',
    tts: {
      enabled: process.env.CHAT_TTS_ENABLED !== 'false', provider,
      // An existing chat API key never opts into a paid speech provider.
      apiKey: provider === 'bailian' ? (process.env.CHAT_TTS_API_KEY || process.env.DASHSCOPE_API_KEY || '').trim() : '',
      endpoint: endpoint.href, model: provider === 'local' ? localVoiceModel(voices.find(v => v.id === defaultVoice))
        : process.env.CHAT_TTS_MODEL?.trim() || 'qwen-audio-3.1-tts-flash', voices, defaultVoice,
      timeoutMs: integer('CHAT_TTS_TIMEOUT_MS', provider === 'local' ? 300_000 : 90_000, 1_000, 900_000),
      maxCharacters: integer('CHAT_TTS_MAX_CHARACTERS', 500, 1, 2000),
      dailyCharacters: integer('CHAT_TTS_DAILY_CHARACTERS', 20_000, 0, 200_000),
      local: { python: process.env.CHAT_TTS_PYTHON?.trim() || join(localRoot, 'venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'),
        modelDir: resolve(process.env.CHAT_TTS_MODEL_DIR?.trim() || join(localRoot, 'model')),
        designModelDir: resolve(process.env.CHAT_TTS_DESIGN_MODEL_DIR?.trim() || join(localRoot, 'voice-design')),
        device: device as 'auto' | 'cpu' | 'cuda', threads: integer('CHAT_TTS_THREADS', 4, 1, 32),
        cosyvoice: { python: process.env.CHAT_COSYVOICE_PYTHON?.trim() || join(cosyRoot, 'venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'),
          sourceDir: resolve(process.env.CHAT_COSYVOICE_SOURCE_DIR?.trim() || join(cosyRoot, 'source')),
          modelDir: resolve(process.env.CHAT_COSYVOICE_MODEL_DIR?.trim() || join(cosyRoot, 'model')),
          referenceFile: resolve(process.env.CHAT_COSYVOICE_REFERENCE_FILE?.trim() || join(cosyRoot, 'tianjin-reference.wav')),
          referenceText, referenceSha256 } },
    },
  };
}
