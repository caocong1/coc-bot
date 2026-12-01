/**
 * 外部 agent 进程的代理（参考 ChatGPT-专用代理启动.ps1：只注入给子进程，不改全局）
 */

const NO_PROXY = 'localhost,127.0.0.1,::1';

/** Model traffic uses the same explicit operator choice on native and isolated clients. */
export function configuredAgentProxy(): string | null {
  const value = process.env.CHAT_AGENT_PROXY?.trim();
  return value === 'off' ? null : value || 'http://127.0.0.1:7897';
}

/** 代理端口是否可连（Clash 没开时退回直连/系统设置） */
export async function portOpen(proxyUrl: string): Promise<boolean> {
  try {
    const u = new URL(proxyUrl);
    const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
    return await new Promise<boolean>((resolvePromise) => {
      const timer = setTimeout(() => resolvePromise(false), 1500);
      Bun.connect({
        hostname: u.hostname,
        port,
        socket: {
          open(socket) { clearTimeout(timer); socket.end(); resolvePromise(true); },
          data() {},
          error() { clearTimeout(timer); resolvePromise(false); },
          connectError() { clearTimeout(timer); resolvePromise(false); },
        },
      }).catch(() => { clearTimeout(timer); resolvePromise(false); });
    });
  } catch {
    return false;
  }
}

export function proxyEnv(proxyUrl: string): Record<string, string> {
  const socks = proxyUrl.replace(/^https?:/, 'socks5h:');
  return {
    HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, ALL_PROXY: socks, NO_PROXY,
    http_proxy: proxyUrl, https_proxy: proxyUrl, all_proxy: socks, no_proxy: NO_PROXY,
  };
}
