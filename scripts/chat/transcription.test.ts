import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ChatTranscription } from '../../src/chat/ChatTranscription';

const cleanup: Array<() => void> = [];
afterEach(() => { for (const run of cleanup.splice(0).reverse()) run(); });
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'coc-asr-'));
  const previous = Object.fromEntries(['CHAT_ASR_PYTHON', 'CHAT_ASR_MODEL_DIR', 'CHAT_ASR_DEVICE', 'CHAT_VIDEO_ASR'].map((key) => [key, process.env[key]]));
  cleanup.push(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } rmSync(dir, { recursive: true, force: true }); });
  mkdirSync(join(dir, 'model'));
  const python = join(dir, 'test-python'); writeFileSync(python, 'stub'); writeFileSync(join(dir, 'model', 'model.bin'), 'stub');
  process.env.CHAT_ASR_PYTHON = python; process.env.CHAT_ASR_MODEL_DIR = join(dir, 'model'); process.env.CHAT_ASR_DEVICE = 'cpu'; process.env.CHAT_VIDEO_ASR = 'local';
  return { dir, service: new ChatTranscription(dir) };
}
const transcript = { durationSeconds: 2, language: 'fr', segments: [{ startSeconds: 0.2, endSeconds: 1.7, text: 'Bonjour.' }] };
function fakeProcess(value: unknown, code = 0) {
  let written = '';
  let killed = false;
  return { stdin: { write(data: string) { written += data; }, end() {} }, stdout: new Response(JSON.stringify(value)).body!, stderr: new Response('').body!,
    exited: Promise.resolve(code), kill() { killed = true; }, input: () => JSON.parse(written), killed: () => killed };
}

describe('本地音轨转写边界', () => {
  test('离线进程只接收音轨与模型路径，不继承云凭据、代理或个人模型配置', async () => {
    const f = fixture(); const child = fakeProcess(transcript); let options: { env: Record<string, string> } | undefined;
    const spawn = spyOn(Bun, 'spawn').mockImplementation(((_command: unknown, config: unknown) => { options = config as typeof options; return child; }) as unknown as typeof Bun.spawn);
    cleanup.push(() => spawn.mockRestore());
    const result = await f.service.transcribe('/owned/audio.wav', AbortSignal.timeout(1000));
    expect(result).toMatchObject({ status: 'completed', language: 'fr', segments: transcript.segments });
    expect(child.input()).toMatchObject({ audio_path: '/owned/audio.wav', device: 'cpu' });
    expect(options!.env.HF_HUB_OFFLINE).toBe('1');
    for (const key of ['DASHSCOPE_API_KEY', 'WINDSURF_API_KEY', 'ADMIN_SECRET', 'OPENAI_API_KEY', 'HTTP_PROXY', 'HTTPS_PROXY']) expect(options!.env[key]).toBeUndefined();
    expect(child.killed()).toBe(true);
  });

  test('关闭和缺少模型均不启动进程，空转写明确为未识别到语音', async () => {
    const f = fixture(); const spawn = spyOn(Bun, 'spawn').mockImplementation((() => fakeProcess({ ...transcript, segments: [] })) as unknown as typeof Bun.spawn);
    cleanup.push(() => spawn.mockRestore());
    process.env.CHAT_VIDEO_ASR = 'off'; expect((await f.service.transcribe('unused', AbortSignal.timeout(1000))).status).toBe('disabled');
    process.env.CHAT_VIDEO_ASR = 'local'; process.env.CHAT_ASR_MODEL_DIR = join(f.dir, 'missing');
    expect((await f.service.transcribe('unused', AbortSignal.timeout(1000))).status).toBe('unavailable');
    expect(spawn).not.toHaveBeenCalled();
    process.env.CHAT_ASR_MODEL_DIR = join(f.dir, 'model');
    expect((await f.service.transcribe('/owned/audio.wav', AbortSignal.timeout(1000))).status).toBe('no_speech');
  });

  test('无效时间点、超长文字和非零退出不能当作转写成功', async () => {
    const f = fixture();
    for (const bad of [
      { ...transcript, segments: [{ startSeconds: -1, endSeconds: 1, text: 'bad' }] },
      { ...transcript, segments: [{ startSeconds: 0, endSeconds: 3, text: 'bad' }] },
      { ...transcript, segments: [{ startSeconds: 0, endSeconds: 1, text: 'x'.repeat(12001) }] },
    ]) {
      const spawn = spyOn(Bun, 'spawn').mockImplementation((() => fakeProcess(bad)) as unknown as typeof Bun.spawn);
      try { await expect(f.service.transcribe('/owned/audio.wav', AbortSignal.timeout(1000))).rejects.toThrow(); } finally { spawn.mockRestore(); }
    }
    const spawn = spyOn(Bun, 'spawn').mockImplementation((() => fakeProcess({ error: 'model failed' }, 1)) as unknown as typeof Bun.spawn);
    cleanup.push(() => spawn.mockRestore());
    await expect(f.service.transcribe('/owned/audio.wav', AbortSignal.timeout(1000))).rejects.toThrow('model failed');
  });

  test('取消排队的转写不会启动第二个进程，也不打断已运行的作业', async () => {
    const f = fixture(); let finish!: (code: number) => void;
    const child = { ...fakeProcess(transcript), exited: new Promise<number>((resolve) => { finish = resolve; }) };
    const spawn = spyOn(Bun, 'spawn').mockImplementation((() => child) as unknown as typeof Bun.spawn); cleanup.push(() => spawn.mockRestore());
    const active = f.service.transcribe('/owned/first.wav', AbortSignal.timeout(2000));
    await Bun.sleep(5);
    const controller = new AbortController(); const waiting = f.service.transcribe('/owned/second.wav', controller.signal);
    controller.abort();
    await expect(waiting).rejects.toThrow(); expect(spawn).toHaveBeenCalledTimes(1); expect(child.killed()).toBe(false);
    finish(0); await active; await Bun.sleep(5); expect(spawn).toHaveBeenCalledTimes(1);
  });

  test('运行中取消先等待解码进程退出，再允许上层回收WAV', async () => {
    const f = fixture(); let finish!: (code: number) => void; let exited = false;
    const child = { ...fakeProcess(transcript), exited: new Promise<number>((resolve) => { finish = resolve; }),
      kill() { setTimeout(() => { exited = true; finish(-15); }, 10); } };
    const spawn = spyOn(Bun, 'spawn').mockImplementation((() => child) as unknown as typeof Bun.spawn); cleanup.push(() => spawn.mockRestore());
    const controller = new AbortController();
    const active = f.service.transcribe('/owned/audio.wav', controller.signal);
    await Bun.sleep(5); controller.abort();
    await expect(active).rejects.toThrow(); expect(exited).toBe(true);
  });
});
