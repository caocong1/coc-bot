import type { Subprocess } from 'bun';
import { MAX_ACP_INPUT_BYTES, MAX_CONTROL_MESSAGE_BYTES } from './WorkerLimits';

/** Owns a helper's pipes, deadline and pending writes until its consumer finishes. */
export class WorkerProcess {
  readonly abort = new AbortController();
  private readonly readers = new Set<{ cancel(): Promise<void> }>();
  private readonly pending: Array<{ text: string; bytes: number; resolve(): void; reject(error: Error): void }> = [];
  private pendingBytes = 0;
  private writing = false;
  private ended = false;
  private killTimer?: ReturnType<typeof setTimeout>;
  private readonly deadline: ReturnType<typeof setTimeout>;
  constructor(readonly proc: Subprocess<'pipe', 'pipe', 'pipe'>, timeoutMs: number,
    private readonly inputLimit = MAX_ACP_INPUT_BYTES * 2 + MAX_CONTROL_MESSAGE_BYTES,
    private readonly graceMs = 3000) {
    this.deadline = setTimeout(() => this.stop(new Error('Worker 执行期限已到')), timeoutMs);
    this.deadline.unref();
    void proc.exited.then(() => { if (this.killTimer) clearTimeout(this.killTimer); }, () => this.stop(new Error('Worker 进程退出失败')));
  }
  write(text: string): Promise<void> {
    this.abort.signal.throwIfAborted();
    const bytes = Buffer.byteLength(text);
    if (this.pending.length >= 1024 || this.pendingBytes + bytes > this.inputLimit) throw new Error('Worker 待写入内容超限');
    this.pendingBytes += bytes;
    const result = new Promise<void>((resolve, reject) => this.pending.push({ text, bytes, resolve, reject }));
    void this.flush();
    return result;
  }
  private async flush() {
    if (this.writing) return;
    this.writing = true;
    try {
      while (this.pending.length) {
        const item = this.pending[0];
        try {
          this.abort.signal.throwIfAborted();
          await this.proc.stdin.write(item.text);
          await this.proc.stdin.flush();
          item.resolve();
        } catch (error) {
          item.reject(error instanceof Error ? error : new Error('Worker 写入失败'));
          this.stop(error instanceof Error ? error : new Error('Worker 写入失败'));
        } finally {
          // stop() may already have rejected and removed all queued items.
          if (this.pending[0] === item) { this.pending.shift(); this.pendingBytes -= item.bytes; }
        }
      }
    } finally { this.writing = false; }
  }
  async *read(stream: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
    const reader = stream.getReader(); this.readers.add(reader);
    try {
      for (;;) {
        this.abort.signal.throwIfAborted();
        const { done, value } = await reader.read();
        this.abort.signal.throwIfAborted();
        if (done) return;
        yield value;
      }
    } finally {
      this.readers.delete(reader);
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
  async waitForExit(): Promise<number> {
    const signal = this.abort.signal;
    signal.throwIfAborted();
    let aborted!: () => void;
    const cancellation = new Promise<never>((_, reject) => {
      aborted = () => reject(signal.reason);
      signal.addEventListener('abort', aborted, { once: true });
    });
    try { return await Promise.race([this.proc.exited, cancellation]); }
    finally { signal.removeEventListener('abort', aborted); }
  }
  endInput() {
    if (this.ended) return;
    this.ended = true;
    try { void Promise.resolve(this.proc.stdin.end()).catch(() => {}); } catch { /* already closed */ }
  }
  stop(error = new Error('Worker 已停止')) {
    if (this.abort.signal.aborted) return;
    clearTimeout(this.deadline);
    this.abort.abort(error);
    for (const item of this.pending.splice(0)) item.reject(error);
    this.pendingBytes = 0;
    this.endInput();
    for (const reader of this.readers) void reader.cancel().catch(() => {});
    // Pipes without an active consumer also need explicit cancellation on failure.
    for (const stream of [this.proc.stdout, this.proc.stderr]) if (!stream.locked) void stream.cancel().catch(() => {});
    if (this.proc.exitCode === null) {
      this.killTimer = setTimeout(() => { if (this.proc.exitCode === null) { try { this.proc.kill(); } catch { /* exited */ } } }, this.graceMs);
      this.killTimer.unref();
    }
  }
  finish() {
    clearTimeout(this.deadline);
    this.stop();
  }
}
