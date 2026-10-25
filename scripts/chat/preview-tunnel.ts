/** Dedicated trusted tunnel child: parent EOF, expiry and signals all stop cloudflared. */
import { resolve, basename } from 'path';
const [binary, deadlineRaw, ...args] = process.argv.slice(2);
const deadline = Number(deadlineRaw);
if (!binary || basename(binary) !== 'cloudflared.exe' || resolve(binary) !== binary || !Number.isSafeInteger(deadline)
  || deadline <= Date.now() || deadline > Date.now() + 86_400_000) throw new Error('无效隧道启动参数');
const proc = Bun.spawn([binary, ...args], { stdin: 'ignore', stdout: 'inherit', stderr: 'inherit', env: {
  PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, TEMP: process.env.TEMP, TMP: process.env.TMP,
  HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, APPDATA: process.env.APPDATA, LOCALAPPDATA: process.env.LOCALAPPDATA,
} });
let stopping = false;
function stop() { if (stopping) return; stopping = true; proc.kill(); }
const timer = setTimeout(stop, Math.max(1, deadline - Date.now()));
process.on('SIGINT', stop); process.on('SIGTERM', stop);
void (async () => { try { for await (const _chunk of Bun.stdin.stream()) { /* Parent keeps only this lease open. */ } } finally { stop(); } })();
try { process.exitCode = await proc.exited; } finally { clearTimeout(timer); }
// stdin remains open while the parent is alive; exit explicitly after the tunnel ends.
process.exit(process.exitCode || 0);
