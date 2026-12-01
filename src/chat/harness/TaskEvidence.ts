import type { TaskStore } from './TaskStore';
import type { AgentTask } from './TaskTypes';
import type { CompletionEvidence } from './TaskCompletion';

/** Project cross-run observations, never worker_report/result/assistant prose, into the judge's view. */
export function taskEvidence(store: TaskStore, t: AgentTask): CompletionEvidence[] {
  const rows = store.db.query<{ id: number; run_id: string | null; kind: string; payload: string }, [string]>(`SELECT id,run_id,kind,payload FROM chat_agent_events
    WHERE task_id=? AND kind IN ('tool_call','tool_call_update','waiting_input','continued','control_message') ORDER BY id LIMIT 5000`).all(t.id);
  const calls = new Map<string, { id: number; data: Record<string, any> }>();
  const lifecycle: CompletionEvidence[] = [];
  for (const row of rows) {
    let data: any;
    try {
      data = JSON.parse(row.payload);
      if (data.spilled && typeof data.id === 'string') data = JSON.parse(store.journal.content(t.id, data.id) || 'null');
    } catch { continue; }
    if (!data || typeof data !== 'object') continue;
    if (row.kind === 'waiting_input') {
      // State and the question actually emitted are facts; the worker's claimed progress is not.
      lifecycle.push({ id: `state:${row.id}`, kind: 'lifecycle', data: { state: 'waiting_input', question: data.question, eventId: row.id } });
    } else if (['continued', 'control_message'].includes(row.kind)) {
      lifecycle.push({ id: `state:${row.id}`, kind: 'lifecycle', data: { event: row.kind, action: data.action, sourceId: data.sourceId, eventId: row.id } });
    } else if (typeof data.toolCallId === 'string') {
      const key = `${row.run_id}:${data.toolCallId}`, old = calls.get(key);
      calls.set(key, { id: row.id, data: { ...old?.data, ...data, _meta: { ...old?.data._meta, ...data._meta } } });
    }
  }
  const complete = [...calls.values()].filter((call) => call.data.status === 'completed' || call.data.status === 'failed');
  // Keep opening/checkpoint evidence and the latest verification, with a disclosed bounded view.
  const selected = [...new Map([...complete.slice(0, 20), ...complete.slice(-60)].map((call) => [call.id, call])).values()].sort((a, b) => a.id - b.id);
  const result: CompletionEvidence[] = lifecycle.slice(-40);
  let budget = 60000;
  for (const call of selected) {
    const full = JSON.stringify(call.data);
    if (full.length > 16000 || full.length > budget) continue;
    budget -= full.length;
    result.push({ id: `tool:${call.id}`, kind: 'tool', data: { ...call.data, eventId: call.id } });
  }
  return result;
}
