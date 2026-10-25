/** Explicit synthetic public-deployment check. Uses no group data, model or QQ transport. */
import { createHash, randomUUID } from 'crypto';
import { mkdirSync, writeFileSync, unlinkSync } from 'fs';
import { resolve, join } from 'path';
import { PreviewBroker } from '../../src/chat/harness/PreviewBroker';
import { fetchPublicPreview } from '../../src/chat/harness/PreviewNetwork';
if (!process.argv.includes('--live')) throw new Error('使用 --live 显式验收临时公网链接；只发布脚本内的合成数据');
const root = resolve('data/chat'); const artifacts = join(root, 'artifacts'); mkdirSync(artifacts, { recursive: true });
const preview = new PreviewBroker(root);
const source = [{ path: 'index.html', text: '<!doctype html><title>Isolated harness preview</title><link rel="stylesheet" href="assets/app.css"><button id="counter">0</button><script src="assets/app.js"></script>' },
  { path: 'assets/app.js', text: 'document.querySelector("button").onclick=e=>e.target.textContent=Number(e.target.textContent)+1' },
  { path: 'assets/app.css', text: 'body{font:24px sans-serif;padding:40px}button{font:inherit}' }];
const files = source.map((file) => {
  const id = randomUUID(); const bytes = Buffer.from(file.text); writeFileSync(join(artifacts, id), bytes, { flag: 'wx' });
  return { id, path: file.path, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
});
const request = { id: randomUUID(), taskId: randomUUID(), groupId: 881003, expiresAt: Date.now() + 120_000, entry: 'index.html', files };
const report: Record<string, unknown> = { request, startedAt: new Date().toISOString() };
try {
  const result = await preview.publish(request); report.result = result;
  if (result.state !== 'active' || !result.url) throw new Error('no active public URL');
  console.log(JSON.stringify({ publicUrl: result.url, expiresAt: result.expiresAt }));
  for (const file of source) {
    const response = await fetchPublicPreview(`${result.url}/${file.path}`, 15_000);
    if (!response.ok || await response.text() !== file.text) throw new Error('public bytes mismatch: ' + file.path);
  }
  for (const route of ['/probe', '/api/health', '/codex/status', '/.env']) if ((await fetchPublicPreview(result.url + route)).status !== 404) throw new Error('control plane exposed');
  report.publicBytesVerified = true; report.controlRoutesAbsent = true;
  const repeated = await preview.publish(request); if (repeated.url !== result.url) throw new Error('non-idempotent publish');
  preview.revoke(request.id);
  if (preview.status(request.id).state !== 'gone') throw new Error('revoke failed');
  report.revoked = true; console.log('公网字节、静态资源、控制面隔离、重试与撤销验收通过');
} catch (error) { report.error = String(error); throw error; }
finally {
  preview.stop(); for (const f of files) unlinkSync(join(artifacts, f.id));
  mkdirSync('tmp', { recursive: true }); writeFileSync(resolve(`tmp/preview-smoke-${request.id}.json`), JSON.stringify(report, null, 2));
}
