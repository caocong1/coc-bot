/** App-server image items contain base64; ACP progress must only carry metadata. */
export const CODEX_OUTPUT_FRAME_CHARS = 32 * 1024 ** 2;
// Match the ACP input budget: a single 10 MiB image already exceeds 8 Mi characters in base64.
export const CODEX_INPUT_FRAME_CHARS = 48 * 1024 ** 2;

export async function readCodexJsonLines(
  stream: AsyncIterable<Uint8Array>,
  consume: (value: Record<string, any>) => void,
  maxFrameChars = CODEX_OUTPUT_FRAME_CHARS,
): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = '';
  const parse = (line: string) => {
    if (line.length > maxFrameChars) throw new Error(`Codex frame exceeded ${maxFrameChars} character limit`);
    if (line.trim()) consume(JSON.parse(line));
  };
  for await (const chunk of stream) {
    buffer += decoder.decode(chunk, { stream: true });
    let end: number;
    while ((end = buffer.indexOf('\n')) >= 0) {
      parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
    }
    if (buffer.length > maxFrameChars) throw new Error(`Codex frame exceeded ${maxFrameChars} character limit`);
  }
  parse(buffer + decoder.decode());
}

export function codexToolMetadata(item: Record<string, any>): Record<string, unknown> {
  if (item.type !== 'imageGeneration') return item;
  // The actual image is saved by Codex and retrieved through the artifact API.
  // Forwarding its base64 would also exceed the ACP/Broker output quotas.
  return {
    type: item.type, id: item.id, status: item.status,
    revisedPrompt: item.revisedPrompt, savedPath: item.savedPath, failure: item.failure,
    resultChars: typeof item.result === 'string' ? item.result.length : 0,
  };
}
