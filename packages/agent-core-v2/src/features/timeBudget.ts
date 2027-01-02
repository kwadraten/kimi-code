// Shared clock arithmetic. Only durations are portable between processes.
export function monotonicMs(): number {
  return Number(process.hrtime.bigint() / 1_000_000n);
}

export function elapsedMs(accumulated: number, started: number, now: number): number {
  return accumulated + Math.max(0, now - started);
}

export function remainingMs(limit: number | null, elapsed: number): number | null {
  return limit === null ? null : Math.max(0, limit - elapsed);
}

export function formatElapsed(ms: number): string {
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return `${minutes}m${seconds.toString().padStart(2, '0')}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h${(minutes % 60).toString().padStart(2, '0')}m`;
}
