/** Quality is the default. These are resource/cancellation bounds, not response-time targets. */
export const KEEPER_QUALITY = Object.freeze({
  primaryMs: 10 * 60_000,
  codexMs: 5 * 60_000, // Existing shared Codex contract; no Keeper-only 90-second truncation.
  callMs: 16 * 60_000, // Allows an actual primary failure followed by the configured fallback.
  turnMs: 30 * 60_000,
  sourceReads: 6,
  candidateAttempts: 5,
  effort: 'high' as const,
  waitingIntervalMs: 60_000,
  waitingPrimaryMs: 90_000,
  waitingCallMs: 4 * 60_000, // Separate optional client may finish a primary failure through Codex.
  waitingCandidates: 2,
  waitingModel: 'swe-2-flash',
});
