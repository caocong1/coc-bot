/** Real upload + isolated result-page read. No QQ connection or production DB writes. */
import { mkdtempSync, mkdirSync, writeFileSync } from 'fs';
import { resolve, join } from 'path';
import { prepareImageForModel } from '../../src/chat/ChatImage';
import { reverseImageSearch } from '../../src/chat/ChatImageSearch';
import { configuredAgentProxy } from '../../src/chat/ProxyUtil';
import { loadHarnessConfig } from '../../src/chat/harness/HarnessConfig';
import { LocalWorkerClient } from '../../src/chat/harness/LocalWorkerClient';
import { transportImage } from './fixtures/transport-image';

if (!Bun.argv.includes('--live')) throw new Error('Use --live for an actual third-party image upload and isolated browser read.');
const source = Bun.argv.find(arg => arg.startsWith('--image='))?.slice('--image='.length);
const file = source ? Bun.file(resolve(source)) : null;
if (file && file.size > 30 * 1024 ** 2) throw new Error('Source exceeds 30 MiB');
const input = file ? new Uint8Array(await file.arrayBuffer()) : transportImage(128);
const image = await prepareImageForModel({ data: input, mimeType: 'image/png', ext: 'png' }, { mode: 'overview', stripMetadata: true });
const provider = new LocalWorkerClient(loadHarnessConfig(resolve(process.env.CHAT_DATA_DIR || 'data/chat')));
mkdirSync('tmp', { recursive: true });
const directory = mkdtempSync(resolve('tmp/image-search-smoke-'));
const started = Date.now();
const result = await reverseImageSearch('img-00000001', image, (url, signal) => provider.fetchPublicPage(url, signal), { proxy: configuredAgentProxy() });
const report = { timestamp: new Date().toISOString(), elapsedMs: Date.now() - started, realQqMessages: 0,
  isolation: 'WSL2/bwrap result-page browser', input: { source: source ? 'operator-supplied local image' : 'original blue-circle fixture' }, result };
writeFileSync(join(directory, 'report.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify({ status: result.status, reason: result.reason, candidates: result.page?.images?.length ?? 0,
  realQqMessages: 0, report: join(directory, 'report.json') }));
if (result.status !== 'candidate_page') process.exitCode = 1;
