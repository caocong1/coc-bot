/** Evaluation-only WSL inspection. No production route and no rule/body export. */
import { resolve } from 'path';
import { chatGuidanceCatalog, promptSha256 } from '../../src/chat/ChatPrompts';
import type { WorkerSpec } from '../../src/chat/harness/TaskTypes';

export interface NativeRuleAudit {
  groupId: number; role: string; sessionId: string; complete: boolean; guidanceValid: boolean;
  nativeFrames: Array<{ bytes: number; sha256: string; truncated: boolean }>;
  guidance: Array<{ module: string; bytes: number; sha256: string; valid: boolean }>;
  error?: string;
}

export function nativeRulesVerified(audits: NativeRuleAudit[], requiredModules: string[] = [], requireChat = false): boolean {
  const loaded = audits.flatMap((item) => item.guidance.filter((entry) => entry.valid).map((entry) => entry.module));
  return audits.length > 0 && (!requireChat || audits.some((item) => item.role === 'chat'))
    && audits.every((item) => item.complete && item.guidanceValid) && requiredModules.every((name) => loaded.includes(name));
}

async function command(args: string[], input?: string): Promise<string> {
  const child = Bun.spawn(args, { stdin: input === undefined ? 'ignore' : 'pipe', stdout: 'pipe', stderr: 'pipe' });
  if (input !== undefined && child.stdin) { child.stdin.write(input); child.stdin.end(); }
  const timer = setTimeout(() => child.kill(), 15_000);
  try {
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (code !== 0) throw new Error(`native规则审计失败 (${code}): ${stderr.slice(-1000)}`);
    return stdout.trim();
  } finally { clearTimeout(timer); }
}

export async function auditNativeRules(distro: string, spec: WorkerSpec, sessionId: string, rules: string): Promise<NativeRuleAudit> {
  const base = { groupId: spec.groupId, role: spec.role ?? 'task', sessionId };
  try {
    const helper = await command(['wsl.exe', '-d', distro, '--', 'wslpath', '-a', resolve(import.meta.dir, 'sandbox/audit-rules.py').replaceAll('\\', '/')]);
    const catalog = chatGuidanceCatalog();
    const modules = Object.fromEntries(catalog.modules.map(({ id, sha256, bytes }) => [id, { sha256, bytes, revision: catalog.revision }]));
    const result = JSON.parse(await command(['wsl.exe', '-d', distro, '--', 'python3', helper,
      '--group', String(spec.groupId), '--task', spec.taskId, '--session', sessionId,
      '--sha256', promptSha256(rules), '--bytes', String(Buffer.byteLength(rules))], JSON.stringify(modules)));
    return { ...base, ...result };
  } catch (error) {
    return { ...base, complete: false, guidanceValid: false, nativeFrames: [], guidance: [], error: error instanceof Error ? error.message : String(error) };
  }
}
