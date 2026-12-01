import type { ServerWebSocket } from 'bun';
/** One bounded data-only HTTP/WebSocket proxy for a single isolated application. */
export function startAppGateway(upstreamPort: number, key: string, expiresAt: number, alive: () => boolean,
  tls: { key: Uint8Array; cert: Uint8Array } | undefined, healthId: string) {
  let revoked = false;
  type SocketData = { upstream: WebSocket };
  const sockets = new Set<ServerWebSocket<SocketData>>();
  const active = () => !revoked && alive() && Date.now() < expiresAt;
  const server = Bun.serve<SocketData>({ hostname: '127.0.0.1', port: 0, tls, maxRequestBodySize: 16 * 1024 ** 2,
    idleTimeout: 120,
    async fetch(req, server) {
      if (!active()) return new Response('Application expired or stopped', { status: 410 });
      const url = new URL(req.url);
      const origin = req.headers.get('origin');
      if (origin && origin !== `https://${url.host}` && origin !== `http://${url.host}`) return new Response('Cross-origin request denied', { status: 403 });
      if (url.pathname === `/__harness_health_${healthId}`) return new Response(healthId, { headers: { 'cache-control': 'no-store' } });
      const headers = new Headers(req.headers);
      for (const name of ['host', 'x-harness-ingress', 'forwarded', 'x-forwarded-host', 'x-forwarded-for', 'x-forwarded-proto', 'proxy-authorization']) headers.delete(name);
      headers.set('x-harness-ingress', key);
      const target = `http://127.0.0.1:${upstreamPort}${url.pathname}${url.search}`;
      if (req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
        if (sockets.size >= 64) return new Response('Connection limit', { status: 503 });
        const upstream = new WebSocket(target.replace(/^http/, 'ws'), { headers: Object.fromEntries(headers) });
        try {
          await new Promise<void>((resolve, reject) => { const timer = setTimeout(() => { upstream.close(); reject(new Error('App websocket timeout')); }, 8000);
            upstream.onopen = () => { clearTimeout(timer); resolve(); }; upstream.onerror = () => { clearTimeout(timer); reject(new Error('App websocket failed')); }; });
          if (!active()) { upstream.close(); return new Response('Stopped', { status: 410 }); }
          if (server.upgrade(req, { data: { upstream } })) return;
          upstream.close(); return new Response('Upgrade failed', { status: 400 });
        } catch { upstream.close(); return new Response('Application unavailable', { status: 502 }); }
      }
      try {
        const response = await fetch(target, { method: req.method, headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : req.body,
          redirect: 'manual', signal: AbortSignal.timeout(60000) });
        const out = new Headers(response.headers);
        for (const name of ['connection', 'transfer-encoding', 'x-harness-ingress']) out.delete(name);
        out.set('cache-control', 'no-store'); out.set('x-robots-tag', 'noindex, nofollow, noarchive'); out.set('referrer-policy', 'no-referrer');
        out.set('x-content-type-options', 'nosniff'); out.set('content-security-policy', "default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; worker-src 'none'; frame-src 'none'; frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'");
        if (!active()) return new Response('Stopped', { status: 410 });
        return new Response(response.body, { status: response.status, headers: out });
      } catch { return new Response('Application unavailable', { status: 502 }); }
    },
    websocket: { maxPayloadLength: 1024 ** 2, backpressureLimit: 1024 ** 2, closeOnBackpressureLimit: true,
      open(ws) { sockets.add(ws); ws.data.upstream.binaryType = 'arraybuffer';
        ws.data.upstream.onmessage = (event) => { if (active()) ws.send(event.data); else ws.close(); };
        ws.data.upstream.onclose = () => ws.close(); ws.data.upstream.onerror = () => ws.close(); },
      message(ws, message) { if (!active() || ws.data.upstream.readyState !== WebSocket.OPEN || ws.data.upstream.bufferedAmount > 1024 ** 2) { ws.close(); return; } ws.data.upstream.send(message); },
      close(ws) { sockets.delete(ws); ws.data.upstream.close(); },
    },
  });
  return { server, stop() { revoked = true; for (const ws of sockets) { ws.data.upstream.close(); ws.close(); } server.stop(true); } };
}
