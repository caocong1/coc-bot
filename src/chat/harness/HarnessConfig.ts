import { resolve } from 'path';
import { DEFAULT_DEVIN_MODEL } from '../ChatConfig';

export interface HarnessConfig {
  enabled: boolean; model: string; brokerUrl: string; tokenFile: string; artifactDir: string;
  concurrency: number; maxPending: number; runBudgetMs: number; retentionMs: number;
  maxArtifactBytes: number; maxArtifacts: number; maxOutputBytes: number;
  tokenBudget?: number;
}
const numberEnv = (key: string, fallback: number, min: number, max: number) => {
  const value = Number(process.env[key]);
  return Number.isSafeInteger(value) && value >= min && value <= max ? value : fallback;
};
export function loadHarnessConfig(dataDir: string): HarnessConfig {
  const brokerUrl = process.env.CHAT_WORKER_URL?.trim() || 'http://127.0.0.1:18276';
  const url = new URL(brokerUrl);
  // 这里只连接本机 Broker，不允许配置成明文公网控制通道。
  if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('CHAT_WORKER_URL 必须是本机回环 HTTP 地址');
  }
  return {
    enabled: process.env.CHAT_TASKS_ENABLED === 'true', model: process.env.CHAT_TASK_MODEL?.trim() || DEFAULT_DEVIN_MODEL, brokerUrl: url.origin,
    tokenFile: resolve(process.env.CHAT_WORKER_TOKEN_FILE || `${dataDir}/worker-broker.token`),
    artifactDir: resolve(`${dataDir}/artifacts`),
    concurrency: numberEnv('CHAT_TASK_CONCURRENCY', 2, 1, 4), maxPending: 30,
    runBudgetMs: numberEnv('CHAT_TASK_BUDGET_MS', 1_800_000, 10_000, 7_200_000),
    retentionMs: numberEnv('CHAT_TASK_RETENTION_MS', 86_400_000, 60_000, 7 * 86_400_000),
    maxArtifactBytes: 20 * 1024 * 1024, maxArtifacts: 64, maxOutputBytes: 4 * 1024 * 1024,
    tokenBudget: numberEnv('CHAT_TASK_TOKEN_BUDGET', 1_000_000, 10000, 10_000_000),
  };
}
