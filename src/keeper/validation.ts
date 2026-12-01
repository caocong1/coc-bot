export function record(value: unknown, label = 'object'): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} 必须是对象`);
  return value as Record<string, unknown>;
}
export function exact(value: unknown, keys: string[], label = 'object'): Record<string, unknown> {
  const obj = record(value, label);
  const unknown=Object.keys(obj).filter(key=>!keys.includes(key));
  if (unknown.length) throw new Error(`${label} 有未知字段：${JSON.stringify(unknown).slice(0,240)}`);
  return obj;
}
export function str(value: unknown, label = 'text', max = 6000): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(`${label} 为空或超出 ${max} 字符`);
  return value.trim();
}
export function integer(value: unknown, min: number, max: number, label = 'number'): number {
  if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) throw new Error(`${label} 必须为 ${min}..${max} 整数`);
  return value as number;
}
export function list(value: unknown, label = 'array', max = 100): unknown[] {
  if (!Array.isArray(value) || value.length > max) throw new Error(`${label} 必须是至多 ${max} 项的数组`);
  return value;
}
export function strings(value: unknown, label = 'strings', max = 100): string[] {
  return list(value, label, max).map(v => str(v, label));
}
export function oneOf<T extends string>(value: unknown, choices: readonly T[], label = 'enum'): T {
  if (!choices.includes(value as T)) throw new Error(`${label} 取值无效`);
  return value as T;
}
export function bool(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new Error('必须是 boolean');
  return value;
}
export function json(text: string): unknown {
  if (text.length > 180_000) throw new Error('模型输出超限');
  const body = text.trim().replace(/^```(?:json)?\s*\n?/, '').replace(/\n?```$/, '');
  return JSON.parse(body);
}
/** Recover only redundant final object closings. Never repair fields, strings or truncate trailing text. */
export function transactionObject(text:string):{value:Record<string,unknown>;removedClosings:number} {
  try{return {value:record(json(text)),removedClosings:0};}catch(original){
    if(text.length>180_000)throw original;
    let body=text.trim().replace(/^```(?:json)?\s*\n?/,'').replace(/\n?```$/,'');
    if(!body.startsWith('{'))throw original;
    for(let removedClosings=1;removedClosings<=2;removedClosings++){
      if(!body.endsWith('}'))break;body=body.slice(0,-1).trimEnd();
      try{return {value:record(JSON.parse(body)),removedClosings};}catch{}
    }
    throw original;
  }
}
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(',')}}`;
  return JSON.stringify(value);
}
