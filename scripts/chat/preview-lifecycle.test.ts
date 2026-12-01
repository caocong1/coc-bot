import { afterEach, expect, test } from 'bun:test';
import { linkSync, mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { resolve, join } from 'path';
import { randomUUID } from 'crypto';
import { connect } from 'tls';
import { createPreviewTls } from '../../src/chat/harness/PreviewTls';
import { startPreviewGateway } from '../../src/chat/harness/PreviewGateway';
import { startLocalWorkerBroker, loadBrokerConfig } from '../../src/chat/harness/LocalWorkerBroker';
import { loadHarnessConfig } from '../../src/chat/harness/HarnessConfig';
import { LocalWorkerClient } from '../../src/chat/harness/LocalWorkerClient';
import { PreviewBroker } from '../../src/chat/harness/PreviewBroker';
const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });
const directory = () => { const dir = mkdtempSync(join(tmpdir(), 'coc-preview-life-')); cleanup.push(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const waitFor = async (check: () => boolean) => { const end = Date.now() + 10000; while (!check()) { if (Date.now() > end) throw new Error('lifecycle timeout'); await Bun.sleep(10); } };

test('隧道租约 EOF 与期限分别终止实际子进程，不依赖 bot 定时器', async () => {
  const dir = directory(); const binary = join(dir, 'cloudflared.exe'); linkSync(process.execPath, binary);
  const script = join(dir, 'fixture.ts'); writeFileSync(script, 'import {writeFileSync} from "fs"; writeFileSync(process.argv[2],JSON.stringify({pid:process.pid,secret:process.env.COC_TEST_TUNNEL_SECRET??"absent"})); await Bun.sleep(60000);');
  for (const expiry of [false, true]) {
    const pidFile = join(dir, `${expiry}.pid`);
    // Windows cold startup/AV can exceed 800ms. Leave a startup window before testing the actual deadline.
    const proc = Bun.spawn([process.execPath, '--no-env-file', resolve('scripts/chat/preview-tunnel.ts'), binary, String(Date.now() + (expiry ? 5000 : 60_000)), '--no-env-file', script, pidFile], {
      stdin: 'pipe', stdout: 'ignore', stderr: 'pipe', env: { ...process.env, COC_TEST_TUNNEL_SECRET: 'synthetic-env-that-must-not-reach-the-tunnel' } });
    cleanup.push(() => { if (proc.exitCode === null) { proc.stdin.end(); proc.kill(); } });
    await waitFor(() => existsSync(pidFile)); const row = JSON.parse(readFileSync(pidFile, 'utf8')); const pid = Number(row.pid);
    expect(row.secret).toBe('absent');
    if (!expiry) proc.stdin.end();
    await waitFor(() => proc.exitCode !== null);
    expect(() => process.kill(pid, 0)).toThrow();
  }
}, 30_000);

(process.env.COC_LOCAL_SANDBOX_TESTS === '1' ? test : test.skip)('不同预览的本地证书/名称互不信任，明文端口或错误根证书不可替代', async () => {
  const dir = directory(); const a = await createPreviewTls(dir, randomUUID()); const b = await createPreviewTls(dir, randomUUID());
  cleanup.push(() => { a.cleanup(); b.cleanup(); });
  expect(existsSync(a.certPath.replace(/\.pem$/, '.key'))).toBe(false);
  const gateway = startPreviewGateway([{ path: 'index.html', bytes: Buffer.from('pinned') }], 'index.html', Date.now() + 60_000, Date.now, a.tls);
  cleanup.push(() => gateway.stop());
  const handshake = (ca: Uint8Array, servername: string) => new Promise<boolean>((done) => {
    const socket = connect({ host: '127.0.0.1', port: gateway.server.port!, ca: Buffer.from(ca), servername, rejectUnauthorized: true });
    socket.setTimeout(2000, () => { socket.destroy(); done(false); });
    socket.on('secureConnect', () => { const valid = socket.authorized; socket.destroy(); done(valid); });
    socket.on('error', () => { socket.destroy(); done(false); });
  });
  expect(await handshake(a.tls.cert, a.name)).toBe(true);
  expect(await handshake(b.tls.cert, a.name)).toBe(false);
  expect(await handshake(a.tls.cert, b.name)).toBe(false);
}, 20_000);

(process.env.COC_LOCAL_SANDBOX_TESTS === '1' ? test : test.skip)('实际鉴权 Broker 的长 HTTP 请求不被默认空闲期限中断', async () => {
  const dir = directory(); const original = PreviewBroker.prototype.publish;
  PreviewBroker.prototype.publish = async (r) => { await Bun.sleep(12_000); return { id: r.id, state: 'active', url: 'https://fixture.trycloudflare.com', expiresAt: r.expiresAt }; };
  cleanup.push(() => { PreviewBroker.prototype.publish = original; });
  const broker = startLocalWorkerBroker({ ...loadBrokerConfig(dir), port: 0 }); cleanup.push(() => broker.stop());
  const client = new LocalWorkerClient({ ...loadHarnessConfig(dir), brokerUrl: `http://127.0.0.1:${broker.server.port}` });
  const id = randomUUID(); const result = await client.publishPreview({ id, taskId: randomUUID(), groupId: 1, expiresAt: Date.now() + 60_000, entry: 'index.html', files: [] });
  expect(result.id).toBe(id); expect(result.state).toBe('active');
}, 20_000);
