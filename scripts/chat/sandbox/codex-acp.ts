/** ACP facade over the pinned Codex app-server, running entirely inside bwrap. */
import { readFileSync, mkdirSync, existsSync } from 'fs';
import { readCodexJsonLines, codexToolMetadata, CODEX_INPUT_FRAME_CHARS } from './codex-protocol';
mkdirSync('/home/agent/.codex', { recursive: true });
const job = JSON.parse(readFileSync('/run/job.json', 'utf8'));
const model = job.model as string;
const overrides = [
  'model_provider="harness"', 'model_providers.harness.name="Scoped ChatGPT"',
  'model_providers.harness.base_url="http://127.0.0.1:18903/codex"',
  'model_providers.harness.env_key="COC_MODEL_LEASE"', 'model_providers.harness.wire_api="responses"',
  'model_providers.harness.requires_openai_auth=true', 'features.image_generation=true',
  'model_providers.harness.supports_websockets=false', 'approval_policy="never"', 'sandbox_mode="danger-full-access"',
  'web_search="disabled"', 'check_for_update_on_startup=false', 'analytics.enabled=false',
  'features.hooks=false', 'features.apps=false', 'features.plugins=false', 'features.multi_agent=false',
  'mcp_servers.harness.command="/opt/bun"', 'mcp_servers.harness.args=["/opt/harness-mcp.ts"]',
];
// Only Keeper's dedicated review-role process opts in. The configured model and
// upstream authentication do not change; ordinary chat/task workers keep discovery.
const keeperCatalogPath='/workspace/notes/keeper-model-catalog.txt';
let keeperStaticCatalog=false;
if(job.role==='review'&&existsSync(keeperCatalogPath)){
  const catalog=JSON.parse(readFileSync(keeperCatalogPath,'utf8'));
  if(catalog.keeperCatalog!==1||catalog.clientVersion!=='0.140.0'||catalog.model!==model||catalog.models?.length!==1||catalog.models[0].slug!==model)throw Error('Invalid Keeper static catalog');
  overrides.push(`model_catalog_json=${JSON.stringify(keeperCatalogPath)}`,'mcp_servers.harness.enabled=false','features.image_generation=false');
  keeperStaticCatalog=true;
}
let initializationComplete=false;
const proc = Bun.spawn(['/opt/codex', ...overrides.flatMap((v) => ['-c', v]), 'app-server'], {
  stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', env: { ...process.env, CODEX_HOME: '/home/agent/.codex', COC_MODEL_LEASE: 'run-scoped-placeholder' },
});
void (async()=>{let buffer='';const decoder=new TextDecoder();for await(const chunk of proc.stderr){buffer+=decoder.decode(chunk,{stream:true});let i:number;while((i=buffer.indexOf('\n'))>=0){const line=buffer.slice(0,i);buffer=buffer.slice(i+1);if(!initializationComplete)process.stderr.write(`ERROR Codex initialization: ${line.slice(0,500)}\n`);else if(/\b(WARN|ERROR)\b/.test(line))process.stderr.write(line.slice(0,1000)+'\n');}if(buffer.length>65536)buffer=buffer.slice(-65536);}if(buffer&&!initializationComplete)process.stderr.write(`ERROR Codex initialization: ${buffer.slice(0,500)}\n`);})();
type Json = Record<string, any>;
let next = 1;
const pending = new Map<number, { resolve(value: any): void; reject(error: Error): void }>();
const sessions = new Map<string, { effort: string; turnId?: string; complete?: (reason: string) => void; fail?: (error: Error) => void }>();
const output = (value: unknown) => process.stdout.write(JSON.stringify(value) + '\n');
const send = (value: unknown) => { proc.stdin.write(JSON.stringify(value) + '\n'); proc.stdin.flush(); };
function call(method: string, params: unknown): Promise<any> {
  const id = next++;
  return new Promise((resolve, reject) => { pending.set(id, { resolve, reject }); send({ jsonrpc: '2.0', id, method, params }); });
}
function options(sessionId: string) {
  return [{ id: 'model', currentValue: model, options: [{ value: model, name: model }] },
    { id: 'thought_level', currentValue: sessions.get(sessionId)?.effort || 'medium', options: ['low', 'medium', 'high', 'xhigh', 'max'].map((v) => ({ value: v, name: v })) }];
}
function update(sessionId: string, update: Json) { output({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } }); }
void readCodexJsonLines(proc.stdout, (message) => {
  if (message.id !== undefined && !message.method) {
    const item = pending.get(message.id); pending.delete(message.id);
    if (item) message.error ? item.reject(new Error(message.error.message)) : item.resolve(message.result);
    return;
  }
  if (message.id !== undefined && message.method) {
    // No host-side command or filesystem implementation is exposed by this adapter.
    send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Interactive requests unavailable; return waiting_input in the task result.' } });
    return;
  }
  const p = message.params || {}; const id = p.threadId as string;
  if (!id || !sessions.has(id)) return;
  const session = sessions.get(id)!;
  if (message.method === 'error') update(id, { sessionUpdate: 'worker_error', error: p.error, willRetry: p.willRetry });
  if (message.method === 'item/agentMessage/delta') update(id, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: p.delta } });
  // User input can contain large data URLs; it is neither a tool call nor output evidence.
  if (['item/started', 'item/completed'].includes(message.method) && p.item && !['agentMessage', 'reasoning', 'userMessage'].includes(p.item.type)) {
    update(id, { sessionUpdate: message.method === 'item/started' ? 'tool_call' : 'tool_call_update', toolCallId: p.item.id,
      title: p.item.type, kind: p.item.type === 'commandExecution' ? 'execute' : 'other',
      status: message.method === 'item/started' ? 'in_progress' : 'completed', rawInput: codexToolMetadata(p.item) });
  }
  if (message.method === 'thread/tokenUsage/updated') update(id, { sessionUpdate: 'usage_update', usage: p.tokenUsage });
  if (message.method === 'turn/completed') {
    if (p.turn.status === 'failed') session.fail?.(new Error(p.turn.error?.message || 'Codex turn failed'));
    else session.complete?.(p.turn.status === 'completed' ? 'end_turn' : 'cancelled');
    session.complete = undefined; session.fail = undefined; session.turnId = undefined;
  }
}).catch((error) => {
  process.stderr.write(`ERROR Codex app-server protocol: ${String(error)}\n`);
  for (const item of pending.values()) item.reject(error);
  for (const session of sessions.values()) session.fail?.(error);
  proc.kill();
});
const initialized = (async () => {
  await call('initialize', { clientInfo: { name: 'coc-bot-isolated-worker', version: '1.0.0' } });
  initializationComplete=true;
  send({ jsonrpc: '2.0', method: 'initialized', params: {} });
})();
async function handle(message: Json): Promise<unknown> {
  await initialized;
  const p = message.params || {};
  switch (message.method) {
    case 'initialize': return { protocolVersion: 1, agentInfo: { name: 'codex-isolated', version: job.codexVersion, keeperStaticCatalog }, agentCapabilities: { loadSession: true, mcpCapabilities: { http: false } } };
    case 'session/new':
    case 'session/load': {
      if (p.cwd !== '/workspace') throw new Error('Worker cwd must be /workspace');
      const response = await call(message.method === 'session/new' ? 'thread/start' : 'thread/resume', {
        ...(p.sessionId ? { threadId: p.sessionId } : {}), cwd: '/workspace', model, approvalPolicy: 'never', sandbox: 'danger-full-access',
      });
      const id = response.thread.id as string;
      sessions.set(id, { effort: 'medium' });
      return { sessionId: id, configOptions: options(id) };
    }
    case 'session/set_config_option': {
      const session = sessions.get(p.sessionId);
      if (!session || !['model', 'thought_level'].includes(p.configId)) throw new Error('Unknown session/config option');
      if (p.configId === 'model' && p.value !== model) throw new Error('Model is fixed by the operator');
      if (p.configId === 'thought_level') {
        if (!['low', 'medium', 'high', 'xhigh', 'max'].includes(p.value)) throw new Error('Unknown reasoning effort');
        session.effort = p.value;
      }
      return { configOptions: options(p.sessionId) };
    }
    case 'session/prompt': {
      const session = sessions.get(p.sessionId);
      if (!session || session.complete) throw new Error('Unknown or busy session');
      const completed = new Promise<string>((resolve, reject) => { session.complete = resolve; session.fail = reject; });
      const response = await call('turn/start', { threadId: p.sessionId, model, effort: session.effort,
        input: (p.prompt as Json[]).map((block) => block.type === 'text' ? { type: 'text', text: block.text, text_elements: [] }
          : { type: 'image', url: `data:${block.mimeType};base64,${block.data}` }),
      }).catch((error) => { session.complete = undefined; session.fail = undefined; throw error; });
      session.turnId = response.turn.id;
      return { stopReason: await completed };
    }
    case 'session/cancel': {
      const session = sessions.get(p.sessionId);
      if (session?.turnId) await call('turn/interrupt', { threadId: p.sessionId, turnId: session.turnId });
      return {};
    }
    default: throw new Error('Unsupported ACP method');
  }
}
void proc.exited.then((code) => {
  for (const item of pending.values()) item.reject(new Error('Codex app-server exited'));
  for (const session of sessions.values()) session.fail?.(new Error('Codex app-server exited'));
  process.exit(code || 0);
});
await readCodexJsonLines(Bun.stdin.stream(), (message) => {
  if (!message.method) return;
  void handle(message).then((result) => { if (message.id !== undefined) output({ jsonrpc: '2.0', id: message.id, result }); })
    .catch((error) => { if (message.id !== undefined) output({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: error.message } }); });
}, CODEX_INPUT_FRAME_CHARS);
proc.kill();
