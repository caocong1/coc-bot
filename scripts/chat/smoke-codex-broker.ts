/** Explicit account-backed read-only consultation; no QQ transport or production DB. */
import { Database } from 'bun:sqlite';
import { mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import { resolve, join } from 'path';
import { CodexClient, loadCodexConfig } from '../../src/chat/CodexClient';
import { loadHarnessConfig } from '../../src/chat/harness/HarnessConfig';
import { LocalCodexBridge } from '../../src/chat/harness/LocalCodexBridge';

if (!process.argv.includes('--live')) throw new Error('使用 --live 显式调用账户 GPT，只做隔离咨询，不发 QQ。');
mkdirSync('tmp', { recursive: true });
const directory = mkdtempSync(resolve('tmp/codex-broker-smoke-'));
const db = new Database(':memory:'); const config = loadCodexConfig(directory);
const client = new CodexClient(db, config, new LocalCodexBridge(loadHarnessConfig(resolve(process.env.CHAT_DATA_DIR || 'data/chat')), config.model));
try {
  if (!await client.available()) throw new Error('用户身份的 Codex Broker 不可用');
  const answer = await client.think(881001, '请只读检查一个设计：后台任务有 task_id、每次运行独立 run_id、state 和 revision。取消用修订 CAS，把状态置 cancelled 并终止 cgroup；迟到回调提交成功须同时匹配 running 和 run_id。指出这能阻止什么、外部副作用还剩什么竞态，建议一个关键验证场景。不要运行命令或读取任何主机文件。', 'medium');
  if (!answer.trim()) throw new Error('没有实际回答');
  const report = { ok: true, model: config.model, effort: 'medium', answer, calls: db.query('SELECT model,effort,ok,ms FROM chat_codex_calls').all() };
  writeFileSync(join(directory, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ok: true, model: config.model, effort: 'medium', answerCharacters: answer.length, report: join(directory, 'report.json') }));
} finally { client.stop(); db.close(); }
