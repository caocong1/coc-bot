/** 真实音频校验 + 真实 HTTP/OneBot 适配器；QQ 始终为本机记录替身。--live-tts 才请求百炼计费接口。 */
import { Database } from 'bun:sqlite';
import { mkdtempSync, mkdirSync } from 'fs';
import { resolve } from 'path';
import { ChatAudio } from '../../src/chat/ChatAudio';
import { ChatAudioStore } from '../../src/chat/ChatAudioStore';
import { loadChatAudioConfig } from '../../src/chat/ChatAudioConfig';
import { audioDraft } from '../../src/chat/ChatAudioTypes';
import { ChatStore } from '../../src/chat/ChatStore';
import { EgressGuard } from '../../src/chat/EgressGuard';
import { NapCatActionClient } from '../../src/adapters/napcat/NapCatActionClient';

mkdirSync('tmp', { recursive: true });
const directory = mkdtempSync(resolve('tmp/audio-smoke-'));
const db = new Database(':memory:');
const chat = new ChatStore(db);
const config = loadChatAudioConfig(resolve(process.env.CHAT_DATA_DIR || 'data/chat'));
config.directory = resolve(directory, 'audio');
const audio = new ChatAudio(new ChatAudioStore(db), config, new EgressGuard(chat, { maxPerMinute: 100, maxPerTurn: 10 }));
const sent: Array<{ type: string; name: string; bytes: number }> = [];
const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
  const body = await request.json() as { message: Array<{ type: string; data: { file: string; name: string } }> };
  if (new URL(request.url).pathname !== '/send_group_msg' || body.message.length !== 1) return new Response('Invalid request', { status: 400 });
  const segment = body.message[0]!;
  if (!segment.data.file.startsWith('base64://')) return new Response('Expected bytes', { status: 400 });
  sent.push({ type: segment.type, name: segment.data.name, bytes: Buffer.from(segment.data.file.slice(9), 'base64').length });
  return Response.json({ status: 'ok', retcode: 0, data: { message_id: 9000 + sent.length } });
} });
const napcat = new NapCatActionClient(`http://127.0.0.1:${server.port}`);
const assets: unknown[] = [];
const failures: string[] = [];
try {
  for (const sound of audio.searchSounds('')) {
    const asset = await audio.sound(1, sound.id);
    const { bytes } = await audio.read(1, asset.ref);
    for (const delivery of ['voice', 'file'] as const) {
      const id = await napcat.sendGroupAudio(1, { ref: asset.ref, name: asset.name, delivery, file: `base64://${Buffer.from(bytes).toString('base64')}` });
      if (!id) throw new Error('Synthetic OneBot send failed');
    }
    assets.push({ sound_id: sound.id, ...audioDraft(asset, 'voice'), sha256: asset.sha256 });
  }
  const ttsRequested = process.argv.includes('--tts');
  if (ttsRequested) {
    if (config.tts.provider !== 'local') throw new Error('此脚本的真实 TTS 验收只使用 local；请设置 CHAT_TTS_PROVIDER=local');
    for (const voice of config.tts.voices.slice(0, 2)) {
      try {
        console.log(`Generating offline ${voice.id}…`); const started = Date.now();
        const asset = await audio.synthesize(1, { text: '好，我知道了，等我一下。', voice: voice.id,
          instruction: '像和熟悉的朋友聊天，语气自然，带一点笑意，语速正常。' });
        const { bytes } = await audio.read(1, asset.ref);
        for (const delivery of ['voice', 'file'] as const) {
          const id = await napcat.sendGroupAudio(1, { ref: asset.ref, name: asset.name, delivery, file: `base64://${Buffer.from(bytes).toString('base64')}` });
          if (!id) throw new Error('Synthetic OneBot speech send failed');
        }
        assets.push({ ...audioDraft(asset, 'voice'), sha256: asset.sha256, localFile: asset.filePath, elapsedMs: Date.now() - started });
        console.log(JSON.stringify({ voice: voice.id, durationSeconds: asset.durationSeconds, elapsedMs: Date.now() - started }));
      } catch (error) { failures.push(`${voice.id}: ${error instanceof Error ? error.message : String(error)}`); }
    }
  }
  const report = { realQqMessages: 0, ttsRequested, ttsProvider: config.tts.provider,
    paidTtsApiRequests: 0, ttsModel: config.tts.model, assets, syntheticOneBotSends: sent, failures };
  const path = resolve(directory, 'report.json');
  await Bun.write(path, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ report: path, sounds: audio.searchSounds('').length, assets: assets.length,
    syntheticOneBotSends: sent.length, realQqMessages: 0, failures }, null, 2));
  if (failures.length) process.exitCode = 1;
} finally { server.stop(true); db.close(); }
