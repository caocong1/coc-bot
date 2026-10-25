/** Fixed diagnostic fixture, run only within a new isolated task. No QQ or model call. */
import { readFileSync } from 'fs';
const server = Bun.serve({ hostname: '127.0.0.1', port: 19080, fetch(req) {
  if (new URL(req.url).pathname === '/download') return new Response('isolated-download\n', { headers: { 'content-disposition': 'attachment; filename="probe.txt"' } });
  return new Response(`<!doctype html><title>Sandbox browser</title><label>Name<input id="name"></label><button id="count" onclick="this.textContent='Clicked '+document.querySelector('input').value">Count</button><a href="/download">Download</a>`, { headers: { 'content-type': 'text/html' } });
} });
async function command(action: string, args = {}) {
  const proc = Bun.spawn(['/opt/bun', '/opt/agent-browser.ts', action, JSON.stringify(args)], { stdout: 'pipe', stderr: 'pipe' });
  const [text, error, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(text + error);
  return JSON.parse(text).result;
}
try {
  await command('open', { url: 'http://127.0.0.1:19080' });
  await command('fill', { selector: '#name', value: '42' });
  await command('click', { selector: '#count' });
  const snapshot = await command('snapshot');
  if (!snapshot.tree.includes('Clicked 42')) throw new Error('click/fill did not affect DOM');
  await command('screenshot', { path: 'output/probe.png' });
  const png = readFileSync('/workspace/output/probe.png');
  if (png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error('missing real screenshot');
  await command('click', { selector: 'a', download: true, path: 'output/probe.txt' });
  if (readFileSync('/workspace/output/probe.txt', 'utf8') !== 'isolated-download\n') throw new Error('download mismatch');
  let privateDenied = false;
  try { privateDenied = (await command('open', { url: 'http://169.254.169.254/latest/meta-data/' })).status === 403; }
  catch { privateDenied = true; }
  if (!privateDenied) throw new Error('private metadata browser request was not denied');
  const external = await command('open', { url: 'https://example.com/' });
  if (external.status !== 200 || external.title !== 'Example Domain') throw new Error('public proxy navigation failed');
  console.log(JSON.stringify({ browser: true, interaction: true, screenshotBytes: png.length, download: true, privateDenied, publicNavigation: true }));
} finally { server.stop(true); }
