/**
 * 属性录入命令：.st
 *
 * 支持格式：
 *  .st 力量:50 体质:55 体型:65       批量录入（冒号/空格）
 *  .st 力量60体质65体型60           直接拼接（无空格）
 *  .st hp-1                         增减
 *  .st san+1d6                      掷骰增减
 *  .st show                         显示所有
 *  .st show 侦查                   显示指定
 *  .st del 侦查                    删除属性
 *  .st clr                          清空
 *  .st export                       导出
 */

import type { CommandHandler, CommandContext, CommandResult } from '../CommandRegistry';
import type { ParsedCommand } from '../CommandParser';
import type { CharacterStore } from './CharacterStore';
import { roll } from '../../rules/dice/DiceEngine';

export class StCommand implements CommandHandler {
  name = 'st';
  description = '属性管理：.st 力量:50 / .st hp-1 / .st show / .st export';

  private store: CharacterStore;
  constructor(store: CharacterStore) { this.store = store; }

  async handle(ctx: CommandContext, cmd: ParsedCommand): Promise<CommandResult> {
    const sub = cmd.args[0]?.toLowerCase();

    // show
    if (sub === 'show') {
      return this.showAttributes(ctx, cmd.args.slice(1).join(''));
    }
    // del
    if (sub === 'del') {
      return this.deleteAttribute(ctx, cmd.args.slice(1).join(''));
    }
    // clr
    if (sub === 'clr') {
      return this.clearAttributes(ctx);
    }
    // export
    if (sub === 'export') {
      return this.exportAttributes(ctx);
    }

    // 录入或增减
    return this.setAttributes(ctx, cmd.rawArgs);
  }

  private ensureCharacter(ctx: CommandContext) {
    let c = this.store.getActiveCharacter(ctx.userId, ctx.groupId);
    if (!c) {
      c = this.store.create(ctx.userId, ctx.senderName ?? `调查员${ctx.userId}`);
    }
    return c;
  }

  private showAttributes(ctx: CommandContext, skillName: string): CommandResult {
    const c = this.store.getActiveCharacter(ctx.userId, ctx.groupId);
    if (!c) return { text: '未找到角色卡。使用 .st 录入属性或 .pc new 创建角色卡。' };

    if (skillName) {
      const val = c.skills[skillName] ??
        (c.attributes as Record<string, number>)[skillName] ??
        (c.derived as Record<string, unknown>)[skillName];
      return { text: val !== undefined ? `${c.name} 的 ${skillName}: ${val}` : `未找到属性: ${skillName}` };
    }

    const attrs = Object.entries({
      力量: c.attributes.str, 体质: c.attributes.con, 体型: c.attributes.siz,
      敏捷: c.attributes.dex, 外貌: c.attributes.app, 智力: c.attributes.int,
      意志: c.attributes.pow, 教育: c.attributes.edu,
    }).filter(([, v]) => v > 0).map(([k, v]) => `${k}:${v}`).join(' ');

    const derived = `HP:${c.derived.hp} MP:${c.derived.mp} SAN:${c.derived.san} 幸运:${c.derived.luck}`;

    const nonDefault = Object.entries(c.skills)
      .filter(([, v]) => v > 0)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}:${v}`)
      .join(' ');

    return { text: `${c.name} 的属性:\n${attrs}\n${derived}\n${nonDefault}` };
  }

  private deleteAttribute(ctx: CommandContext, name: string): CommandResult {
    const c = this.ensureCharacter(ctx);
    if (this.store.deleteSkill(c.id, name)) {
      return { text: `已删除: ${name}` };
    }
    return { text: `未找到属性: ${name}` };
  }

  private clearAttributes(ctx: CommandContext): CommandResult {
    const c = this.store.getActiveCharacter(ctx.userId, ctx.groupId);
    if (c) {
      this.store.delete(c.id);
    }
    return { text: '角色卡已清空。' };
  }

  private exportAttributes(ctx: CommandContext): CommandResult {
    const c = this.store.getActiveCharacter(ctx.userId, ctx.groupId);
    if (!c) return { text: '未找到角色卡。' };
    return { text: this.store.exportSt(c.id) };
  }

  private setAttributes(ctx: CommandContext, raw: string): CommandResult {
    const c = this.ensureCharacter(ctx);
    const entries = this.parseStEntries(raw);

    if (entries.length === 0) {
      return { text: '格式：.st 力量:50 体质:55 或 .st hp-1' };
    }

    const changes: string[] = [];

    console.log(`[StCommand] setAttributes entries:`, JSON.stringify(entries));

    for (const entry of entries) {
      if (entry.delta !== undefined) {
        let delta = entry.delta;
        if (entry.diceExpr) {
          delta = roll(entry.diceExpr).total * (entry.delta < 0 ? -1 : 1);
        }
        const oldVal = c.skills[entry.name] ??
          (c.derived as Record<string, number>)[entry.name] ?? 0;
        const newVal = this.store.modifySkill(c.id, entry.name, delta);
        console.log(`[StCommand]   delta entry: name="${entry.name}" oldVal=${oldVal} newVal=${newVal}`);
        changes.push(`${entry.name}: ${oldVal} → ${newVal} (${delta >= 0 ? '+' : ''}${delta})`);
      } else if (entry.value !== undefined) {
        console.log(`[StCommand]   value entry: name="${entry.name}" value=${entry.value}`);
        changes.push(`${entry.name}:${entry.value}`);
      }
    }

    // 批量设置（非增减的）
    const setEntries = entries
      .filter(e => e.value !== undefined && e.delta === undefined)
      .map(e => ({ name: e.name, value: e.value! }));
    if (setEntries.length > 0) {
      this.store.batchSet(c.id, setEntries);
    }

    return { text: `${c.name} 属性录入完成，本次录入了 ${changes.length} 条数据\n${changes.join('\n')}` };
  }

  private parseStEntries(raw: string): Array<{
    name: string;
    value?: number;
    delta?: number;
    diceExpr?: string;
  }> {
    const results: Array<{
      name: string; value?: number; delta?: number; diceExpr?: string;
    }> = [];

    console.log('[StCommand] parseStEntries raw:', JSON.stringify(raw));

    // 1. 无空格格式：力量60str60敏捷65dex65会计5...
    //    字符遍历贪婪解析，所有已知属性/技能名及其别名
    //    别名 → canonical name 映射，用于去重
    const aliasToCanonical: Record<string, string> = {
      // 基础属性
      '力量': '力量', 'str': '力量', 'STR': '力量',
      '敏捷': '敏捷', 'dex': '敏捷', 'DEX': '敏捷',
      '意志': '意志', 'pow': '意志', 'POW': '意志',
      '体质': '体质', 'con': '体质', 'CON': '体质',
      '外貌': '外貌', 'app': '外貌', 'APP': '外貌',
      '教育': '教育', 'edu': '教育', 'EDU': '教育',
      '体型': '体型', 'siz': '体型', 'SIZ': '体型',
      '智力': '智力', '灵感': '智力', 'int': '智力', 'INT': '智力',
      // 派生属性
      'san': '理智', 'SAN': '理智', 'san值': '理智', '理智': '理智', '理智值': '理智',
      '幸运': '幸运', '运气': '幸运', 'luck': '幸运', 'LUCK': '幸运',
      'mp': 'MP', 'MP': 'MP', '魔法': 'MP', '魔法值': 'MP',
      'hp': 'HP', 'HP': 'HP', '体力': 'HP', '生命值': 'HP',
      // 技能
      '会计': '会计', '人类学': '人类学', '估价': '估价', '考古学': '考古学',
      '文学': '文学', '艺术': '文学', '取悦': '取悦', '魅惑': '取悦',
      '攀爬': '攀爬', '计算机': '计算机', '计算机使用': '计算机',
      '电脑': '计算机', '电脑使用': '计算机',
      '信用': '信用评级', '信誉': '信用评级', '信用评级': '信用评级', '信誉评级': '信用评级',
      '克苏鲁': '克苏鲁神话', '克苏鲁神话': '克苏鲁神话', 'cm': '克苏鲁神话', 'CM': '克苏鲁神话',
      '乔装': '乔装', '闪避': '闪避', 'dodge': '闪避', 'DODGE': '闪避',
      '汽车': '汽车驾驶', '驾驶': '汽车驾驶', '汽车驾驶': '汽车驾驶',
      '电气维修': '电气维修', '电气': '电气维修', '电子学': '电子学',
      '话术': '话术', '斗殴': '斗殴', '格斗': '斗殴',
      '手枪': '射击(手枪)', '射击': '射击(手枪)', '射击(手枪)': '射击(手枪)',
      '急救': '急救', '历史': '历史', '恐吓': '恐吓', '跳跃': '跳跃',
      '母语': '母语', '法律': '法律',
      '图书馆': '图书馆使用', '图书馆使用': '图书馆使用',
      '聆听': '聆听', '开锁': '锁匠', '撬锁': '锁匠', '锁匠': '锁匠',
      '机械维修': '机械维修', '医学': '医学',
      '博物学': '博物学', '自然学': '博物学', '领航': '导航', '导航': '导航',
      '神秘学': '神秘学', '神秘': '神秘学',
      '重型操作': '重型操作', '重型机械': '重型操作', '操作重型机械': '重型操作', '重型': '重型操作',
      '说服': '说服', '船只': '船只', '船': '船只', '精神分析': '精神分析',
      '心理学': '心理学', '骑术': '骑术', '妙手': '妙手', '潜行': '潜行',
      '侦查': '侦查', '侦察': '侦查', '搜索': '侦查', '生存': '生存',
      '游泳': '游泳', '投掷': '投掷', '追踪': '追踪', '驯兽': '驯兽',
      '潜水': '潜水', '爆破': '爆破', '读唇': '读唇', '催眠': '催眠', '炮术': '炮术',
    };
    const sortedAliases = Object.keys(aliasToCanonical).sort((a, b) => b.length - a.length);

    {
      const seen = new Set<string>(); // 去重：同名别名的多条录入只保留第一个
      let i = 0;
      while (i < raw.length) {
        if (/\s/.test(raw[i])) { i++; continue; }
        let matched = false;
        for (const alias of sortedAliases) {
          if (raw.slice(i, i + alias.length) === alias) {
            let numEnd = i + alias.length;
            while (numEnd < raw.length && /\d/.test(raw[numEnd])) numEnd++;
            if (numEnd > i + alias.length) {
              const canonical = aliasToCanonical[alias];
              if (!seen.has(canonical)) {
                seen.add(canonical);
                const value = parseInt(raw.substring(i + alias.length, numEnd));
                if (!isNaN(value)) {
                  console.log(`[StCommand]   match: alias="${alias}" canonical="${canonical}" value=${value}`);
                  results.push({ name: canonical, value });
                }
              }
              i = numEnd;
              matched = true;
              break;
            }
          }
        }
        if (!matched) i++;
      }
    }

    console.log(`[StCommand] parseStEntries results:`, JSON.stringify(results));

    // 2. 标准格式：力量:50 / str+5 / dex-1d6
    const pattern = /([^\s:+\-]+)\s*[:：]\s*(\d+)|([^\s:+\-]+)\s*([+\-])\s*(\d+[dD]\d+|\d+)/g;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(raw)) !== null) {
      if (match[1] !== undefined && match[2] !== undefined) {
        results.push({ name: match[1], value: parseInt(match[2]) });
      } else if (match[3] !== undefined && match[4] !== undefined && match[5] !== undefined) {
        const isDice = /[dD]/.test(match[5]);
        const sign = match[4] === '+' ? 1 : -1;
        if (isDice) {
          results.push({ name: match[3], delta: sign, diceExpr: match[5] });
        } else {
          results.push({ name: match[3], delta: sign * parseInt(match[5]) });
        }
      }
    }

    return results;
  }
}
