import { randomUUID } from 'crypto';
import type { Subprocess } from 'bun';
import type { WorkerSpec } from './TaskTypes';
import type { PreviewRequest } from './PreviewBroker';
export interface AppHandle { port: number; key: string; alive(): boolean; exited: Promise<number>; stop(): void; logs(): string }
export interface AppRuntime { start(request: PreviewRequest): Promise<AppHandle> }
export function localAppRuntime(launch: (spec: WorkerSpec, extra: Record<string, unknown>) => Subprocess<'pipe', 'pipe', 'pipe'>,
  cleanup: (spec: WorkerSpec) => Promise<unknown>): AppRuntime {
  return { async start(request) {
    if (!request.app) throw new Error('缺少应用启动清单');
    const spec: WorkerSpec = { groupId: request.groupId, taskId: request.id, runId: randomUUID(), timeoutMs: request.expiresAt - Date.now() };
    const proc = launch(spec, { app: { ...request.app, entry: request.entry, taskId: request.taskId, files: request.files },
      memoryBytes: 512 * 1024 ** 2, modelRoutes: {}, rules: 'Published application runtime. No agent credentials or QQ tools.' });
    let log = ''; let closed = false; let ready!: (v: { port: number; key: string }) => void; let fail!: (e: Error) => void;
    const handshake = new Promise<{ port: number; key: string }>((resolve, reject) => { ready = resolve; fail = reject; });
    const stop = () => { if (closed) return; closed = true; try { proc.stdin.end(); } catch { /* ended */ }
      const timer = setTimeout(() => { if (proc.exitCode === null) proc.kill(); }, 3000);
      void proc.exited.finally(() => { clearTimeout(timer); void cleanup(spec).catch(() => undefined); }); };
    void (async () => { let buffer = ''; for await (const chunk of proc.stdout) {
      buffer += Buffer.from(chunk).toString('utf8'); if (buffer.length > 2 * 1024 ** 2) throw new Error('应用输出超限');
      let end: number; while ((end = buffer.indexOf('\n')) >= 0) {
        const frame = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1);
        if (frame.channel === 'app_ready' && Number.isSafeInteger(frame.port) && frame.port > 1024 && frame.port <= 65535 && /^[0-9a-f]{64}$/.test(frame.key)) ready({ port: frame.port, key: frame.key });
        else if (frame.channel === 'stdout') log = (log + Buffer.from(frame.data, 'base64').toString('utf8')).slice(-12000);
      }
    } })().catch((error) => { fail(error); stop(); });
    void (async () => { for await (const chunk of proc.stderr) log = (log + Buffer.from(chunk).toString('utf8')).slice(-12000); })();
    void proc.exited.then(() => { fail(new Error('隔离应用进程提前退出：' + log.slice(-1000))); stop(); });
    const timer = setTimeout(() => fail(new Error('隔离应用启动超时')), 15000);
    try {
      const info = await handshake;
      let healthy = false; const deadline = Date.now() + 15000;
      while (Date.now() < deadline && proc.exitCode === null && !closed) {
        try { const response = await fetch(`http://127.0.0.1:${info.port}${request.app.healthPath}`, { headers: { 'x-harness-ingress': info.key }, signal: AbortSignal.timeout(2000), redirect: 'manual' });
          if (response.ok) { await response.body?.cancel(); healthy = true; break; } await response.body?.cancel(); } catch { /* startup */ }
        await Bun.sleep(200);
      }
      if (!healthy) throw new Error('隔离后端健康检查失败：' + log.slice(-1000));
      return { ...info, alive: () => !closed && proc.exitCode === null, exited: proc.exited, stop, logs: () => log };
    } catch (error) { stop(); throw error; } finally { clearTimeout(timer); }
  } };
}
