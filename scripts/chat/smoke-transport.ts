/** Actual inline-image ACP transport through the existing broker. No QQ tools or messages. */
import { mkdtempSync, writeFileSync } from 'fs';
import { resolve, join } from 'path';
import { randomUUID } from 'crypto';
import { loadCodexModel } from '../../src/chat/CodexClient';
import { AcpClient } from '../../src/chat/acp/AcpClient';
import { advertisedModel, thinkingSetting } from '../../src/chat/acp/ModelConfig';
import { LocalWorkerClient } from '../../src/chat/harness/LocalWorkerClient';
import { loadHarnessConfig } from '../../src/chat/harness/HarnessConfig';
import { transportImage } from './fixtures/transport-image';
if (!process.argv.includes('--live')) throw new Error('Use --live for an actual synthetic-image model call');
const directory = mkdtempSync(resolve('tmp/transport-smoke-'));
const imageMiB = Number(process.argv.find((arg) => arg.startsWith('--image-mib='))?.slice('--image-mib='.length) ?? 0);
if (!Number.isFinite(imageMiB) || imageMiB < 0 || imageMiB > 10) throw new Error('--image-mib must be between 0 and 10');
const bytes = transportImage(512, Math.ceil(imageMiB * 1024 ** 2)); writeFileSync(join(directory, 'input.png'), bytes);
if (bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error('Expected existing synthetic PNG');
const data = bytes.toString('base64'); if (data.length <= 1024 ** 2) throw new Error('Fixture must cross the old input-frame limit');
const config = loadHarnessConfig(resolve('data/chat'));
const provider = new LocalWorkerClient(config); await provider.probe();
const engine = process.argv.includes('--codex') ? 'codex' as const : 'swe' as const;
const requested = engine === 'codex' ? loadCodexModel() : config.model;
const previous = process.argv.includes('--cached-swe') ? JSON.parse(await Bun.file('tmp/harness-smoke-IE5eUW/report.json').text()).task : null;
const spec = { groupId: previous?.groupId || 881099, taskId: previous?.id || randomUUID(), runId: randomUUID(), timeoutMs: 90000, engine, role: 'review' as const };
const client = new AcpClient({ command: ['synthetic-vision-transport'], spawn: () => provider.spawn(spec,
  'Describe the supplied synthetic image. No QQ tools are available. Return only JSON with main_color and shape as lowercase English words. Do not call tools or change files.'),
  onPermission: () => ({ allow: false, reason: 'No host tools for transport smoke' }) });
let session = '', answer = '';
const timer = setTimeout(() => client.stop(), 90000);
try {
  await client.start(); const info = await client.newSession('/workspace', []); session = info.sessionId;
  const model = advertisedModel(info.configOptions, requested, 'medium'); if (model) await client.setConfigOption(session, 'model', model);
  const setting = thinkingSetting(client.getConfigOptions(session), requested, 'medium'); if (setting && setting.current !== setting.value) await client.setConfigOption(session, setting.id, setting.value);
  const count = process.argv.includes('--three-images') ? 3 : 1;
  const reason = await client.prompt(session, [{ type: 'text', text: 'Identify the dominant foreground color and the single foreground shape in the image(s). All supplied images are identical.' },
    ...Array.from({ length: count }, () => ({ type: 'image' as const, data, mimeType: 'image/png' }))], (update) => { if (update.sessionUpdate === 'agent_message_chunk') {
      const block = update.content as { type?: string; text?: string }; if (block?.type === 'text') answer += block.text || '';
    } }, 91000);
  const value = JSON.parse(answer.trim());
  if (reason !== 'end_turn' || value.main_color !== 'blue' || value.shape !== 'circle') throw new Error('Real image transport did not produce the expected observation');
  writeFileSync(join(directory, 'report.json'), JSON.stringify({ passed: true, model: requested, imageBytes: bytes.length, base64Characters: data.length,
    imageCount: count, engine, workerFrameCharacters: 65536, observation: value, realQqMessages: 0 }, null, 2));
  console.log(JSON.stringify({ passed: true, imageBytes: bytes.length, base64Characters: data.length, report: join(directory, 'report.json') }));
} finally { clearTimeout(timer); client.stop(); await provider.cleanup(spec).catch(() => undefined); await provider.purge(spec).catch(() => undefined); }
