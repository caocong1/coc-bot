/** One no-tools Responses call over the credential gateway. Not an autonomous agent. */
import { readFileSync } from 'fs';
import { randomUUID } from 'crypto';
const job = JSON.parse(readFileSync('/run/job.json', 'utf8'));
const rules = readFileSync('/workspace/AGENTS.md', 'utf8');
const sessionId = randomUUID();
let active: AbortController | null = null;
const output = (value: unknown) => process.stdout.write(JSON.stringify(value) + '\n');
const update = (value: unknown) => output({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: value } });
async function prompt(text: string) {
  if (active) throw new Error('Judge already active');
  active = new AbortController();
  try {
    const response = await fetch('http://127.0.0.1:18903/codex/responses', { method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' }, signal: active.signal,
      body: JSON.stringify({ model: job.model, instructions: rules, input: [{ role: 'user', content: [{ type: 'input_text', text }] }],
        tools: [], tool_choice: 'none', reasoning: { effort: 'medium' }, stream: true, store: false }) });
    if (!response.ok || !response.body) throw new Error(`Judge model HTTP ${response.status}`);
    let buffer = '', completed = false, total = 0;
    const decoder = new TextDecoder();
    const event = (block: string) => {
      const data = block.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
      if (!data || data === '[DONE]') return;
      const value = JSON.parse(data);
      if (value.type === 'response.output_text.delta') update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value.delta } });
      if (value.type === 'response.output_item.added' && value.item?.type && !['message', 'reasoning'].includes(value.item.type)) throw new Error('Tool output forbidden for judge');
      if (value.type === 'response.failed' || value.type === 'response.incomplete' || value.type === 'error') throw new Error('Judge model did not complete');
      if (value.type === 'response.completed') {
        completed = true;
        const u = value.response?.usage;
        if (u) update({ sessionUpdate: 'usage_update', usage: { inputTokens: u.input_tokens, outputTokens: u.output_tokens, cachedInputTokens: u.input_tokens_details?.cached_tokens || 0 } });
      }
    };
    for await (const chunk of response.body) {
      total += chunk.byteLength;
      if (total > 2 * 1024 ** 2) throw new Error('Judge response limit');
      buffer = (buffer + decoder.decode(chunk, { stream: true })).replaceAll('\r\n', '\n');
      let end: number;
      while ((end = buffer.indexOf('\n\n')) >= 0) { event(buffer.slice(0, end)); buffer = buffer.slice(end + 2); }
    }
    buffer += decoder.decode();
    if (buffer.trim()) event(buffer);
    if (!completed) throw new Error('Judge stream ended without completion');
    return { stopReason: 'end_turn' };
  } finally { active = null; }
}
async function handle(message: any): Promise<unknown> {
  if (message.method === 'initialize') return { protocolVersion: 1, agentInfo: { name: 'completion-judge', version: '1.0.0' }, agentCapabilities: {} };
  if (message.method === 'session/new') return { sessionId, configOptions: [] };
  if (message.method === 'session/cancel') { active?.abort(); return {}; }
  if (message.method === 'session/prompt' && message.params.sessionId === sessionId) {
    const blocks = message.params.prompt;
    if (!Array.isArray(blocks) || blocks.some((b) => b.type !== 'text') || JSON.stringify(blocks).length > 512000) throw new Error('Invalid judge input');
    return prompt(blocks.map((b) => b.text).join('\n'));
  }
  throw new Error('Judge method unavailable');
}
let buffer = ''; const decoder = new TextDecoder();
for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk, { stream: true });
  if (buffer.length > 1024 ** 2) throw new Error('Judge input frame limit');
  let end: number;
  while ((end = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    if (!message.method) continue;
    void handle(message).then((result) => { if (message.id !== undefined) output({ jsonrpc: '2.0', id: message.id, result }); })
      .catch(() => { if (message.id !== undefined) output({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'No-tools judge call failed' } }); });
  }
}
(active as AbortController | null)?.abort();
