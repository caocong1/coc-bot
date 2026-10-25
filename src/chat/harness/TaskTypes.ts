import type { ThinkingLevel } from '../ChatTypes';

export type TaskState = 'queued' | 'running' | 'waiting_input' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted' | 'expired';
export interface AgentTask {
  id: string; groupId: number; ownerId: number; sourceMessageId: string; requestKey: string;
  goal: string; context: string; state: TaskState; revision: number; effort: ThinkingLevel;
  runId: string | null; sessionId: string | null; startedAt: number | null;
  budgetMs: number; spentMs: number; expiresAt: number; createdAt: number; updatedAt: number;
  question: string | null; result: string | null; error: string | null;
  notificationVersion: number; observedVersion: number;
}
export interface TaskReceipt { id: string; version: number }
export interface TaskEvent { id: number; taskId: string; runId: string | null; kind: string; payload: string; createdAt: number }
export interface TaskFile { path: string; name: string; size: number }
export interface TaskArtifact { id: string; taskId: string; name: string; relativePath?: string; size: number; sha256: string; filePath: string }
export interface WorkerSpec { groupId: number; taskId: string; runId: string; timeoutMs: number }
export interface WorkerFiles {
  list(spec: WorkerSpec): Promise<TaskFile[]>;
  read(spec: WorkerSpec, path: string): Promise<Uint8Array>;
}
export interface TaskOutcome { status: 'completed' | 'waiting_input'; summary: string; question?: string }
export const TASK_FINISHED: TaskState[] = ['succeeded', 'failed', 'cancelled', 'interrupted', 'expired'];
