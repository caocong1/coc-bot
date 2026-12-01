import { readFileSync } from 'fs';
import { resolve } from 'path';
import { homedir } from 'os';
import { detectCodexBinary } from '../CodexClient';
export function readCodexCredential(): { token: string; accountId?: string; plan: string; expires: number } {
  const auth = JSON.parse(readFileSync(resolve(homedir(), '.codex/auth.json'), 'utf8'));
  const token = auth.tokens?.access_token;
  if (typeof token !== 'string' || token.length < 40) throw new Error('当前用户尚未登录 Codex');
  let plan = 'unknown', expires = 0;
  try { const id = JSON.parse(Buffer.from(String(auth.tokens?.id_token || '').split('.')[1], 'base64url').toString());
    plan = id['https://api.openai.com/auth']?.chatgpt_plan_type || 'unknown';
    const access = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()); expires = Number(access.exp || 0) * 1000;
  } catch { /* Login errors remain explicit at the provider. */ }
  return { token, accountId: auth.tokens?.account_id, plan, expires };
}
let refreshing: Promise<void> | undefined;
/** Official auth lifecycle only: no threads, turns, model calls or host tools. */
export async function currentCodexCredential() {
  let auth = readCodexCredential();
  if (auth.expires > Date.now() + 120000) return auth;
  refreshing ??= (async () => {
    const binary = await detectCodexBinary(); if (!binary) throw new Error('Codex 认证刷新程序不可用');
    const proc = Bun.spawn([binary, '--ignore-user-config', '--ignore-rules', '--disable', 'hooks', 'app-server'], {
      stdin: 'pipe', stdout: 'pipe', stderr: 'ignore', env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR,
        USERPROFILE: homedir(), HOME: homedir(), LOCALAPPDATA: process.env.LOCALAPPDATA, APPDATA: process.env.APPDATA,
        CODEX_HOME: resolve(homedir(), '.codex'), TEMP: process.env.TEMP, TMP: process.env.TMP,
        HTTPS_PROXY: process.env.CHAT_CODEX_PROXY === 'off' ? undefined : process.env.CHAT_CODEX_PROXY || 'http://127.0.0.1:7897' },
    });
    const send = (value: unknown) => { proc.stdin.write(JSON.stringify(value) + '\n'); proc.stdin.flush(); };
    const timer = setTimeout(() => proc.kill(), 20000);
    try {
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'coc-bot-credential-provider', version: '1.0.0' } } });
      let buffer = ''; let completed = false;
      for await (const chunk of proc.stdout) {
        buffer += Buffer.from(chunk).toString('utf8'); if (buffer.length > 256000) throw new Error('Codex 认证响应超限');
        let end: number; while ((end = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, end); buffer = buffer.slice(end + 1); if (!line.trim()) continue;
          const message = JSON.parse(line);
          if (message.id === 1) {
            if (message.error) throw new Error('Codex 认证初始化失败');
            send({ jsonrpc: '2.0', method: 'initialized', params: {} });
            send({ jsonrpc: '2.0', id: 2, method: 'account/read', params: { refreshToken: true } });
          }
          if (message.id === 2) { if (message.error) throw new Error('Codex 认证刷新失败'); completed = true; break; }
        }
        if (completed) break;
      }
      if (!completed) throw new Error('Codex 认证刷新未完成');
    } finally { clearTimeout(timer); proc.kill(); }
  })().finally(() => { refreshing = undefined; });
  await refreshing; auth = readCodexCredential();
  if (auth.expires && auth.expires <= Date.now()) throw new Error('Codex 登录已过期，官方认证刷新未取得有效凭据');
  return auth;
}
