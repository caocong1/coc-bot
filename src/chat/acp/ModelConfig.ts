import type { AcpConfigOption } from './AcpClient';
import type { ThinkingLevel } from '../ChatTypes';

const order = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
export function nearestThinking(available: string[], wanted: string): string | undefined {
  if (available.includes(wanted)) return wanted;
  return available.map((value) => ({ value, rank: order.indexOf(value) })).filter((v) => v.rank >= 0)
    .sort((a, b) => Math.abs(a.rank - order.indexOf(wanted)) - Math.abs(b.rank - order.indexOf(wanted)) || a.rank - b.rank)[0]?.value;
}
const thought = (options: AcpConfigOption[]) => options.find((o) => o.category === 'thought_level' || ['thought_level', 'effort'].includes(o.id));
const variantLevels = (options: AcpConfigOption[], family: string) => order.filter((level) => options.find((o) => o.id === 'model')?.options?.some((v) => v.value === `${family}-${level}`));

/** Old Devin exposes concrete model rows; newer ACP exposes family + thought_level. */
export function advertisedThinking(options: AcpConfigOption[], family: string): string[] {
  return thought(options)?.options?.map((v) => v.value) ?? variantLevels(options, family);
}
export function advertisedModel(options: AcpConfigOption[], family: string, effort: ThinkingLevel): string | undefined {
  const values = options.find((o) => o.id === 'model')?.options?.map((v) => v.value);
  if (!values) return undefined;
  if (values.includes(family)) return family;
  const level = nearestThinking(variantLevels(options, family), effort);
  if (level) return `${family}-${level}`;
  throw new Error(`Agent 未提供已配置模型 ${family}，禁止静默回退其他模型`);
}
export function thinkingSetting(options: AcpConfigOption[], family: string, effort: ThinkingLevel) {
  const option = thought(options);
  const level = nearestThinking(advertisedThinking(options, family), effort);
  if (!level) return null;
  return option ? { id: option.id, value: level, level, current: option.currentValue }
    : { id: 'model', value: `${family}-${level}`, level, current: options.find((o) => o.id === 'model')?.currentValue };
}
