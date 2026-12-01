export type HarnessErrorKind = 'input' | 'policy' | 'dependency' | 'unknown_effect' | 'internal';
/** Only deliberately public messages may cross the model-facing error boundary. */
export class HarnessError extends Error {
  constructor(readonly code: string, readonly kind: HarnessErrorKind, message: string, readonly retryable = false) { super(message); }
}
export function harnessErrorResult(error: unknown, incidentId: string) {
  const safe = error instanceof HarnessError ? error : new HarnessError('INTERNAL_ERROR', 'internal', '工具内部失败；保留当前状态并用错误编号查询，不要盲目重复有副作用的操作');
  return { code: safe.code, category: safe.kind, message: safe.message, retryable: safe.retryable, incident_id: incidentId };
}
