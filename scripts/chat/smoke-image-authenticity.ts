/** Local tool integration smoke. Does not start the bot, touch its DB, or send QQ messages. */
import { createHash } from 'crypto';
import { mkdirSync } from 'fs';
import { join, resolve } from 'path';
import sharp from 'sharp';
import { ChatMedia, toFileUri } from '../../src/chat/ChatMedia';
import { buildChatTools, type ToolRuntime } from '../../src/chat/ChatTools';
import type { ChatStore } from '../../src/chat/ChatStore';

const dataDir = resolve(process.env.CHAT_DATA_DIR || 'data/chat');
const output = join(dataDir, 'image-authenticity', 'smoke'); mkdirSync(output, { recursive: true });
const fileArg = process.argv.slice(2).find(x => x.startsWith('--image='))?.slice(8);
const domain = process.argv.slice(2).find(x => x.startsWith('--domain='))?.slice(9) ?? 'general';
if (domain !== 'general' && domain !== 'anime') throw new Error('Use --domain=general|anime');
const path = fileArg ? resolve(fileArg) : join(output, 'code-drawn.png');
if (!fileArg) await Bun.write(path, await sharp(Buffer.from('<svg width="640" height="480"><rect width="640" height="480" fill="#eee"/><circle cx="320" cy="240" r="120" fill="#065ed2"/></svg>')).png().toBuffer());
const source = new Uint8Array(await Bun.file(path).arrayBuffer());
const ref = 'img-12345678';
const store = { getMedia: (value: string) => value === ref ? { groupId: 1, ref, url: toFileUri(path) } : undefined } as ChatStore;
const media = new ChatMedia(store, dataDir);
const runtime = { groupId: 1, store, media, config: { dataDir, timezone: 'Asia/Shanghai' }, codex: null } as ToolRuntime;
const tool = buildChatTools(runtime).find(x => x.name === 'inspect_image_authenticity')!;
const started = performance.now();
const result = await tool.handler({ image_ref: ref, domain }, { runtime });
const evidence = JSON.parse(result.content.find(x => x.type === 'text')!.text);
if (evidence.status !== 'completed') throw new Error(JSON.stringify(evidence));
if (evidence.input.sha256 !== createHash('sha256').update(source).digest('hex')) throw new Error('Source bytes mismatch');
let crossGroupRejected = false;
try { await media.inspectAuthenticity(2, ref); } catch { crossGroupRejected = true; }
if (!crossGroupRejected) throw new Error('Cross-group inspection was not rejected');
const report = { checkedAt: new Date().toISOString(), elapsedMs: Math.round(performance.now() - started),
  fixture: fileArg ? 'operator-supplied local file, label unknown' : 'code-drawn graphic, outside validated photo domain',
  evidence, crossGroupRejected, qqMessagesSent: 0, accuracyEvaluated: false };
await Bun.write(join(output, 'report.json'), JSON.stringify(report, null, 2));
await Bun.write(join(output, `report-${domain}-${evidence.input.sha256.slice(0, 12)}.json`), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
