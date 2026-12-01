/** Byte limits include base64 expansion; stdin is still sent in 64 KiB chunks. */
export const MAX_ACP_INPUT_BYTES = 48 * 1024 ** 2;
export const MAX_CONTROL_MESSAGE_BYTES = 16 * 1024 ** 2;

/** Chat workers live across turns and can return image bytes in tool updates. */
export function workerOutputLimit(base: number, role?: string): number {
  return role === 'chat' ? Math.max(base, 64 * 1024 ** 2) : base;
}
