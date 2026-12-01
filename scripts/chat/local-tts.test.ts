import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { audioDraft } from '../../src/chat/ChatAudioTypes';
import { loadChatAudioConfig } from '../../src/chat/ChatAudioConfig';
import { LocalChatTts } from '../../src/chat/LocalChatTts';
import { ChatAudio } from '../../src/chat/ChatAudio';
import { ChatAudioStore } from '../../src/chat/ChatAudioStore';
import { ChatStore } from '../../src/chat/ChatStore';
import { EgressGuard } from '../../src/chat/EgressGuard';

const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'coc-local-tts-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const config = loadChatAudioConfig(dir);
  config.tts.provider = 'local'; config.tts.enabled = true;
  config.tts.defaultVoice = 'Dylan';
  config.tts.voices = config.tts.voices.filter(voice => voice.id !== 'tianjin_male');
  config.tts.voices.push({ id: 'tianjin_male', name: '旧Qwen固定配方测试', description: '覆盖运营者自定义固定配方',
    local: { speaker: 'Dylan', instruction: '旧配方测试', pitchFactor: 0.85, speakingRate: 1.088 } });
  config.tts.local = { python: join(dir, 'test-python'), modelDir: join(dir, 'model'), device: 'auto', threads: 4 };
  mkdirSync(join(dir, 'model/speech_tokenizer'), { recursive: true }); mkdirSync(config.directory);
  for (const file of ['config.json', 'model.safetensors', 'speech_tokenizer/model.safetensors']) writeFileSync(join(dir, 'model', file), 'fixture');
  writeFileSync(config.tts.local.python, 'fixture');
  return { dir, config, service: new LocalChatTts(config) };
}
function child(value: unknown = { ok: true }, code = 0, output = Buffer.from('synthetic-audio')) {
  let input: Record<string, unknown> = {}; let killed = false;
  return { stdin: { write(data: string) { input = JSON.parse(data); }, end() { writeFileSync(input.output as string, output); } },
    stdout: new Response(JSON.stringify(value)).body!, stderr: new Response('private diagnostic').body!, exited: Promise.resolve(code),
    kill() { killed = true; }, input: () => input, killed: () => killed };
}

function addDesignVoice(config: ReturnType<typeof loadChatAudioConfig>) {
  config.tts.voices.push({ id: 'design_test', name: '设计测试音色', description: '测试独立设计模型', design: '成年男声，平和清楚。' });
  return 'design_test';
}

function addCosyVoice(f: ReturnType<typeof fixture>) {
  const root = join(f.dir, 'cosy');
  const modelDir = join(root, 'model'); const sourceDir = join(root, 'source');
  const referenceFile = join(root, 'reference.wav');
  for (const name of ['cosyvoice/cli/cosyvoice.py', 'third_party/Matcha-TTS/matcha/__init__.py']) {
    const path = join(sourceDir, name); mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, 'fixture');
  }
  for (const name of ['cosyvoice3.yaml', 'llm.pt', 'flow.pt', 'hift.pt', 'campplus.onnx', 'speech_tokenizer_v3.onnx',
    'CosyVoice-BlankEN/config.json', 'CosyVoice-BlankEN/model.safetensors', 'CosyVoice-BlankEN/tokenizer_config.json',
    'CosyVoice-BlankEN/vocab.json', 'CosyVoice-BlankEN/merges.txt']) {
    const path = join(modelDir, name); mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, 'fixture');
  }
  writeFileSync(referenceFile, 'approved-reference');
  f.config.tts.local.cosyvoice = { python: f.config.tts.local.python, sourceDir, modelDir, referenceFile, referenceText: '参考台词。',
    referenceSha256: createHash('sha256').update('approved-reference').digest('hex') };
  f.config.tts.voices.push({ id: 'cosy_test', name: 'B版测试', description: '参考音频零样本', engine: 'cosyvoice3' });
  return 'cosy_test';
}

function toneWav(amplitude = 10000) {
  const wav = Buffer.alloc(44 + 24000 * 2);
  wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(24000, 24); wav.writeUInt32LE(48000, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(48000, 40);
  for (let i = 0; i < 24000; i++) wav.writeInt16LE(Math.round(amplitude * Math.sin(2 * Math.PI * 440 * i / 24000)), 44 + 2 * i);
  return wav;
}

describe('离线情感语音', () => {
  test('默认天津男声指向用户选定的B零样本引擎，不再使用Dylan降调', () => {
    const config = loadChatAudioConfig('unused');
    expect(config.tts.defaultVoice).toBe('tianjin_male');
    const profile = config.tts.voices.find(v => v.id === config.tts.defaultVoice)!;
    expect(profile.engine).toBe('cosyvoice3'); expect(profile.local).toBeUndefined(); expect(profile.design).toBeUndefined();
    expect(profile.postprocess).toEqual({ pitchFactor: 1.08, speakingRate: 1, peakLimit: 0.98 });
    expect(config.tts.model).toBe('Fun-CosyVoice3-0.5B-2512');
  });

  test('B版就绪须同时有独立模型、源码和正确参考指纹，不能借用Qwen安装冒充', async () => {
    const f = fixture(); const voice = addCosyVoice(f); const cosy = f.config.tts.local.cosyvoice!;
    expect(f.service.available(voice)).toBe(true);
    writeFileSync(cosy.referenceFile, 'changed-reference'); expect(f.service.available(voice)).toBe(false);
    const spawn = spyOn(Bun, 'spawn'); cleanup.push(() => spawn.mockRestore());
    await expect(f.service.synthesize({ text: '话说这事儿。', voice, instruction: '' }, AbortSignal.timeout(1000))).rejects.toThrow('参考音频');
    expect(spawn).not.toHaveBeenCalled(); expect(f.service.available('Dylan')).toBe(true);
  });

  test('B版给专用离线worker传参考台词和校验值，不把情感说明或A版指令塞进模型', async () => {
    const f = fixture(); const voice = addCosyVoice(f); const proc = child(); let command: string[] = []; let env: Record<string, string> = {};
    const spawn = spyOn(Bun, 'spawn').mockImplementation(((cmd: string[], opts: any) => { command = cmd; env = opts.env; return proc; }) as unknown as typeof Bun.spawn);
    cleanup.push(() => spawn.mockRestore());
    await f.service.synthesize({ text: '您瞧，这门咣当一锁，钟倒着走了。', voice, instruction: '只记录，不作为方言指令' }, AbortSignal.timeout(1000));
    expect(command.at(-1)?.replaceAll('\\', '/')).toEndWith('/tts/cosyvoice.py');
    expect(proc.input()).toMatchObject({ mode: 'cosyvoice3_zero_shot', reference_text: '参考台词。', reference_sha256: f.config.tts.local.cosyvoice!.referenceSha256 });
    expect(proc.input().instruction).toBeUndefined(); expect(proc.input().voice).toBeUndefined();
    expect(env.HF_HUB_OFFLINE).toBe('1'); expect(env.DASHSCOPE_API_KEY).toBeUndefined(); expect(env.HTTPS_PROXY).toBeUndefined();
    expect(proc.killed()).toBe(true); expect(readdirSync(f.config.directory)).toEqual([]);
  });

  test('B版来源和缓存绑定模型与参考音频，表达说明不冒充模型指令能力', async () => {
    const f = fixture(); const voice = addCosyVoice(f); const db = new Database(':memory:'); cleanup.push(() => db.close()); let count = 0;
    const audio = new ChatAudio(new ChatAudioStore(db), f.config, new EgressGuard(new ChatStore(db), { maxPerTurn: 8, maxPerMinute: 8 }), {
      localTts: { available: () => true, synthesize: async () => { count++; return new Uint8Array([1, 2, 3]); } },
      probe: async () => ({ durationSeconds: 1, mimeType: 'audio/wav', ext: 'wav' }),
    });
    const input = { text: '您瞧，这事儿还真有个转折。', voice, instruction: '有点悬念' };
    const first = await audio.synthesize(1, input);
    expect(first.source).toContain('Fun-CosyVoice3-0.5B-2512；B版 zero_shot'); expect(first.source).toContain(f.config.tts.local.cosyvoice!.referenceSha256);
    expect(first.instruction).toContain('不作为模型指令'); expect((await audio.synthesize(1, input)).ref).toBe(first.ref);
    f.config.tts.local.cosyvoice!.referenceText += '新参考。'; expect((await audio.synthesize(1, input)).ref).not.toBe(first.ref);
    f.config.tts.local.cosyvoice!.referenceSha256 = 'a'.repeat(64); await audio.synthesize(1, input); expect(count).toBe(3);
    expect(audio.voices().voices.find(v => v.id === voice)?.expressionControl).toBe('reference_audio_and_authored_text');
  });

  test('B轻微提亮实际提高音高、保持时长并限制峰值，FFmpeg缺失不返回原B', async () => {
    const f = fixture(); const voice = addCosyVoice(f);
    f.config.tts.voices.find(v => v.id === voice)!.postprocess = { pitchFactor: 1.08, speakingRate: 1, peakLimit: 0.98 };
    const proc = child({ ok: true }, 0, toneWav(32700)); const realSpawn = Bun.spawn.bind(Bun);
    const spawn = spyOn(Bun, 'spawn').mockImplementation(((command: string[], options: any) => command[0] === f.config.tts.local.python ? proc : realSpawn(command, options)) as typeof Bun.spawn);
    cleanup.push(() => spawn.mockRestore());
    const bytes = Buffer.from(await f.service.synthesize({ text: '您瞧，这事儿有意思。', voice, instruction: '' }, AbortSignal.timeout(10000)));
    expect(proc.input().mode).toBe('cosyvoice3_zero_shot');
    let offset = 12; let pcm = Buffer.alloc(0);
    while (offset + 8 <= bytes.length) {
      const length = bytes.readUInt32LE(offset + 4);
      if (bytes.toString('ascii', offset, offset + 4) === 'data') { pcm = bytes.subarray(offset + 8, offset + 8 + length); break; }
      offset += 8 + length + length % 2;
    }
    const seconds = pcm.length / 48000; let crossings = 0; let peak = 0;
    for (let i = 0; i < pcm.length; i += 2) {
      peak = Math.max(peak, Math.abs(pcm.readInt16LE(i)) / 32768);
      if (i && pcm.readInt16LE(i - 2) <= 0 && pcm.readInt16LE(i) > 0) crossings++;
    }
    expect(seconds).toBeGreaterThan(0.95); expect(seconds).toBeLessThan(1.03);
    expect(crossings / seconds).toBeGreaterThan(470); expect(crossings / seconds).toBeLessThan(480);
    expect(peak).toBeLessThanOrEqual(0.9801); expect(readdirSync(f.config.directory)).toEqual([]);
    f.config.ffmpeg = join(f.dir, 'missing-ffmpeg');
    expect(f.service.available(voice)).toBe(false); expect(f.service.available('Dylan')).toBe(true);
    await expect(f.service.synthesize({ text: '您好。', voice, instruction: '' }, AbortSignal.timeout(1000))).rejects.toThrow('FFmpeg');
  });

  test('提亮配方写入来源和缓存，不能命中未处理B或其他提亮档', async () => {
    const f = fixture(); const voice = addCosyVoice(f); const db = new Database(':memory:'); cleanup.push(() => db.close()); let count = 0;
    const audio = new ChatAudio(new ChatAudioStore(db), f.config, new EgressGuard(new ChatStore(db), { maxPerTurn: 8, maxPerMinute: 8 }), {
      localTts: { available: () => true, synthesize: async () => { count++; return new Uint8Array([1, 2, 3]); } },
      probe: async () => ({ durationSeconds: 1, mimeType: 'audio/wav', ext: 'wav' }),
    });
    const input = { text: '话说这事儿，您先听我慢慢道来。', voice };
    const raw = await audio.synthesize(1, input); const profile = f.config.tts.voices.find(v => v.id === voice)!;
    profile.postprocess = { pitchFactor: 1.08, speakingRate: 1, peakLimit: 0.98 };
    const young = await audio.synthesize(1, input); expect(young.ref).not.toBe(raw.ref);
    expect(young.source).toContain('后处理音高×1.08；基础速度×1；限峰0.98'); expect((await audio.synthesize(1, input)).ref).toBe(young.ref);
    profile.postprocess.pitchFactor = 1.14; expect((await audio.synthesize(1, input)).ref).not.toBe(young.ref);
    profile.postprocess.peakLimit = 0.96; await audio.synthesize(1, input);
    profile.postprocess.speakingRate = 1.05; await audio.synthesize(1, input); expect(count).toBe(5);
  });

  test('默认本地且忽略现有API密钥，安装缺失不启动进程或云回退', async () => {
    const previous = process.env.CHAT_TTS_PROVIDER;
    delete process.env.CHAT_TTS_PROVIDER;
    try {
      const f = fixture(); expect(f.config.tts.provider).toBe('local'); expect(f.config.tts.apiKey).toBe('');
      rmSync(f.config.tts.local.modelDir, { recursive: true });
      const spawn = spyOn(Bun, 'spawn'); cleanup.push(() => spawn.mockRestore());
      expect(f.service.available()).toBe(false);
      await expect(f.service.synthesize({ text: '你好', voice: 'Serena', instruction: '自然' }, AbortSignal.timeout(1000))).rejects.toThrow('尚未安装');
      expect(spawn).not.toHaveBeenCalled();
    } finally { if (previous === undefined) delete process.env.CHAT_TTS_PROVIDER; else process.env.CHAT_TTS_PROVIDER = previous; }
  });

  test('只向隔离Python传确切台词、音色、表达和受控路径，不传凭据/代理；收取输出后退出和回收', async () => {
    const f = fixture(); const proc = child(); let options: { env: Record<string, string> }; let command: string[] = [];
    const spawn = spyOn(Bun, 'spawn').mockImplementation(((cmd: string[], opts: typeof options) => { command = cmd; options = opts; return proc; }) as unknown as typeof Bun.spawn);
    cleanup.push(() => spawn.mockRestore());
    const input = { text: '好，等我一下。', voice: 'Serena', instruction: '轻声，带笑意' };
    expect(await f.service.synthesize(input, AbortSignal.timeout(1000))).toEqual(new Uint8Array(Buffer.from('synthetic-audio')));
    expect(proc.input()).toMatchObject({ ...input, device: 'auto', threads: 4, model_dir: f.config.tts.local.modelDir });
    expect(command.slice(1, 5)).toEqual(['-I', '-X', 'utf8', '-u']);
    expect(options!.env).toMatchObject({ HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', HF_HUB_DISABLE_IMPLICIT_TOKEN: '1' });
    for (const key of ['DASHSCOPE_API_KEY', 'CHAT_TTS_API_KEY', 'WINDSURF_API_KEY', 'ADMIN_SECRET', 'OPENAI_API_KEY', 'HTTP_PROXY', 'HTTPS_PROXY', 'PYTHONPATH']) expect(options!.env[key]).toBeUndefined();
    expect(proc.killed()).toBe(true); expect(existsSync(proc.input().output as string)).toBe(false);
    expect(readdirSync(f.config.directory)).toEqual([]);
  });

  test('设计音色只读取其独立模型，CustomVoice可用不能冒充设计模型就绪', async () => {
    const f = fixture(); const modelDir = join(f.dir, 'design-model');
    const voice = addDesignVoice(f.config);
    f.config.tts.local.designModelDir = modelDir;
    expect(f.service.available('Dylan')).toBe(true); expect(f.service.available(voice)).toBe(false);
    await expect(f.service.synthesize({ text: '好嘞', voice, instruction: '天津男声，平和' }, AbortSignal.timeout(1000))).rejects.toThrow('--voice-design');
    mkdirSync(join(modelDir, 'speech_tokenizer'), { recursive: true });
    for (const file of ['config.json', 'model.safetensors', 'speech_tokenizer/model.safetensors']) writeFileSync(join(modelDir, file), 'fixture');
    const proc = child(); const spawn = spyOn(Bun, 'spawn').mockImplementation((() => proc) as unknown as typeof Bun.spawn); cleanup.push(() => spawn.mockRestore());
    await f.service.synthesize({ text: '好嘞', voice, instruction: '天津男声，平和' }, AbortSignal.timeout(1000));
    expect(proc.input()).toMatchObject({ mode: 'voice_design', model_dir: modelDir, voice, instruction: '天津男声，平和' });
  });

  test('声线配方和本句表达一起交给生成/复核，配方变化不能复用旧音频', async () => {
    const f = fixture(); const db = new Database(':memory:'); cleanup.push(() => db.close());
    const voice = addDesignVoice(f.config);
    const chat = new ChatStore(db); const inputs: Array<{text:string;voice:string;instruction:string}> = [];
    const audio = new ChatAudio(new ChatAudioStore(db), f.config, new EgressGuard(chat, { maxPerTurn: 6, maxPerMinute: 8 }), {
      localTts: { available: () => true, synthesize: async (input) => { inputs.push(input); return new Uint8Array([1,2,3]); } },
      fetcher: (() => { throw new Error('no paid fallback'); }) as unknown as typeof fetch,
      probe: async () => ({ durationSeconds: 1, mimeType: 'audio/wav', ext: 'wav' }),
    });
    const profile = f.config.tts.voices.find((item) => item.id === voice)!;
    const a = await audio.synthesize(1, { text: '好嘞，咱歇会儿。', voice: profile.id, instruction: '平和轻松，轻微相声节奏' });
    expect(a.source).toContain('VoiceDesign'); expect(a.instruction).toContain(profile.design!);
    expect(a.instruction).toContain('平和轻松'); expect(inputs[0]?.instruction).toBe(a.instruction);
    profile.design += ' 音区略低。';
    const b = await audio.synthesize(1, { text: '好嘞，咱歇会儿。', voice: profile.id, instruction: '平和轻松，轻微相声节奏' });
    expect(b.ref).not.toBe(a.ref); expect(inputs).toHaveLength(2);
  });

  test('固定男声使用CustomVoice真实降调与速度处理，不依赖VoiceDesign或截成20秒', async () => {
    const f = fixture(); const proc = child({ ok: true }, 0, toneWav());
    const realSpawn = Bun.spawn.bind(Bun);
    const spawn = spyOn(Bun, 'spawn').mockImplementation(((command: string[], options: any) => command[0] === f.config.tts.local.python ? proc : realSpawn(command, options)) as typeof Bun.spawn);
    cleanup.push(() => spawn.mockRestore());
    const bytes = Buffer.from(await f.service.synthesize({ text: '原样台词', voice: 'tianjin_male', instruction: '安慰，平静，不逗趣' }, AbortSignal.timeout(10000)));
    expect(proc.input()).toMatchObject({ voice: 'Dylan', mode: 'custom_voice', model_dir: f.config.tts.local.modelDir, text: '原样台词', instruction: '安慰，平静，不逗趣' });
    let offset = 12; let pcm = Buffer.alloc(0);
    while (offset + 8 <= bytes.length) {
      const length = bytes.readUInt32LE(offset + 4);
      if (bytes.toString('ascii', offset, offset + 4) === 'data') { pcm = bytes.subarray(offset + 8, offset + 8 + length); break; }
      offset += 8 + length + length % 2;
    }
    const seconds = pcm.length / 48000;
    let crossings = 0;
    for (let i = 2; i < pcm.length; i += 2) if (pcm.readInt16LE(i - 2) <= 0 && pcm.readInt16LE(i) > 0) crossings++;
    expect(seconds).toBeGreaterThan(0.85); expect(seconds).toBeLessThan(1);
    expect(crossings / seconds).toBeGreaterThan(368); expect(crossings / seconds).toBeLessThan(380);
    expect(readdirSync(f.config.directory)).toEqual([]);
    f.config.ffmpeg = join(f.dir, 'missing-ffmpeg');
    expect(f.service.available('tianjin_male')).toBe(false); expect(f.service.available('Dylan')).toBe(true);
  });

  test('固定配方和本句情绪共同记录，换音高/速度/底层音色会失效旧缓存', async () => {
    const f = fixture(); const db = new Database(':memory:'); cleanup.push(() => db.close());
    const inputs: Array<{text:string;voice:string;instruction:string}> = [];
    const audio = new ChatAudio(new ChatAudioStore(db), f.config, new EgressGuard(new ChatStore(db), { maxPerTurn: 8, maxPerMinute: 8 }), {
      localTts: { available: () => true, synthesize: async (input) => { inputs.push(input); return new Uint8Array([1,2,3]); } },
      probe: async () => ({ durationSeconds: 1, mimeType: 'audio/wav', ext: 'wav' }),
    });
    const preset = f.config.tts.voices.find(v => v.id === 'tianjin_male')!.local!;
    const input = { text: '我在，慢慢说。', voice: 'tianjin_male', instruction: '安慰，平静，不逗趣' };
    const first = await audio.synthesize(1, input);
    expect(first.instruction).toContain(preset.instruction); expect(first.instruction).toContain(input.instruction);
    expect(audioDraft(first, 'voice').source).toContain('Dylan；音高×0.85；速度×1.088');
    expect(inputs[0]!.instruction).toBe(first.instruction);
    expect((await audio.synthesize(1, input)).ref).toBe(first.ref);
    preset.pitchFactor = 0.9; expect((await audio.synthesize(1, input)).ref).not.toBe(first.ref);
    preset.speakingRate = 1; await audio.synthesize(1, input);
    preset.speaker = 'Other'; await audio.synthesize(1, input);
    preset.instruction += ' 保留自然停顿。'; await audio.synthesize(1, input);
    expect(inputs).toHaveLength(5);
  });

  test('后处理失败或取消不会返回未经处理的声线，活动进程退出后才清理', async () => {
    const f = fixture(); const original = child();
    const failed = child({}, 2); let calls = 0;
    const spawn = spyOn(Bun, 'spawn').mockImplementation((() => ++calls === 1 ? original : failed) as unknown as typeof Bun.spawn);
    cleanup.push(() => spawn.mockRestore());
    const input = { text: '你好', voice: 'tianjin_male', instruction: '自然' };
    await expect(f.service.synthesize(input, AbortSignal.timeout(1000))).rejects.toThrow('后处理失败');
    expect(readdirSync(f.config.directory)).toEqual([]);
    const abort = new AbortController(); let finish!: (code: number) => void; let exited = false;
    const post = { ...child(), exited: new Promise<number>(accept => { finish = accept; }), kill() { if (!exited) setTimeout(() => { exited = true; finish(143); }, 5); } };
    calls = 0;
    spawn.mockImplementation((() => { if (++calls === 1) return child(); setTimeout(() => abort.abort(new Error('post cancelled')), 5); return post; }) as unknown as typeof Bun.spawn);
    await expect(f.service.synthesize(input, abort.signal)).rejects.toThrow('post cancelled');
    expect(exited).toBe(true); expect(readdirSync(f.config.directory)).toEqual([]);
  });

  test('运营者固定音色参数拒绝冲突和超范围，不允许云服务借用本地配方', () => {
    const previous = { provider: process.env.CHAT_TTS_PROVIDER, voices: process.env.CHAT_TTS_VOICES_JSON };
    try {
      process.env.CHAT_TTS_PROVIDER = 'local';
      for (const local of [{ speaker: '', instruction: '' }, { speaker: 'Dylan', instruction: '', pitchFactor: 0.5 }, { speaker: 'Dylan', instruction: '', speakingRate: 3 }]) {
        process.env.CHAT_TTS_VOICES_JSON = JSON.stringify([{ id: 'bad', name: 'bad', description: '', local }]);
        expect(() => loadChatAudioConfig('unused')).toThrow();
      }
      const voice = { id: 'bad', name: 'bad', description: '', local: { speaker: 'Dylan', instruction: '' } };
      process.env.CHAT_TTS_VOICES_JSON = JSON.stringify([{ ...voice, design: '设计' }]); expect(() => loadChatAudioConfig('unused')).toThrow();
      for (const item of [{ ...voice, engine: 'cosyvoice3' }, { id: 'bad', name: 'bad', description: '', engine: 'other' },
        { id: 'bad', name: 'bad', description: '', engine: 'cosyvoice3', design: '设计' }]) {
        process.env.CHAT_TTS_VOICES_JSON = JSON.stringify([item]); expect(() => loadChatAudioConfig('unused')).toThrow();
      }
      for (const postprocess of [null, [], { pitchFactor: 2, speakingRate: 1, peakLimit: 0.98 },
        { pitchFactor: 1.08, speakingRate: 0, peakLimit: 0.98 }, { pitchFactor: 1.08, speakingRate: 1, peakLimit: 2 }]) {
        process.env.CHAT_TTS_VOICES_JSON = JSON.stringify([{ id: 'bad', name: 'bad', description: '', engine: 'cosyvoice3', postprocess }]);
        expect(() => loadChatAudioConfig('unused')).toThrow();
      }
      process.env.CHAT_TTS_VOICES_JSON = JSON.stringify([voice]); process.env.CHAT_TTS_PROVIDER = 'bailian'; expect(() => loadChatAudioConfig('unused')).toThrow();
      process.env.CHAT_TTS_VOICES_JSON = JSON.stringify([{ id: 'bad', name: 'bad', description: '', engine: 'cosyvoice3' }]); expect(() => loadChatAudioConfig('unused')).toThrow();
    } finally {
      for (const [key, value] of Object.entries({ CHAT_TTS_PROVIDER: previous.provider, CHAT_TTS_VOICES_JSON: previous.voices })) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  });

  test('取消先终止并回收活动进程，再清理临时音频；预先取消不启动', async () => {
    const f = fixture(); let finish!: (code: number) => void; let exited = false;
    const proc = { ...child(), exited: new Promise<number>((accept) => { finish = accept; }),
      kill() { if (!exited) setTimeout(() => { exited = true; finish(143); }, 5); } };
    const spawn = spyOn(Bun, 'spawn').mockImplementation((() => proc) as unknown as typeof Bun.spawn); cleanup.push(() => spawn.mockRestore());
    const abort = new AbortController(); const input = { text: '你好', voice: 'Dylan', instruction: '' };
    const pending = f.service.synthesize(input, abort.signal); abort.abort(new Error('cancelled'));
    await expect(pending).rejects.toThrow('cancelled'); expect(exited).toBe(true);
    expect(readdirSync(f.config.directory)).toEqual([]);
    await expect(f.service.synthesize(input, abort.signal)).rejects.toThrow(); expect(spawn).toHaveBeenCalledTimes(1);
  });

  test('资源失败/无效协议/非零退出/超限输出不能成为成功，不向模型泄露诊断', async () => {
    const f = fixture(); const input = { text: '你好', voice: 'Serena', instruction: '' };
    for (const [value, code] of [[{ ok: false, error: 'out_of_memory' }, 1], [{ ok: true }, 1], [{ private: 'sensitive diagnostic' }, 0]] as const) {
      const proc = child(value, code); const spawn = spyOn(Bun, 'spawn').mockImplementation((() => proc) as unknown as typeof Bun.spawn);
      try {
        await expect(f.service.synthesize(input, AbortSignal.timeout(1000))).rejects.toThrow('本地 TTS');
        expect(readdirSync(f.config.directory)).toEqual([]);
      } finally { spawn.mockRestore(); }
    }
    f.config.maxBytes = 4;
    const proc = child(); const spawn = spyOn(Bun, 'spawn').mockImplementation((() => proc) as unknown as typeof Bun.spawn); cleanup.push(() => spawn.mockRestore());
    await expect(f.service.synthesize(input, AbortSignal.timeout(1000))).rejects.toThrow('大小上限');
  });

  test('本地合成走同一受控资产、字符预算、分群缓存；完全不请求网络', async () => {
    const f = fixture(); const db = new Database(':memory:'); cleanup.push(() => db.close());
    const store = new ChatAudioStore(db); const chat = new ChatStore(db); let calls = 0;
    const audio = new ChatAudio(store, f.config, new EgressGuard(chat, { maxPerTurn: 6, maxPerMinute: 8 }), {
      localTts: { available: () => true, synthesize: async (input) => { calls++; expect(input).toEqual({ text: '你好', voice: f.config.tts.defaultVoice, instruction: '带笑意' }); return new Uint8Array([1, 2, 3]); } },
      fetcher: (() => { throw new Error('network must not be used'); }) as unknown as typeof fetch,
      probe: async () => ({ durationSeconds: 1, mimeType: 'audio/wav', ext: 'wav' }),
    });
    expect(audio.voices()).toMatchObject({ provider: 'local', paidApi: false, available: true });
    const a = await audio.synthesize(1, { text: '你好', instruction: '带笑意' });
    const again = await audio.synthesize(1, { text: '你好', instruction: '带笑意' });
    expect(again.ref).toBe(a.ref); expect(calls).toBe(1); expect(a.source).toContain('本地');
    await audio.synthesize(2, { text: '你好', instruction: '带笑意' }); expect(calls).toBe(2);
  });
});
