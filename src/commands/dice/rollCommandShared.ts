import type { CommandContext } from '../CommandRegistry';
import type { RollResult } from '../../rules/dice/DiceEngine';
import { formatRollDisplay } from '../../rules/dice/RollFormatter';

export function isDiceExpression(arg: string): boolean {
  if (/^\d+$/.test(arg)) return true;
  if (/^\d*d\d/i.test(arg)) return true;
  if (/^\d+[+\-*/]\d+/.test(arg)) return true;
  if (/^[\d+\-*/().dkKhHlLpPbB]+$/i.test(arg) && /\d/.test(arg)) return true;
  return false;
}

export function extractDiceExpr(args: string[]): string {
  for (const arg of args) {
    if (isDiceExpression(arg)) return arg;
  }
  return '';
}

export function extractReason(args: string[]): string {
  return args.filter(arg => !isDiceExpression(arg)).join(' ');
}

export function rollSpeakerName(ctx: CommandContext): string {
  return ctx.senderName ?? String(ctx.userId);
}

export function formatRollPrefix(name: string, reason?: string): string {
  if (reason) return `🎲 ${name}「${reason}」`;
  return `🎲 ${name}`;
}

export function formatSimpleRollMessage(name: string, display: string, reason?: string): string {
  return `${formatRollPrefix(name, reason)}掷出了 ${display}`;
}

export function formatBonusRollMessage(
  name: string,
  label: string,
  result: RollResult,
  reason?: string,
): string {
  return `${formatRollPrefix(name, reason)}${label}: ${result.detail} = ${result.total}`;
}

export function formatMultiRollMessage(
  name: string,
  diceExpr: string,
  repeat: number,
  results: RollResult[],
  reason?: string,
): string {
  const lines = results.map((r, i) => `  #${i + 1}: ${formatRollDisplay(r)}`);
  return `${formatRollPrefix(name, reason)}${diceExpr} ×${repeat}:\n${lines.join('\n')}`;
}
