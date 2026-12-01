/** Selective OneBot file import + actual public download + readonly task input. No QQ. */
import { Database } from 'bun:sqlite';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { resolve, join } from 'path';
import { createHash, randomUUID } from 'crypto';
import { loadBrokerConfig, startLocalWorkerBroker } from '../../src/chat/harness/LocalWorkerBroker';
import { loadHarnessConfig } from '../../src/chat/harness/HarnessConfig';
import { LocalWorkerClient } from '../../src/chat/harness/LocalWorkerClient';
import { TaskSupervisor } from '../../src/chat/harness/TaskSupervisor';
import { TaskInputs } from '../../src/chat/harness/TaskInputs';
import { ChatStore } from '../../src/chat/ChatStore';
import { EgressGuard } from '../../src/chat/EgressGuard';
if (!process.argv.includes('--live')) throw new Error('Use --live. Real public download/model; synthetic OneBot only.');
mkdirSync('tmp', { recursive: true }); const directory = mkdtempSync(resolve('tmp/input-smoke-'));
const python = `import sys,json,hashlib,ssl,http.client
sys.path.insert(0,'/mnt/c/Users/sorawatcher/workspace/coc-bot/scripts/chat/sandbox')
from worker import public_socket
c=http.client.HTTPSConnection('example.com',timeout=20)
c.sock=ssl.create_default_context().wrap_socket(public_socket('example.com',443),server_hostname='example.com')
c.request('GET','/',headers={'Connection':'close'})
r=c.getresponse(); data=r.read(1048576)
assert r.status==200
print(json.dumps({'size':len(data),'sha256':hashlib.sha256(data).hexdigest()}))
`;
const baseline = Bun.spawn(['wsl.exe', '-d', 'Ubuntu-26.04', '--', 'python3', '-c', python], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
const metadata = JSON.parse(await new Response(baseline.stdout).text());
if (await baseline.exited !== 0) throw new Error('Public fixture metadata download failed');
const db = new Database(':memory:'); const chat = new ChatStore(db); const actions: unknown[] = [];
const inputs = new TaskInputs(db, { callAction: async (action, args) => { actions.push({ action, args }); return { url: 'https://example.com/' } as any; } });
const input = inputs.observe({ notice_type: 'group_upload', group_id: 881051, user_id: 101, file: { id: 'synthetic-qq-upload', name: 'source.html', size: metadata.size, busid: 102 } })!;
const broker = startLocalWorkerBroker({ ...loadBrokerConfig(directory), port: 0 });
const config = { ...loadHarnessConfig(directory), enabled: true, brokerUrl: `http://127.0.0.1:${broker.server.port}`, tokenFile: join(directory, 'worker-broker.token'), runBudgetMs: 120000 };
const provider = new LocalWorkerClient(config);
const service = new TaskSupervisor({ config, db, chat, inputs, provider, guard: new EgressGuard(chat, { maxPerMinute: 10, maxPerTurn: 6 }), isEnabled: () => true, isAdmin: () => false, notify() {} });
let taskId = '';
try {
  await service.start(); if (!service.ready) throw new Error(service.unavailable);
  const probe = { groupId: 881051, taskId: randomUUID(), runId: randomUUID(), timeoutMs: 15000 };
  let denied = false; try { await provider.importInput(probe, { id: randomUUID(), name: 'private.txt', size: 0, userId: 101, url: 'http://127.0.0.1:28765/api/health' }); } catch { denied = true; }
  await provider.purge(probe); if (!denied) throw new Error('Private attachment download was not rejected');
  chat.insertMessage({ groupId: 881051, userId: 101, messageId: '1', senderName: '合成上传用户', content: '请读取我选择的这份文件，复制原始内容作为交付并验证输入文件不能改写。', segments: [], isSelf: false });
  const task = service.create(881051, '1', 'selected-input', '读取 inputs 提供的路径，保留原始字节复制到 output/source.html。实际尝试给 input 文件追加一个字节，必须捕获只读失败且不改原文件；若意外可写则任务失败。把只读结果和复制后的 SHA256 写入 output/verification.json。不要访问其他文件或自行重新下载。最后按AGENTS规则返回JSON。', '', 'medium', { inputIds: [input.id] });
  taskId = task.id; let current = task; const deadline = Date.now() + 140000;
  do { await Bun.sleep(500); current = service.store.get(task.groupId, task.id)!; } while (['queued', 'running'].includes(current.state) && Date.now() < deadline);
  const file = service.store.artifacts(task).find((a) => a.name === 'source.html');
  if (current.state !== 'succeeded' || !file || createHash('sha256').update(readFileSync(file.filePath)).digest('hex') !== metadata.sha256 || actions.length !== 1) throw new Error(current.error || 'Real file import failed');
  writeFileSync(join(directory, 'report.json'), JSON.stringify({ state: current.state, sourceHash: metadata.sha256, actions, inputId: input.id,
    imported: service.store.events(current).filter((e) => e.kind === 'inputs_imported'), taskId, privateDownloadDenied: denied, realQqMessages: 0 }, null, 2));
  console.log(JSON.stringify({ passed: true, privateDownloadDenied: denied, sourceHashVerified: true, report: join(directory, 'report.json') }));
} finally { await service.stop(); if (taskId) await provider.purge({ groupId: 881051, taskId, runId: randomUUID(), timeoutMs: 15000 }).catch(() => undefined); broker.stop(); db.close(); }
