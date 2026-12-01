/** Isolated stdio MCP transport. Scope and authority are held by the supervisor. */
export {};
let buffer = '';
for await (const chunk of Bun.stdin.stream()) {
  buffer += new TextDecoder().decode(chunk);
  if (buffer.length > 256 * 1024) throw new Error('MCP input exceeded limit');
  let end: number;
  while ((end = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
    if (!line.trim()) continue;
    const request = JSON.parse(line);
    void (async () => {
      try {
        const response = await fetch('http://localhost/', { unix: '/run/control.sock', method: 'POST',
          headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...request, _scope: process.argv[2] || 'harness' }),
          // Chat local TTS can take up to 900s; the host turn can cancel it earlier.
          signal: AbortSignal.timeout(process.argv[2] === 'chat' ? 950_000 : 175_000) });
        if (!response.ok) throw new Error('Run control lease unavailable');
        const result = await response.json();
        if (request.id !== undefined) process.stdout.write(JSON.stringify(result) + '\n');
      } catch (error) {
        if (request.id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id,
          error: { code: -32000, message: error instanceof Error ? error.message : 'Control call failed' } }) + '\n');
      }
    })();
  }
}
