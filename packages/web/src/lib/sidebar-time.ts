import {
  formatCompactElapsedDuration as i18nFormatCompactElapsedDuration,
  formatCompactRelativeTime as i18nFormatCompactRelativeTime,
  type RuntimeLocale,
} from "@vael/i18n";

/**
 * Formats a Unix epoch timestamp (milliseconds) into a compact, tabular-friendly
 * relative duration for sidebar task rows (e.g. "now", "4m", "2h", "3d" or "刚刚", "4分钟").
 */
export function formatCompactRelativeTime(
  timestampMs: number,
  nowMs: number = Date.now(),
  locale: RuntimeLocale = "en",
): string {
  return i18nFormatCompactRelativeTime(timestampMs, locale, nowMs);
}

/**
 * Formats an active run's elapsed duration for live sidebar clocks
 * (e.g. "14s", "2m 08s", "1h 05m" or "14秒", "2分08秒").
 */
export function formatCompactElapsedDuration(
  startedAtMs: number,
  nowMs: number = Date.now(),
  locale: RuntimeLocale = "en",
): string {
  return i18nFormatCompactElapsedDuration(startedAtMs, locale, nowMs);
}
