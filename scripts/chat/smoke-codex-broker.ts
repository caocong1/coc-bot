/** Actual Codex consultation or generate_image tool; no QQ transport or production DB. */
import { Database } from 'bun:sqlite';
import { mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import { resolve, join } from 'path';
import { CodexClient, loadCodexConfig } from '../../src/chat/CodexClient';
import { loadHarnessConfig } from '../../src/chat/harness/HarnessConfig';
import { LocalCodexBridge } from '../../src/chat/harness/LocalCodexBridge';
import { ChatMedia } from '../../src/chat/ChatMedia';
import { ChatStore } from '../../src/chat/ChatStore';
import { loadChatConfig } from '../../src/chat/ChatConfig';
import { buildChatTools, type ToolRuntime } from '../../src/chat/ChatTools';

if (!process.argv.includes('--live')) throw new Error('使用 --live 显式调用账户 GPT；--image 验证生成图片，不发 QQ。');
mkdirSync('tmp', { recursive: true });
const directory = mkdtempSync(resolve('tmp/codex-broker-smoke-'));
const db = new Database(':memory:'); const config = loadCodexConfig(directory);
const client = new CodexClient(db, config, new LocalCodexBridge(loadHarnessConfig(resolve(process.env.CHAT_DATA_DIR || 'data/chat')), config.model));
try {
  if (!await client.available()) throw new Error('用户身份的 Codex Broker 不可用');
  let result: Record<string, unknown>;
  if (process.argv.includes('--image')) {
    const store = new ChatStore(db), media = new ChatMedia(store, directory);
    // Only generate_image is invoked; other tool handlers are not used by this fixture.
    const runtime = { groupId: 881001, store, media, codex: client, config: loadChatConfig(0) } as ToolRuntime;
    const tool = buildChatTools(runtime).find((tool) => tool.name === 'generate_image')!;
    const response = await tool.handler({ prompt: '一只毛茸茸的柴犬大头特写，经典doge神烦狗表情，蓬松柔软的毛发质感，看起来很好摸，暖色背景，可爱插画风' }, { runtime });
    const ref = response.content.flatMap((block) => block.type === 'text' ? block.text.match(/gen-[0-9a-f]{8}/g) || [] : [])[0];
    if (!ref || response.isError) throw new Error('generate_image 没有交付图片引用');
    const image = await media.loadForModel(ref), outbound = await media.resolveForSend(ref);
    if (image.mimeType !== 'image/png' || !outbound.file.startsWith('file:///')) throw new Error('生成图片不能查看或交付');
    result = { kind: 'image', ref, bytes: image.data.length, mimeType: image.mimeType, outbound, realQqMessages: 0 };
  } else {
    const answer = await client.think(881001, '请只读检查一个设计：后台任务有 task_id、每次运行独立 run_id、state 和 revision。取消用修订 CAS，把状态置 cancelled 并终止 cgroup；迟到回调提交成功须同时匹配 running 和 run_id。指出这能阻止什么、外部副作用还剩什么竞态，建议一个关键验证场景。不要运行命令或读取任何主机文件。', 'medium');
    if (!answer.trim()) throw new Error('没有实际回答');
    result = { kind: 'think', answer };
  }
  const report = { ok: true, model: config.model, ...result, calls: db.query('SELECT model,effort,ok,ms FROM chat_codex_calls').all() };
  writeFileSync(join(directory, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ok: true, kind: result.kind, model: config.model, bytes: result.bytes, report: join(directory, 'report.json') }));
} finally { client.stop(); db.close(); }
