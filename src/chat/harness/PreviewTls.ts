import { mkdirSync, readFileSync, unlinkSync } from 'fs';
import { resolve } from 'path';

/** Each preview gets a different trust root/name, so a reused loopback port fails closed. */
export async function createPreviewTls(runtime: string, id: string) {
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error('无效预览证书编号');
  mkdirSync(runtime, { recursive: true });
  const key = resolve(runtime, `${id}.key`); const cert = resolve(runtime, `${id}.pem`);
  const name = `${id}.preview.invalid`;
  const linuxPath = (value: string) => { const path = value.replaceAll('\\', '/'); if (!/^[A-Za-z]:\//.test(path)) throw new Error('无效本地证书路径'); return `/mnt/${path[0].toLowerCase()}${path.slice(2)}`; };
  const options = ['req', '-x509', '-newkey', 'rsa:2048', '-noenc', '-days', '1', '-subj', `/CN=${name}`, '-addext', `subjectAltName=DNS:${name}`];
  const command = process.platform === 'win32'
    ? ['wsl.exe', '-d', process.env.CHAT_WORKER_DISTRO || 'Ubuntu-26.04', '--exec', 'openssl', ...options, '-keyout', linuxPath(key), '-out', linuxPath(cert)]
    : ['openssl', ...options, '-keyout', key, '-out', cert];
  const proc = Bun.spawn(command, { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', env: {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, USERPROFILE: process.env.USERPROFILE,
    HOME: process.env.HOME, LOCALAPPDATA: process.env.LOCALAPPDATA,
  } });
  const timer = setTimeout(() => proc.kill(), 10_000);
  try {
    if (await proc.exited !== 0) throw new Error('预览入口证书生成失败；未启动公网服务');
    return { name, certPath: cert, tls: { key: readFileSync(key), cert: readFileSync(cert) },
      cleanup() { try { unlinkSync(cert); } catch { /* removed already */ } } };
  } finally {
    clearTimeout(timer);
    try { unlinkSync(key); } catch { /* no key created */ }
  }
}
