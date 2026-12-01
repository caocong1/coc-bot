/** Actual isolated Codex consultation/image, with no QQ transport. */
import { mkdtempSync, mkdirSync, writeFileSync } from 'fs';
import { resolve, join } from 'path';
import { loadCodexModel } from '../../src/chat/CodexClient';
import { loadBrokerConfig, startLocalWorkerBroker, readBrokerToken } from '../../src/chat/harness/LocalWorkerBroker';
import { transportImage } from './fixtures/transport-image';
import { prepareImageForModel, modelImageContent } from '../../src/chat/ChatImage';
if (!process.argv.includes('--live')) throw new Error('Use --live for an actual Codex call.');
mkdirSync('tmp', { recursive: true }); const directory = mkdtempSync(resolve('tmp/expert-smoke-'));
const external = process.argv.includes('--broker');
const config = { ...loadBrokerConfig(external ? resolve('data/chat') : directory), ...(external ? {} : { port: 0 }) };
const broker = external ? { server: { port: config.port }, stop() {} } : startLocalWorkerBroker(config);
const image = process.argv.includes('--image');
const vision = process.argv.includes('--vision');
if (image && vision) throw new Error('Use either --image generation or --vision understanding.');
try {
  const visualInput = vision ? modelImageContent(await prepareImageForModel({ data: transportImage(256), mimeType: 'image/png', ext: 'png' }), 'Controlled test attachment') : [];
  const response = await fetch(`http://127.0.0.1:${broker.server.port}/codex/run`, { method: 'POST', headers: {
    authorization: `Bearer ${readBrokerToken(config.tokenFile)}`, 'content-type': 'application/json' },
    body: JSON.stringify({ groupId: 881041, kind: image ? 'image' : 'think', model: loadCodexModel(), effort: 'medium', timeoutMs: 240000,
      prompt: image ? 'Use image_generation to create one simple blue circular icon on a plain white background, with no text. Save the actual generated PNG to output/generated.png.'
        : vision ? 'Inspect the actual attached image. Return only a JSON object with color and shape, each a lowercase English word for the main colored object. Do not use tools.'
        : 'Compute 17*19. Answer the integer only. Do not use files or tools unless needed.', ...(visualInput.length ? { visualInput } : {}) }), signal: AbortSignal.timeout(245000) });
  const result = await response.json() as any; if (!response.ok) throw new Error(result.error || 'Isolated expert failed');
  let bytes = 0;
  if (image) { const png = Buffer.from(result.image || '', 'base64'); if (png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error('No actual generated PNG');
    writeFileSync(join(directory, 'generated.png'), png); bytes = png.length;
  } else if (vision) {
    const answer = JSON.parse(result.messages.join('').trim());
    if (answer.color !== 'blue' || answer.shape !== 'circle') throw new Error('Expert actual-image result mismatch');
  } else if (!result.messages.join('').includes('323')) throw new Error('Expert arithmetic result mismatch');
  const kind = image ? 'image' : vision ? 'vision' : 'think';
  writeFileSync(join(directory, 'report.json'), JSON.stringify({ kind, threadId: result.threadId, messages: result.messages, bytes,
    actualImageBlocks: visualInput.filter((block) => block.type === 'image').length, isolation: 'WSL2/bwrap', realQqMessages: 0 }, null, 2));
  console.log(JSON.stringify({ passed: true, kind, bytes, report: join(directory, 'report.json') }));
} finally { broker.stop(); }
