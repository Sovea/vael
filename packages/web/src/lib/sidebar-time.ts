/**
 * Formats a Unix epoch timestamp (milliseconds) into a compact, tabular-friendly
 * relative duration for sidebar task rows (e.g. "now", "4m", "2h", "3d", "2w", "5mo").
 */
export function formatCompactRelativeTime(timestampMs: number, nowMs: number = Date.now()): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) {
    return "";
  }
  const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (diffSec < 45) return "now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${Math.max(1, diffMin)}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 14) return `${diffDay}d`;
  const diffWeek = Math.floor(diffDay / 7);
  if (diffWeek < 8) return `${diffWeek}w`;
  const diffMonth = Math.floor(diffDay / 30);
  if (diffMonth < 12) return `${diffMonth}mo`;
  const diffYear = Math.floor(diffDay / 365);
  return `${diffYear}y`;
}

/**
 * Formats an active run's elapsed duration for live sidebar clocks
 * (e.g. "14s", "2m 08s", "1h 05m").
 */
export function formatCompactElapsedDuration(
  startedAtMs: number,
  nowMs: number = Date.now(),
): string {
  if (!Number.isFinite(startedAtMs) || startedAtMs <= 0) {
    return "";
  }
  const totalSec = Math.max(0, Math.floor((nowMs - startedAtMs) / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  const remSec = totalSec % 60;
  if (totalMin < 60) return `${totalMin}m ${String(remSec).padStart(2, "0")}s`;
  const hrs = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  return `${hrs}h ${String(remMin).padStart(2, "0")}m`;
}
