/**
 * 外发闸门：所有由 agent 发往群里的内容都要过这里（代码层强制）
 *
 * 这些是"耐久型"约束——管的是副作用与成本，不是说话风格：
 * - 泄密：命中本机环境变量里的密钥值或常见凭证格式 → 拒发
 * - 故障保险丝：每分钟条数上限、每轮条数上限（防 agent 失控刷屏；正常聊天碰不到，可在 .env 调大）
 * - @全体成员 → 拒发
 * 什么时候说话、要不要理别的 bot，全部由 agent 按提示词自己判断，这里不管。
 * 被拒时把原因返回给 agent，让它自己调整。
 */

import type { ChatStore } from './ChatStore';

const SECRET_ENV_KEY = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|COOKIE)/i;
const SECRET_PATTERNS: RegExp[] = [
  /sk-[A-Za-z0-9_-]{16,}/,
  /gh[pousr]_[A-Za-z0-9]{20,}/,
  /AKIA[0-9A-Z]{16}/,
  /xox[abprs]-[A-Za-z0-9-]{10,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}/,
];

export interface EgressLimits {
  maxPerMinute: number;
  maxPerTurn: number;
}

export class EgressGuard {
  private readonly secretValues: string[];
  private readonly sendLog = new Map<number, number[]>();

  constructor(private readonly store: ChatStore, private readonly limits: EgressLimits) {
    this.secretValues = Object.entries(process.env)
      .filter(([key, value]) => SECRET_ENV_KEY.test(key) && typeof value === 'string' && value.trim().length >= 8)
      .map(([, value]) => value!.trim());
  }

  checkContent(text: string): string | null {
    for (const secret of this.secretValues) {
      if (text.includes(secret)) return '内容包含本机密钥，已拦截。任何情况下都不要外发配置、密钥或系统信息。';
    }
    for (const pattern of SECRET_PATTERNS) {
      if (pattern.test(text)) return '内容疑似包含密钥/令牌，已拦截。';
    }
    if (/@全体成员|\[CQ:at,qq=all\]/.test(text)) return '不允许 @全体成员。';
    return null;
  }

  /** 发送前检查频率保险丝；返回拒绝原因或 null */
  checkRate(groupId: number, sentThisTurn: number): string | null {
    if (sentThisTurn >= this.limits.maxPerTurn) {
      return `本轮已发 ${sentThisTurn} 条，达到上限 ${this.limits.maxPerTurn}。先停一停，等大家回应。`;
    }
    const nowMs = Date.now();
    const recent = (this.sendLog.get(groupId) ?? []).filter((t) => nowMs - t < 60_000);
    this.sendLog.set(groupId, recent);
    if (recent.length >= this.limits.maxPerMinute) {
      return `一分钟内已发 ${recent.length} 条，达到上限。歇一会儿再说。`;
    }
    return null;
  }

  recordSend(groupId: number): void {
    const list = this.sendLog.get(groupId) ?? [];
    list.push(Date.now());
    this.sendLog.set(groupId, list);
  }
}
