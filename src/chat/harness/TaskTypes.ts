import type { ThinkingLevel } from '../ChatTypes';

export type TaskState = 'queued' | 'running' | 'waiting_input' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted' | 'expired';
export interface AgentTask {
  id: string; groupId: number; ownerId: number; sourceMessageId: string; requestKey: string;
  goal: string; context: string; state: TaskState; revision: number; effort: ThinkingLevel;
  runId: string | null; sessionId: string | null; startedAt: number | null;
  budgetMs: number; spentMs: number; expiresAt: number; createdAt: number; updatedAt: number;
  question: string | null; result: string | null; error: string | null;
  notificationVersion: number; observedVersion: number;
  engine?: 'swe' | 'codex'; parentId?: string | null; rootId?: string; tokenBudget?: number; tokensUsed?: number;
}
export interface TaskReceipt { id: string; version: number }
export interface TaskEvent { id: number; taskId: string; runId: string | null; kind: string; payload: string; createdAt: number }
export interface TaskFile { path: string; name: string; size: number }
export interface TaskArtifact { id: string; taskId: string; name: string; relativePath?: string; size: number; sha256: string; filePath: string }
export interface WorkerSpec { groupId: number; taskId: string; runId: string; timeoutMs: number;
  engine?: 'swe' | 'codex'; role?: 'task' | 'chat' | 'review' | 'judge'; model?: string }
export interface WorkerFiles {
  list(spec: WorkerSpec): Promise<TaskFile[]>;
  read(spec: WorkerSpec, path: string): Promise<Uint8Array>;
}
export interface TaskOutcome { status: 'completed' | 'waiting_input'; summary: string; question?: string }
export interface PublicPage {
  url: string; title: string; status?: number; warning?: string; tree: string;
  /** 实际 DOM 中的候选地址与标签；标签和来源页不证明图片画面已核实。 */
  images?: Array<{ url: string; alt: string; sourceUrl?: string; kind: 'original' | 'page' | 'preview' }>;
}
export const TASK_FINISHED: TaskState[] = ['succeeded', 'failed', 'cancelled', 'interrupted', 'expired'];
