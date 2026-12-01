import { runInNewContext } from 'vm';
import { normalizeNapCatVideoHandle, patchNapCatVideoCompat } from '../ops/napcat-video-compat';
import { afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { NapCatActionClient } from '../../src/adapters/napcat/NapCatActionClient';
import { ChatStore } from '../../src/chat/ChatStore';
import { ChatVideo } from '../../src/chat/ChatVideo';
import { ChatMedia } from '../../src/chat/ChatMedia';
import { buildChatTools, type ToolRuntime } from '../../src/chat/ChatTools';
import { registerVideo } from '../../src/chat/MessageRenderer';
import type { VideoTranscriber } from '../../src/chat/ChatTranscription';

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
const ffmpeg = Bun.which(process.env.CHAT_FFMPEG_BIN || 'ffmpeg');
const ffprobe = Bun.which(process.env.CHAT_FFPROBE_BIN || 'ffprobe');
const sourceUrl = 'https://1.1.1.1/original.mp4';
const refreshedUrl = 'https://1.1.1.1/refreshed.mp4';

function fixture(napcat?: Pick<NapCatActionClient, 'callAction'>, transcriber: VideoTranscriber = {
  transcribe: async () => ({ status: 'completed', language: 'en', model: 'test-ASR', segments: [{ startSeconds: 0.25, endSeconds: 0.75, text: 'original audio words' }] }),
}) {
  const db = new Database(':memory:');
  const dir = mkdtempSync(join(tmpdir(), 'coc-video-'));
  cleanups.push(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const store = new ChatStore(db);
  store.insertMessage({ groupId: 1, messageId: '101', userId: 10, senderName: '群友', content: '[视频]', segments: [{ type: 'video', data: { file: 'clip.mp4', url: sourceUrl } }], isSelf: false });
  return { store, dir, transcriber, video: new ChatVideo(store, dir, napcat, transcriber) };
}

describe('视频读取参数与群隔离', () => {
  test('拒绝跨群引用和原消息号，拒绝任意网址或文件路径', async () => {
    const f = fixture();
    const foreign = registerVideo(f.store, 2, '102', { file: 'other.mp4', url: sourceUrl });
    const fetch = spyOn(globalThis, 'fetch'); cleanups.push(() => fetch.mockRestore());
    await expect(f.video.loadForModel(1, { videoRef: foreign })).rejects.toThrow('本群');
    await expect(f.video.loadForModel(2, { messageId: '101' })).rejects.toThrow('本群');
    for (const ref of [sourceUrl, 'file:///C:/secret.mp4', 'img-12345678']) await expect(f.video.loadForModel(1, { videoRef: ref })).rejects.toThrow('video_ref');
    expect(fetch).not.toHaveBeenCalled();
  });

  test('时间/帧数严格校验，选择多个视频时要求明确引用', async () => {
    const f = fixture();
    for (const args of [{}, { messageId: '101', videoRef: 'vid-123456789abc' }, { messageId: '101', frameCount: 1.5 }, { messageId: '101', frameCount: 9 }, { messageId: '101', startSeconds: -1 }, { messageId: '101', endSeconds: NaN }, { messageId: '101', startSeconds: 2, endSeconds: 1 }]) {
      await expect(f.video.loadForModel(1, args)).rejects.toThrow();
    }
    f.store.insertMessage({ groupId: 1, messageId: '102', userId: 10, senderName: '群友', content: '[视频][视频]', segments: [
      { type: 'video', data: { file: 'one.mp4', url: sourceUrl } }, { type: 'video', data: { file: 'two.mp4', url: sourceUrl } },
    ], isSelf: false });
    await expect(f.video.loadForModel(1, { messageId: '102' })).rejects.toThrow('多个视频');
  });
});

describe.skipIf(!ffmpeg || !ffprobe)('真实FFmpeg视频抽帧（需安装运行时）', () => {
  let clip: Uint8Array;
  let mutedClip: Uint8Array;
  let longClip: Uint8Array;
  beforeAll(async () => {
    const proc = Bun.spawn([ffmpeg!, '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=10', '-f', 'lavfi', '-i', 'sine=frequency=440',
      '-t', '3', '-c:v', 'mpeg4', '-c:a', 'aac', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1'], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', windowsHide: true });
    const [data, stderr, code] = await Promise.all([new Response(proc.stdout).arrayBuffer(), new Response(proc.stderr).text(), proc.exited]);
    if (code) throw new Error(stderr);
    clip = new Uint8Array(data);
    for (const [silent, duration] of [[true, 3], [false, 181]] as const) {
      const output = Bun.spawn([ffmpeg!, '-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:size=32x32:rate=1',
        ...(silent ? [] : ['-f', 'lavfi', '-i', 'sine=frequency=440']), '-t', String(duration), '-c:v', 'mpeg4',
        ...(silent ? ['-an'] : ['-c:a', 'aac']), '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1'], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', windowsHide: true });
      const [bytes, error, exit] = await Promise.all([new Response(output.stdout).arrayBuffer(), new Response(output.stderr).text(), output.exited]);
      if (exit) throw new Error(error);
      if (silent) mutedClip = new Uint8Array(bytes); else longClip = new Uint8Array(bytes);
    }
  });

  function stubDownload(handle: (url: string) => Response) {
    const stub = spyOn(globalThis, 'fetch').mockImplementation((async (input: Parameters<typeof fetch>[0]) => handle(String(input))) as typeof fetch);
    cleanups.push(() => stub.mockRestore());
    return stub;
  }

  test('同一范围抽帧并提取真实PCM音轨，语音时间点映射回视频后交给模型', async () => {
    let audioRead = false;
    const f = fixture(undefined, { transcribe: async (path) => {
      const wav = Buffer.from(await Bun.file(path).arrayBuffer());
      expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
      expect(wav.toString('ascii', 8, 12)).toBe('WAVE');
      expect(wav.readUInt16LE(22)).toBe(1);
      expect(wav.readUInt32LE(24)).toBe(16000);
      expect(wav.readUInt16LE(34)).toBe(16);
      audioRead = true;
      return { status: 'completed', language: 'fr', model: 'test-ASR', segments: [{ startSeconds: 0.25, endSeconds: 1.25, text: 'Les paroles originales.' }] };
    } });
    const fetch = stubDownload((url) => { expect(url).toBe(sourceUrl); return new Response(clip); });
    expect(fetch).not.toHaveBeenCalled();
    const media = new ChatMedia(f.store, f.dir, undefined, f.transcriber);
    const runtime = { groupId: 1, store: f.store, media, config: { timezone: 'Asia/Shanghai' }, codex: null } as unknown as ToolRuntime;
    const tool = buildChatTools(runtime).find((t) => t.name === 'view_video')!;
    const result = await tool.handler({ message_id: '101', start_seconds: 0.5, end_seconds: 2.5, frame_count: 2 }, { runtime });
    expect(result.content.filter((c) => c.type === 'image')).toHaveLength(2);
    const text = result.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
    expect(audioRead).toBe(true);
    expect(text).toContain('音轨已做本地语音转写');
    const transcript = JSON.parse((result.content[1] as { text: string }).text);
    expect(transcript).toMatchObject({ source: 'audio_transcript', language: 'fr', segments: [{ startSeconds: 0.75, endSeconds: 1.75, text: 'Les paroles originales.' }] });
    expect(text).toContain('@ 1.000 秒');
    expect(text).toContain('@ 2.000 秒');
    for (const frame of result.content) if (frame.type === 'image') {
      const data = Buffer.from(frame.data, 'base64');
      expect(data[0]).toBe(0xff); expect(data[1]).toBe(0xd8); expect(data.length).toBeLessThanOrEqual(80 * 1024);
    }
    expect(readdirSync(join(f.dir, 'video-tmp'))).toEqual([]);
  });

  test('只看画面和无音轨都不调用ASR，未识别到语音不冒充无声', async () => {
    let calls = 0;
    const f = fixture(undefined, { transcribe: async () => { calls++; return { status: 'no_speech', language: 'en', segments: [] }; } });
    const fetch = stubDownload(() => new Response(clip));
    const skipped = await f.video.loadForModel(1, { messageId: '101', frameCount: 1, transcribeAudio: false });
    expect(skipped.transcription.status).toBe('skipped'); expect(calls).toBe(0);
    const noSpeech = await f.video.loadForModel(1, { messageId: '101', frameCount: 1 });
    expect(noSpeech.hasAudio).toBe(true); expect(noSpeech.transcription.status).toBe('no_speech'); expect(calls).toBe(1);
    fetch.mockRestore(); stubDownload(() => new Response(mutedClip));
    const noAudio = await f.video.loadForModel(1, { messageId: '101', frameCount: 1 });
    expect(noAudio.hasAudio).toBe(false); expect(noAudio.transcription.status).toBe('no_audio'); expect(calls).toBe(1);
  });

  test('转写失败仍交付画面和明确失败状态，回收音频文件', async () => {
    const f = fixture(undefined, { transcribe: async () => { throw new Error('ASR process failed'); } });
    stubDownload(() => new Response(clip));
    const result = await f.video.loadForModel(1, { messageId: '101', frameCount: 1 });
    expect(result.frames).toHaveLength(1);
    expect(result.transcription).toMatchObject({ status: 'failed', error: 'ASR process failed', segments: [] });
    expect(readdirSync(join(f.dir, 'video-tmp'))).toEqual([]);
  });

  test('关闭聊天轮次可中止音轨作业，退出后回收WAV', async () => {
    const controller = new AbortController();
    const f = fixture(undefined, { transcribe: async (_path, signal) => {
      queueMicrotask(() => controller.abort());
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }));
    } });
    stubDownload(() => new Response(clip));
    await expect(f.video.loadForModel(1, { messageId: '101', frameCount: 1 }, controller.signal)).rejects.toThrow();
    expect(readdirSync(join(f.dir, 'video-tmp'))).toEqual([]);
  });

  test('含转写的长视频每次最多180秒，画面与音轨使用同一范围并提示续读', async () => {
    const f = fixture(); stubDownload(() => new Response(longClip));
    const result = await f.video.loadForModel(1, { messageId: '101', frameCount: 1 });
    expect(result.durationSeconds).toBeGreaterThan(180);
    expect(result.window).toEqual({ startSeconds: 0, endSeconds: 180, hasMore: true });
    expect(result.frames[0].seconds).toBe(90);
    expect(result.transcription.status).toBe('completed');
  });

  test('过期链接经本群get_msg刷新，只下载相同文件', async () => {
    const calls: unknown[] = [];
    const f = fixture({ callAction: async (action: string, params: unknown) => {
      calls.push({ action, params }); return { group_id: 1, message: [{ type: 'video', data: { file: 'clip.mp4', url: refreshedUrl } }] };
    } } as unknown as NapCatActionClient);
    const fetch = stubDownload((url) => url === sourceUrl ? new Response('expired', { status: 400 }) : new Response(clip));
    const result = await f.video.loadForModel(1, { messageId: '101', frameCount: 1 });
    expect(result.frames).toHaveLength(1);
    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([sourceUrl, refreshedUrl]);
    expect(calls).toEqual([{ action: 'get_msg', params: { message_id: '101' } }]);
  });

  test('刷新返回其他群时拒绝，公网重定向不能转向私网', async () => {
    const f = fixture({ callAction: async () => ({ group_id: 2, message: [{ type: 'video', data: { file: 'clip.mp4', url: refreshedUrl } }] }) } as unknown as NapCatActionClient);
    const fetch = stubDownload(() => new Response('expired', { status: 400 }));
    await expect(f.video.loadForModel(1, { messageId: '101' })).rejects.toThrow('本群');
    expect(fetch).toHaveBeenCalledTimes(1);
    fetch.mockRestore();
    const plain = fixture();
    const redirect = stubDownload(() => new Response(null, { status: 302, headers: { location: 'https://127.0.0.1/private' } }));
    await expect(plain.video.loadForModel(1, { messageId: '101' })).rejects.toThrow('内网');
    expect(redirect).toHaveBeenCalledTimes(1);
  });

  test('转发内视频的过期链接从已核对群号的根消息刷新', async () => {
    const calls: string[] = [];
    const f = fixture({ callAction: async (action: string) => {
      calls.push(action);
      return action === 'get_msg'
        ? { group_id: 1, message: [{ type: 'forward', data: { id: 'root' } }] }
        : { messages: [{ type: 'node', data: { content: [], message: [{ type: 'video', data: { file: 'forward.mp4', url: refreshedUrl } }] } }] };
    } } as unknown as NapCatActionClient);
    const ref = registerVideo(f.store, 1, '101', { file: 'forward.mp4', url: sourceUrl });
    stubDownload((url) => url === sourceUrl ? new Response('expired', { status: 400 }) : new Response(clip));
    const video = await f.video.loadForModel(1, { videoRef: ref, frameCount: 1 });
    expect(video.frames).toHaveLength(1);
    expect(calls).toEqual(['get_msg', 'get_forward_msg']);
  });

  test('历史视频引用沿多层reply追溯转发根，重复引用及环只读一次，仍核对完整文件标识', async () => {
    const calls: Array<{ action: string; params: Record<string, unknown> }> = [];
    const f = fixture({ callAction: async (action: string, params: Record<string, unknown>) => {
      calls.push({ action, params });
      if (action === 'get_forward_msg') return { messages: [{ type: 'node', data: { content: [
        { type: 'reply', data: { id: '101' } },
        { type: 'video', data: { file: 'other.mp4', url: 'https://1.1.1.1/wrong.mp4' } },
        { type: 'video', data: { file: 'quoted.mp4', url: 'C:\\missing.mp4' } },
        { type: 'video', data: { file: 'quoted.mp4', url: refreshedUrl } },
      ] } }] };
      const message = params.message_id === '101'
        ? [{ type: 'reply', data: { id: '202' } }, { type: 'reply', data: { id: '202' } }]
        : params.message_id === '202' ? '[CQ:reply,id=303]看看视频'
        : [{ type: 'forward', data: { id: 'original-forward' } }];
      return { group_id: '1', message };
    } } as unknown as NapCatActionClient);
    // 兼容旧版把引用视频登记到提问消息号的持久引用。
    const ref = registerVideo(f.store, 1, '101', { file: 'quoted.mp4', url: sourceUrl });
    const fetch = stubDownload((url) => url === sourceUrl ? new Response('expired', { status: 400 }) : new Response(clip));
    const result = await f.video.loadForModel(1, { videoRef: ref, frameCount: 1, transcribeAudio: false });
    expect(result.frames).toHaveLength(1);
    expect(calls).toEqual([
      { action: 'get_msg', params: { message_id: '101' } },
      { action: 'get_msg', params: { message_id: '202' } },
      { action: 'get_msg', params: { message_id: '303' } },
      { action: 'get_forward_msg', params: { id: 'original-forward' } },
    ]);
    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([sourceUrl, refreshedUrl]);
  });

  test('引用链返回外群时停止，不展开外群转发或下载视频', async () => {
    const calls: string[] = [];
    const f = fixture({ callAction: async (action: string, params: Record<string, unknown>) => {
      calls.push(`${action}:${params.message_id}`);
      return params.message_id === '101'
        ? { group_id: 1, message: [{ type: 'reply', data: { id: '202' } }] }
        : { group_id: 2, message: [{ type: 'forward', data: { id: 'foreign' } }] };
    } } as unknown as NapCatActionClient);
    const fetch = stubDownload(() => new Response('expired', { status: 400 }));
    await expect(f.video.loadForModel(1, { messageId: '101' })).rejects.toThrow('引用消息不属于本群');
    expect(calls).toEqual(['get_msg:101', 'get_msg:202']);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test('引用环与取消有界退出，缺HTTP地址不擅自判断视频过期', async () => {
    const calls: string[] = [];
    const controller = new AbortController();
    let cancel = false;
    const f = fixture({ callAction: async (_action: string, params: Record<string, unknown>) => {
      calls.push(String(params.message_id));
      if (cancel) controller.abort();
      return { group_id: 1, message: [{ type: 'reply', data: { id: params.message_id === '101' ? '202' : '101' } }] };
    } } as unknown as NapCatActionClient);
    stubDownload(() => new Response('expired', { status: 400 }));
    await expect(f.video.loadForModel(1, { messageId: '101' })).rejects.toThrow('不能据此判断已撤回或过期');
    expect(calls).toEqual(['101', '202']);
    calls.length = 0; cancel = true;
    await expect(f.video.loadForModel(1, { messageId: '101' }, controller.signal)).rejects.toThrow();
    expect(calls).toEqual(['101']);
    expect(readdirSync(join(f.dir, 'video-tmp'))).toEqual([]);
  });

  test('超大下载和无效视频拒绝，失败后清理临时文件', async () => {
    const f = fixture();
    const fetch = stubDownload(() => new Response('too big', { headers: { 'content-length': String(51 * 1024 ** 2) } }));
    await expect(f.video.loadForModel(1, { messageId: '101' })).rejects.toThrow('50 MiB');
    fetch.mockRestore();
    stubDownload(() => new Response('not a video'));
    await expect(f.video.loadForModel(1, { messageId: '101' })).rejects.toThrow('视频解析失败');
    expect(readdirSync(join(f.dir, 'video-tmp'))).toEqual([]);
  });
});


describe('NapCat NTV2COMPAT视频主文件兼容', () => {
  const field = (number: number, value: string | Buffer | number) => {
    // 此固定回归样本的tag/长度/数值均小于128。
    const data = typeof value === 'string' ? Buffer.from(value) : value;
    return typeof data === 'number' ? Buffer.from([number * 8, data])
      : Buffer.concat([Buffer.from([number * 8 + 2, data.length]), data]);
  };
  const mainId = Buffer.from([0x20, 0x87, 0x0b]).toString('base64url'); // FileId.appid=1415
  const thumbId = Buffer.from([0x20, 0x87, 0x0b, 0x50, 0x01]).toString('base64url');
  const entry = (id = mainId, subtype = 0) => Buffer.concat([field(1, 1), field(2, subtype), field(3, id), field(4, 2)]);
  const wrap = (data: Buffer) => `NTV2COMPAT.${data.toString('base64url')}`;
  const handle = wrap(Buffer.concat([field(1, entry()), field(1, entry(thumbId, 100))]));

  test('提取兼容封装的主视频ID，不把封装或缩略图作为FileId', () => {
    expect(normalizeNapCatVideoHandle(handle)).toEqual({ fileUUID: mainId, storeId: 1, subType: 0 });
    expect(normalizeNapCatVideoHandle(mainId)).toEqual({ fileUUID: mainId, storeId: 1, subType: 0 });
    for (const invalid of ['NTV2COMPAT.', 'NTV2COMPAT.*', 'NTV2COMPAT.A', wrap(field(2, entry(thumbId, 100))),
      wrap(field(1, entry(thumbId, 100))), wrap(Buffer.concat([field(1, entry()), field(1, entry())])),
      wrap(field(1, Buffer.concat([entry(), field(3, thumbId)]))), wrap(Buffer.from([10, 50, 1])),
      wrap(Buffer.from([15])), wrap(field(1, entry('bad:id')))]) {
      expect(() => normalizeNapCatVideoHandle(invalid)).toThrow('NTV2COMPAT');
    }
  });

  test('QQ隔离环境返回跨realm Buffer/Uint8Array时仍识别主文件', () => {
    const foreignBuffer = { from: (text: string, encoding: BufferEncoding) => runInNewContext('Uint8Array.from(bytes)', { bytes: Buffer.from(text, encoding) }) };
    const result = new Function('Buffer', 'handle', `return (${normalizeNapCatVideoHandle.toString()})(handle);`)(foreignBuffer, handle);
    expect(result).toEqual({ fileUUID: mainId, storeId: 1, subType: 0 });
  });

  test('本机NapCat方法片段补丁只向下载操作传内层ID，保留普通视频路由并可幂等应用', async () => {
    const original = readFileSync(join(import.meta.dir, 'fixtures/napcat-video-method.mjs'), 'utf8');
    const patched = patchNapCatVideoCompat(original);
    expect(patchNapCatVideoCompat(patched)).toBe(patched);
    expect(patchNapCatVideoCompat(patched.replace('main-video fix v3', 'main-video fix v1'))).toBe(patched);
    expect(patchNapCatVideoCompat(patched.replace('main-video fix v3', 'main-video fix v2'))).toBe(patched);
    expect(patched).toContain('msg.parentMsgPeer?.peerUid || msg.peerUid');
    expect(() => patchNapCatVideoCompat(original.replace('const appid =', 'let appid ='))).toThrow('Unsupported');
    const decoded: string[] = [], downloads: Array<{ group: string | number; node: unknown }> = [];
    let appid = 1415;
    class Proto {
      decode(bytes: Buffer) { decoded.push(bytes.toString('base64url')); return { appid }; }
    }
    const Api = new Function('NapProtoMsg', 'FileId', `${patched}; return NTQQFileApi;`)(Proto, {});
    const api = new Api();
    api.core = { apis: { PacketApi: { packetStatus: true, pkt: { operation: {
      GetGroupVideoUrl: async (group: string | number, node: unknown) => { downloads.push({ group, node }); return 'https://example.com/main.mp4'; },
      GetVideoUrl: async (group: string | number, node: unknown) => { downloads.push({ group, node }); return 'https://example.com/direct.mp4'; },
    } } } } };
    api.context = { logger: { logError: () => undefined } };
    expect(await api.getVideoUrlPacket('1093265613', handle)).toBe('https://example.com/main.mp4');
    expect(decoded).toEqual([mainId]);
    expect(downloads).toEqual([{ group: 1093265613, node: { fileUuid: mainId, storeId: 1, uploadTime: 0, ttl: 0, subType: 0 } }]);
    appid = 1406;
    expect(await api.getVideoUrlPacket('self-uid', mainId)).toBe('https://example.com/direct.mp4');
    const before = downloads.length;
    await expect(api.getVideoUrlPacket('1093265613', wrap(field(2, entry(thumbId, 100))))).rejects.toThrow('主视频');
    expect(downloads).toHaveLength(before);
  });
});
