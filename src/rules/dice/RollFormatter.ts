import type { RollResult } from './DiceEngine';

/**
 * 海豹骰/Dice! 惯例：`.r20` → `1d20`
 */
export function normalizeDiceExpression(expr: string): string {
  const trimmed = expr.trim();
  if (/^\d+$/.test(trimmed)) {
    return `1d${trimmed}`;
  }
  return trimmed;
}

/**
 * 将掷骰结果格式化为简洁可读的展示文本。
 * 单骰只显示点数；多骰/含 modifier 时展示展开式。
 */
export function formatRollDisplay(result: RollResult): string {
  const { groups, total, detail, input } = result;

  if (groups.length === 0) {
    return String(total);
  }

  if (groups.length === 1) {
    const g = groups[0];
    if (g.dice.length === 1 && !g.dice[0].dropped && input === g.expression) {
      return String(total);
    }
  }

  const simplified = detail.replace(/\[([\d+~~\-]+)=(\d+)\]/g, '$1');
  if (simplified === String(total)) {
    return String(total);
  }
  if (simplified.includes('=')) {
    return simplified;
  }
  return `${simplified}=${total}`;
}
