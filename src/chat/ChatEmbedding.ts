/** 群聊记忆的本地向量后端，独立于知识库和聊天模型的云端配置。 */
import { createHash } from 'crypto';
import { OllamaClient } from '../ai/providers/clients/OllamaClient';
import { readChatPrompt } from './ChatPrompts';
import type { Embedder } from './ChatMemory';

export function createChatEmbedder(): Embedder | null {
  const mode = process.env.CHAT_MEMORY_EMBEDDING?.trim() || 'ollama';
  if (mode === 'off') return null;
  if (mode !== 'ollama') throw new Error('CHAT_MEMORY_EMBEDDING 只支持 ollama / off');
  const model = process.env.CHAT_MEMORY_MODEL?.trim() || 'qwen3-embedding:0.6b';
  const baseUrl = process.env.CHAT_MEMORY_OLLAMA_URL?.trim() || 'http://127.0.0.1:11435';
  const numGpu = Number(process.env.CHAT_MEMORY_NUM_GPU ?? '0');
  if (!Number.isInteger(numGpu) || numGpu < -1) throw new Error('CHAT_MEMORY_NUM_GPU 必须是 -1 或非负整数');
  const instruction = readChatPrompt('memoryQuery');
  const dimensions = 1024;
  const client = new OllamaClient({
    id: 'chat-memory-local', type: 'ollama', name: '群聊本地记忆',
    enabled: true, authType: 'none', credentials: {}, credentialsEncrypted: null,
    providerOptionsJson: '{}', sortOrder: 0, createdAt: 0, updatedAt: 0,
  }, baseUrl, {
    keepAlive: '5m', embeddingNumGpu: numGpu, embeddingContextLength: 2048,
  });
  // 索引隔离依据：模型、端点、维度和查询指令。旧/其他模型的向量不混算。
  const key = createHash('sha256').update(JSON.stringify({ model, baseUrl, dimensions, instruction })).digest('hex');
  console.log(`[ChatMemory] 本地向量：${model} / ${dimensions}维 / ${numGpu === 0 ? 'CPU' : 'GPU可用'}；按需检索`);
  return {
    key,
    embed: (texts, purpose) => client.embed(
      purpose === 'query' ? texts.map((text) => `Instruct: ${instruction}\nQuery: ${text}`) : texts,
      { model, dimensions },
    ),
  };
}
