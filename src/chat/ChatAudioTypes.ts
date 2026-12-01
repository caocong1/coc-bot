export type AudioDelivery = 'voice' | 'file';
export type ChatAudioKind = 'speech' | 'sound' | 'imported';
/** ACP工具返回中的协议标记：准备的候选内容不属于独立事实来源。 */
export const AUDIO_PREPARED_MARKER = 'chat_audio_prepared_v1';
export const AUDIO_TOOL_NAMES: ReadonlySet<string> = new Set([
  'list_audio_voices', 'synthesize_speech', 'search_sound_effects', 'get_sound_effect', 'import_audio', 'send_audio',
]);

export interface ChatAudioRecord {
  ref: string;
  groupId: number;
  kind: ChatAudioKind;
  filePath: string;
  name: string;
  mimeType: string;
  size: number;
  sha256: string;
  durationSeconds: number;
  transcript: string;
  description: string;
  voice: string;
  instruction: string;
  source: string;
  license: string;
  cacheKey: string;
  createdAt: number;
  expiresAt: number;
}

/** 只包含候选外发内容和来源；不含宿主路径、音频字节、签名链接或凭据。 */
export interface AudioReplyDraft {
  ref: string; kind: ChatAudioKind; delivery: AudioDelivery; name: string; durationSeconds: number;
  transcript: string; description: string; voice: string; instruction: string; source: string; license: string;
}

export function audioDraft(audio: ChatAudioRecord, delivery: AudioDelivery): AudioReplyDraft {
  const { ref, kind, name, durationSeconds, transcript, description, voice, instruction, source, license } = audio;
  return { ref, kind, delivery, name, durationSeconds, transcript, description, voice, instruction, source, license };
}

export function audioHistory(audio: AudioReplyDraft): string {
  return `[${audio.delivery === 'voice' ? '语音' : '音频文件'} ${audio.ref} ${JSON.stringify(audio.name)}，${audio.durationSeconds.toFixed(2)}秒，${audio.kind}] `
    + (audio.kind === 'speech' ? `合成台词：${JSON.stringify(audio.transcript)}；音色：${JSON.stringify(audio.voice)}；表达指令：${JSON.stringify(audio.instruction || '未指定')}`
      : `${audio.kind === 'sound' ? '素材描述' : '导入说明（未核实声音内容）'}：${JSON.stringify(audio.description)}`)
    + `；来源：${JSON.stringify(audio.source)}；许可：${JSON.stringify(audio.license || '未提供')}`;
}
