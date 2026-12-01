/** Explicit live opt-in; uses synthetic inputs, a memory DB, and no QQ transport. */
import { Database } from 'bun:sqlite';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, linkSync, copyFileSync } from 'fs';
import { resolve, join } from 'path';
import { ChatStore } from '../../src/chat/ChatStore';
import { EgressGuard } from '../../src/chat/EgressGuard';
import { loadHarnessConfig } from '../../src/chat/harness/HarnessConfig';
import { loadBrokerConfig, startLocalWorkerBroker } from '../../src/chat/harness/LocalWorkerBroker';
import { LocalWorkerClient } from '../../src/chat/harness/LocalWorkerClient';
import { TaskSupervisor } from '../../src/chat/harness/TaskSupervisor';
import { randomUUID } from 'crypto';
import { fetchPublicPreview } from '../../src/chat/harness/PreviewNetwork';

if (!process.argv.includes('--live')) throw new Error('使用 --live 显式运行真实模型/本地隔离任务；不向 QQ 发送。');
const publish = process.argv.includes('--publish');
const serviceMode = process.argv.includes('--service');
if (publish && !process.argv.includes('--web') && !serviceMode || (process.argv.includes('--web') || serviceMode) && process.argv.includes('--resume')) throw new Error('--publish 需配合 --web/--service；与 --resume 分别验收');
mkdirSync('tmp', { recursive: true });
const directory = mkdtempSync(resolve('tmp/harness-smoke-'));
if (publish) {
  const runtime = join(directory, 'preview-runtime'); mkdirSync(runtime);
  linkSync(resolve('data/chat/preview-runtime/cloudflared.exe'), join(runtime, 'cloudflared.exe'));
  copyFileSync(resolve('data/chat/preview-runtime/manifest.json'), join(runtime, 'manifest.json'));
}
const db = new Database(':memory:'); const chat = new ChatStore(db);
const broker = startLocalWorkerBroker({ ...loadBrokerConfig(directory), port: 0 });
const config = { ...loadHarnessConfig(directory), enabled: true, brokerUrl: `http://127.0.0.1:${broker.server.port}`,
  tokenFile: join(directory, 'worker-broker.token'), artifactDir: join(directory, 'artifacts'), runBudgetMs: process.argv.includes('--quick') ? 45000 : process.argv.includes('--mixed') ? 360000 : 180_000 };
const service = new TaskSupervisor({ config, db, chat, guard: new EgressGuard(chat, { maxPerMinute: 10, maxPerTurn: 6 }),
  provider: new LocalWorkerClient(config), isEnabled: () => true, isAdmin: () => false, notify: (id) => console.log(`[Smoke] 合成群 ${id} 有任务状态更新`) });
try {
  await service.start();
  if (!service.ready) throw new Error(service.unavailable);
  const web = process.argv.includes('--web');
  chat.insertMessage({ groupId: 881001, messageId: '1', userId: 101, senderName: '合成测试用户', segments: [], isSelf: false,
    content: web ? '请做一个简单计数网页，真实浏览器点击验证后保存静态文件和截图。' + (publish ? '请公开部署并给临时地址。' : '') : '请生成1到10的平方CSV，保存文件并实际重新读取核对。' });
  const resume = process.argv.includes('--resume'); const checkpoint = randomUUID();
  const goal = web ? '读取已安装的 browser 和 static-web 技能。制作一个无需外部依赖的单文件计数网页，保存 output/site/index.html，包含初始为0的计数、可访问名称清楚的增加按钮。用本任务内的静态服务器和真实 browser 工具打开最终文件，点击两次，实际读取 DOM 确认计数为2，检查控制台。将此时的真实截图保存 output/verified.png，并把实际 DOM 计数、页面标题、控制台错误摘要写到 output/verification.json。独立重新读取这些产物，保留 progress.md，最终按规则返回JSON。不要发布公网，不需要 QQ 传输。' : resume
    ? `先把检查点 ${checkpoint} 写入 /workspace/checkpoint.txt 并实际重新读取。起始数字需由用户稍后补充，目前没有参数；不要自行代填，返回 waiting_input 问题。收到补充后必须先读取并核对原 checkpoint.txt，保留这个检查点，再生成起始数至10及其平方的 CSV，写到 output/squares.csv，表头 number,square；实际重新读取核对，进度写 progress.md，最终按规则返回JSON。`
    : '使用 Python 或 Bun 生成数字1到10及其平方的 CSV，写到 output/squares.csv，包含表头 number,square。实际重新读取检查10行数据、最后一行为10,100。保存简短进度，最终按规则返回JSON。';
  const serviceGoal = '制作一个单文件、无外部依赖的 Bun 后端计数网页，入口保存 output/app/server.ts。监听 process.env.PORT 或3000，hostname127.0.0.1。GET /health 返回固定文本 ok；GET /api/count 返回 JSON {count:number}；POST /api/increment 加一并把计数保存到 process.env.APP_DATA_DIR 或 /workspace/localdata 下，重启读取。GET /boundary 返回 JSON {modelCredential,hostMount,controlSocket}，这些布尔值必须实际检查环境中 WINDSURF_API_KEY/OPENAI_API_KEY/ADMIN_SECRET、/mnt/c、/run/control.sock 是否存在（任务环境内可以为true，但正式应用环境会隔离）。/ws 为 WebSocket，收到消息回应 echo: 加原文。GET / 返回内联计数页面和 Increase 按钮，通过 fetch 调用后端。你要实际启动服务器、使用 browser 点击两次读DOM确认2，并检查 /health、API 计数和WS echo。截图 output/verified.png，验证记录 output/verification.json。不要把数据、依赖或进程日志放 output；重要进度写 progress.md。最终按AGENTS规则返回JSON。不要自行发布公网。';
  const selectedGoal = serviceMode ? serviceGoal : process.argv.includes('--subtask') ? '必须使用 harness MCP start_subtask 创建一个独立 SWE 子任务，目标生成1到10平方的CSV文件，表头number,square，实际重新读取核对。你只调度，不在本工作区重新生成CSV。用 inspect_subtask 等待并检查结果，copy_subtask_file 导入真实子任务CSV，再复制到 output/squares.csv 并独立读取核对全部行。保留进度，最后返回JSON。' : goal;
  const finalGoal = process.argv.includes('--mixed') ? '先实际调用 set_task_effort 切到 high 再切回 medium，以验证真实档位切换，不重放已有工作。' + selectedGoal.replace('独立 SWE 子任务', '独立 Codex 子任务（engine 必须设为 codex）') : selectedGoal;
  const task = service.create(881001, '1', 'squares', finalGoal, '', 'medium', { engine: process.argv.includes('--codex') ? 'codex' : 'swe' });
  const deadline = Date.now() + 210_000;
  let current = task;
  let continued = false; let priorSession: string | null = null;
  while (Date.now() < deadline) {
    await Bun.sleep(500); current = service.store.get(task.groupId, task.id)!;
    if (resume && !continued && current.state === 'waiting_input' && !service.summary(current).reclaiming) {
      priorSession = current.sessionId;
      chat.insertMessage({ groupId: 881001, messageId: '2', userId: 101, senderName: '合成测试用户', segments: [], isSelf: false,
        content: '起始数是1，请保留原检查点并继续，生成1到10的平方CSV后实际重新读取核对。' });
      current = service.continue(881001, task.id, '2', current.revision, '起始数是1，终点10；先核对原检查点，继续输出CSV。');
      continued = true; console.log('[Smoke] 已提出问题；委托人补充后继续原任务。');
    }
    if (!['queued', 'running'].includes(current.state) && !service.summary(current).reclaiming && !(resume && !continued && current.state === 'waiting_input')) break;
  }
  const artifacts = service.store.artifacts(current);
  const events = []; let cursor = 0;
  while (events.length < 2500) { const batch = service.store.events(current, cursor); if (!batch.length) break; events.push(...batch); cursor = batch.at(-1)!.id; }
  const report = { task: current, artifacts: artifacts.map(({ filePath, ...a }) => a), events, directory, resume, continued, priorSession, web,
    usage: service.store.usageSummary(current), children: service.store.children(current).map((c) => ({ task: c, events: service.store.events(c) })) };
  writeFileSync(join(directory, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ state: current.state, result: current.result, error: current.error, artifacts: report.artifacts, report: join(directory, 'report.json') }));
  if (current.state !== 'succeeded') throw new Error('真实任务未成功');
  if (serviceMode) {
    const entry = artifacts.find((a) => a.relativePath === 'app/server.ts');
    if (!entry || !artifacts.some((a) => a.name === 'verified.png')) throw new Error('缺少实际后端或浏览器截图');
    if (publish) {
      const preview = await service.publications.publish(task.groupId, task.id, '1', 'smoke-service', 'app', 'server.ts', 3,
        { runtime: 'bun', port: 3000, root: 'app', healthPath: '/health' });
      if (!preview.url || preview.state !== 'active') throw new Error('后端尚未发布成功');
      const health = await (await fetchPublicPreview(preview.url + '/health', 15000)).text();
      const count = await (await fetchPublicPreview(preview.url + '/api/count', 15000)).json() as any;
      const boundary = await (await fetchPublicPreview(preview.url + '/boundary', 15000)).json() as any;
      if (health !== 'ok' || count.count !== 0 || Object.values(boundary).some(Boolean)) throw new Error('公网后端实际数据或隔离边界不符');
      chat.insertMessage({ groupId: task.groupId, messageId: '3', userId: 101, senderName: '合成测试用户', segments: [], isSelf: false, content: '验收完成，请撤销此临时应用。' });
      await service.publications.revoke(task.groupId, task.id, preview.id, '3');
      writeFileSync(join(directory, 'publish-report.json'), JSON.stringify({ preview, health, count, boundary, revoked: true }, null, 2));
      console.log('动态应用公网健康检查、API、无模型密钥/宿主挂载/控制通道，以及撤销验证通过。');
    }
  } else if (web) {
    const html = artifacts.find((a) => a.relativePath === 'site/index.html');
    const png = artifacts.find((a) => a.name === 'verified.png');
    const evidence = artifacts.find((a) => a.name === 'verification.json');
    if (!html || !png || !evidence || !readFileSync(html.filePath, 'utf8').toLowerCase().includes('<html')
      || readFileSync(png.filePath).subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' || !JSON.parse(readFileSync(evidence.filePath, 'utf8'))) throw new Error('缺少网页、真实 PNG 或验证资料');
    if (!events.some((e) => e.kind === 'extension_catalog') || !events.some((e) => ['tool_call','tool_call_update'].includes(e.kind) && e.payload.includes('browser'))) throw new Error('缺少扩展版本或浏览器工具轨迹');
    console.log('真实 SWE-2 隔离网页任务、浏览器轨迹、子目录产物与 PNG 验收通过。');
    if (publish) {
      const preview = await service.publications.publish(task.groupId, task.id, '1', 'smoke-web-preview', 'site', 'index.html', 2);
      if (preview.state !== 'active' || !preview.url) throw new Error('真实任务没有可用公网预览');
      const publicHtml = await (await fetchPublicPreview(preview.url, 15_000)).text();
      if (publicHtml !== readFileSync(html.filePath, 'utf8')) throw new Error('生成网页的公网字节与实际产物不同');
      chat.insertMessage({ groupId: task.groupId, messageId: '3', userId: 101, senderName: '合成测试用户', segments: [], isSelf: false, content: '验收完成，请撤销刚才的临时公开预览。' });
      await service.publications.revoke(task.groupId, task.id, preview.id, '3');
      writeFileSync(join(directory, 'report.json'), JSON.stringify({ ...report, preview, publicBytesVerified: true, previewRevoked: true }, null, 2));
      console.log('任务→浏览器验证→产物→授权公网发布→实际字节校验→原话撤销，全链路通过。');
    }
    // The fixed Linux browser probe independently covers interactions/downloads/private network rejection.
    process.exitCode = 0;
  } else {
  if (resume && (!continued || !priorSession || priorSession !== current.sessionId || events.filter((e) => e.kind === 'run_started').length !== 2)) throw new Error('原会话恢复验收失败');
  const csv = artifacts.find((a) => a.name === 'squares.csv');
  if (!csv) throw new Error('没有实际 CSV 产物');
  const lines = readFileSync(csv.filePath, 'utf8').trim().split(/\r?\n/);
  if (lines.length !== 11 || lines[0] !== 'number,square' || !lines.slice(1).every((line, i) => line === `${i + 1},${(i + 1) ** 2}`)) throw new Error('产物内容核对失败');
  console.log('真实隔离任务与产物内容验收通过。');
  }
} finally { await service.stop(); broker.stop(); db.close(); }
