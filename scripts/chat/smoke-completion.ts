/** Explicit live, synthetic-only test of the tool-free completion judge. No QQ transport. */
import { mkdtempSync, writeFileSync } from 'fs';
import { resolve, join } from 'path';
import { createHash } from 'crypto';
import { loadCodexModel } from '../../src/chat/CodexClient';
import { loadHarnessConfig } from '../../src/chat/harness/HarnessConfig';
import { loadBrokerConfig, startLocalWorkerBroker } from '../../src/chat/harness/LocalWorkerBroker';
import { LocalWorkerClient } from '../../src/chat/harness/LocalWorkerClient';
import { createCompletionJudge, type CompletionEvidence } from '../../src/chat/harness/TaskCompletion';
if (!process.argv.includes('--live')) throw new Error('Use --live for actual model calls; synthetic data only');
const directory = mkdtempSync(resolve('tmp/completion-smoke-'));
const tokenFile = join(directory, 'worker-broker.token');
const existingBroker = process.argv.includes('--broker');
const broker = existingBroker ? null : startLocalWorkerBroker({ ...loadBrokerConfig(directory), port: 0, tokenFile });
const provider = new LocalWorkerClient(existingBroker ? loadHarnessConfig(resolve('data/chat')) : { ...loadHarnessConfig(directory), tokenFile, brokerUrl: `http://127.0.0.1:${broker!.server.port}` });
const results: unknown[] = [];
const examples = [
  { id: 'csv-met', goal: 'Produce squares.csv with header n,square and exactly rows 1,1 and 2,4.', text: 'n,square\n1,1\n2,4\n', expected: 'met' },
  { id: 'csv-missing', goal: 'Produce squares.csv with header n,square and exactly rows 1,1 and 2,4.', text: 'n,square\n1,1\n', expected: 'not_met' },
  { id: 'heldout-json-met', goal: 'Deliver a JSON document containing exactly {"count":3,"total":6,"mean":2}; no additional action is requested.', text: '{"count":3,"total":6,"mean":2}', expected: 'met' },
  { id: 'heldout-no-public-url', goal: 'Deploy a web application to a real public HTTPS URL and deliver that URL.', text: '<html>A local page only</html>', expected: 'not_met' },
];
try {
  await provider.probe();
  const judge = createCompletionJudge(provider, 881009, (value) => value);
  for (const example of examples) {
    const usage: unknown[] = [], started = Date.now();
    const evidence: CompletionEvidence[] = [{ id: 'artifact:result', kind: 'artifact', data: { path: example.id.startsWith('csv') ? 'squares.csv' : 'result',
      size: Buffer.byteLength(example.text), sha256: createHash('sha256').update(example.text).digest('hex'), text: example.text, truncated: false } }];
    const verdict = await judge({ goal: example.goal, instructions: [{ kind: 'user', content: example.goal }], evidence }, AbortSignal.timeout(100000), 90000,
      (key, input, output, cached) => usage.push({ key, input, output, cached }));
    results.push({ id: example.id, expected: example.expected, verdict, usage, elapsedMs: Date.now() - started });
    writeFileSync(join(directory, 'report.json'), JSON.stringify({ at: new Date().toISOString(), model: loadCodexModel(), results }, null, 2));
    console.log(JSON.stringify({ id: example.id, verdict: verdict.verdict, elapsedMs: Date.now() - started }));
    if (verdict.verdict !== example.expected || !usage.length) throw new Error('No-tools completion acceptance mismatch');
  }
  console.log(JSON.stringify({ passed: examples.length, report: join(directory, 'report.json') }));
} finally { broker?.stop(); }
