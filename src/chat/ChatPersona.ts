/**
 * 人设与情绪
 *
 * 人设分两层，各自有版本历史、可回滚：
 * - core（身份/底线）：管理员设定，scope = 'core:global' 或 'core:group:<id>'（群级覆盖）
 * - self（相处心得）：AI 根据成长 skill 维护，scope = 'self:group:<id>'
 *
 * 情绪：保留 AI 上次记录的状态和时间，是否变化由模型结合上下文判断。
 */

import type { ChatStore } from './ChatStore';
import { BASELINE_MOOD, type MoodState, type PersonaVersion } from './ChatTypes';
import { defaultSelfPersona, defaultCorePersona } from './PromptBuilder';

const SELF_PERSONA_MAX_CHARS = 1500;
const CORE_PERSONA_MAX_CHARS = 3000;

export class ChatPersona {
  constructor(private readonly store: ChatStore) {}

  getCore(groupId: number, botName: string): PersonaVersion {
    return this.store.getPersona(`core:group:${groupId}`)
      ?? this.store.getPersona('core:global')
      ?? { id: 0, scope: 'core:global', content: defaultCorePersona(botName), author: 'default', reason: '默认人设', createdAt: new Date(0).toISOString() };
  }

  getSelf(groupId: number): PersonaVersion {
    return this.store.getPersona(`self:group:${groupId}`)
      ?? { id: 0, scope: `self:group:${groupId}`, content: defaultSelfPersona(), author: 'default', reason: '初始', createdAt: new Date(0).toISOString() };
  }

  setCore(scope: 'global' | number, content: string, reason: string): PersonaVersion {
    const text = content.trim();
    if (!text) throw new Error('人设不能为空');
    if (text.length > CORE_PERSONA_MAX_CHARS) throw new Error(`人设太长（上限 ${CORE_PERSONA_MAX_CHARS} 字）`);
    return this.store.addPersonaVersion(scope === 'global' ? 'core:global' : `core:group:${scope}`, text, 'admin', reason);
  }

  /** AI 修改自我认知。返回错误信息或 null。 */
  editSelf(groupId: number, content: string, reason: string): { ok: true; version: PersonaVersion } | { ok: false; error: string } {
    const text = content.trim();
    if (!text) return { ok: false, error: '内容不能为空' };
    if (!reason.trim()) return { ok: false, error: '必须写明修改理由' };
    if (text.length > SELF_PERSONA_MAX_CHARS) return { ok: false, error: `太长了（上限 ${SELF_PERSONA_MAX_CHARS} 字），请精炼` };
    const scope = `self:group:${groupId}`;
    return { ok: true, version: this.store.addPersonaVersion(scope, text, 'self', reason.trim()) };
  }

  /** 回滚到某个历史版本（以新版本的形式写入，历史不丢） */
  rollback(versionId: number, groupId: number): PersonaVersion {
    const target = this.store.getPersonaVersion(versionId);
    if (!target) throw new Error(`找不到版本 #${versionId}`);
    const allowed = ['core:global', `core:group:${groupId}`, `self:group:${groupId}`];
    if (!allowed.includes(target.scope)) throw new Error('该版本不属于本群');
    return this.store.addPersonaVersion(target.scope, target.content, 'admin', `回滚到 #${versionId}`);
  }

  history(groupId: number, limit = 8): PersonaVersion[] {
    const all = [
      ...this.store.listPersonaVersions('core:global', limit),
      ...this.store.listPersonaVersions(`core:group:${groupId}`, limit),
      ...this.store.listPersonaVersions(`self:group:${groupId}`, limit),
    ];
    return all.sort((a, b) => b.id - a.id).slice(0, limit);
  }
}

/** 上次情绪记录，不由程序模拟消气或重置心情。 */
export function recordedMood(stored: MoodState): MoodState {
  return { ...(stored.updatedAt ? stored : BASELINE_MOOD) };
}

export function clampMood(input: { valence: number; arousal: number; label: string; cause: string }): MoodState {
  return {
    valence: Math.max(-1, Math.min(1, Number(input.valence) || 0)),
    arousal: Math.max(0, Math.min(1, Number(input.arousal) || 0)),
    label: String(input.label || '平静').slice(0, 12),
    cause: String(input.cause || '').slice(0, 60),
    updatedAt: new Date().toISOString(),
  };
}
