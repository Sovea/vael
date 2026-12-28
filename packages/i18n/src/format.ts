import { getIntlLocale, type RuntimeLocale } from "./locales.js";

const dateTimeFormatCache = new Map<string, Intl.DateTimeFormat>();
const numberFormatCache = new Map<string, Intl.NumberFormat>();
const relativeTimeFormatCache = new Map<string, Intl.RelativeTimeFormat>();
const listFormatCache = new Map<string, Intl.ListFormat>();

export type DateTimeStyle = "short" | "medium" | "time" | "timeSeconds" | "date";

function getDateTimeFormat(locale: RuntimeLocale, style: DateTimeStyle): Intl.DateTimeFormat {
  const intlLocale = getIntlLocale(locale);
  const key = `${intlLocale}|${style}`;
  let cached = dateTimeFormatCache.get(key);
  if (!cached) {
    const options: Intl.DateTimeFormatOptions =
      style === "time"
        ? { hour: "2-digit", minute: "2-digit" }
        : style === "timeSeconds"
          ? { hour: "2-digit", minute: "2-digit", second: "2-digit" }
          : style === "date"
            ? { year: "numeric", month: "short", day: "numeric" }
            : style === "medium"
              ? { dateStyle: "medium", timeStyle: "short" }
              : { dateStyle: "short", timeStyle: "short" };
    cached = new Intl.DateTimeFormat(intlLocale, options);
    dateTimeFormatCache.set(key, cached);
  }
  return cached;
}

function getNumberFormat(
  locale: RuntimeLocale,
  options?: Intl.NumberFormatOptions,
): Intl.NumberFormat {
  const intlLocale = getIntlLocale(locale);
  const key = `${intlLocale}|${options ? JSON.stringify(options) : ""}`;
  let cached = numberFormatCache.get(key);
  if (!cached) {
    cached = new Intl.NumberFormat(intlLocale, options);
    numberFormatCache.set(key, cached);
  }
  return cached;
}

function getRelativeTimeFormat(
  locale: RuntimeLocale,
  style: Intl.RelativeTimeFormatStyle = "short",
): Intl.RelativeTimeFormat {
  const intlLocale = getIntlLocale(locale);
  const key = `${intlLocale}|${style}`;
  let cached = relativeTimeFormatCache.get(key);
  if (!cached) {
    cached = new Intl.RelativeTimeFormat(intlLocale, { style, numeric: "auto" });
    relativeTimeFormatCache.set(key, cached);
  }
  return cached;
}

function getListFormat(
  locale: RuntimeLocale,
  type: Intl.ListFormatType = "conjunction",
): Intl.ListFormat {
  const intlLocale = getIntlLocale(locale);
  const key = `${intlLocale}|${type}`;
  let cached = listFormatCache.get(key);
  if (!cached) {
    cached = new Intl.ListFormat(intlLocale, { style: "short", type });
    listFormatCache.set(key, cached);
  }
  return cached;
}

export function formatNumber(
  value: number,
  locale: RuntimeLocale = "en",
  options?: Intl.NumberFormatOptions,
): string {
  if (!Number.isFinite(value)) return "";
  return getNumberFormat(locale, options).format(value);
}

export function formatDateTime(
  timestampMs: number,
  locale: RuntimeLocale = "en",
  style: DateTimeStyle = "short",
): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return "";
  return getDateTimeFormat(locale, style).format(new Date(timestampMs));
}

export function formatBytes(bytes: number, locale: RuntimeLocale = "en"): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"] as const;
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  const digits = idx === 0 ? 0 : value >= 100 ? 0 : value >= 10 ? 1 : 2;
  const formatted = getNumberFormat(locale, {
    maximumFractionDigits: digits,
    minimumFractionDigits: 0,
  }).format(value);
  return `${formatted} ${units[idx]}`;
}

export function formatRelativeTime(
  timestampMs: number,
  locale: RuntimeLocale = "en",
  nowMs: number = Date.now(),
  style: Intl.RelativeTimeFormatStyle = "short",
): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return "";
  const diffSec = Math.round((timestampMs - nowMs) / 1000);
  const absSec = Math.abs(diffSec);
  const rtf = getRelativeTimeFormat(locale, style);
  if (absSec < 45) return rtf.format(0, "second");
  const diffMin = Math.round(diffSec / 60);
  if (Math.abs(diffMin) < 60) return rtf.format(diffMin, "minute");
  const diffHr = Math.round(diffMin / 60);
  if (Math.abs(diffHr) < 24) return rtf.format(diffHr, "hour");
  const diffDay = Math.round(diffHr / 24);
  if (Math.abs(diffDay) < 30) return rtf.format(diffDay, "day");
  const diffMonth = Math.round(diffDay / 30);
  if (Math.abs(diffMonth) < 12) return rtf.format(diffMonth, "month");
  return rtf.format(Math.round(diffDay / 365), "year");
}

/**
 * Formats a Unix epoch timestamp (milliseconds) into a compact, tabular-friendly
 * relative duration for sidebar task rows (e.g. "now", "4m", "2h", "3d" or "刚刚", "4分钟").
 */
export function formatCompactRelativeTime(
  timestampMs: number,
  locale: RuntimeLocale = "en",
  nowMs: number = Date.now(),
): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) {
    return "";
  }
  const isZh = locale === "zh-CN";
  const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (diffSec < 45) return isZh ? "刚刚" : "now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) {
    const val = Math.max(1, diffMin);
    return isZh ? `${val}分钟` : `${val}m`;
  }
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return isZh ? `${diffHr}小时` : `${diffHr}h`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 14) return isZh ? `${diffDay}天` : `${diffDay}d`;
  const diffWeek = Math.floor(diffDay / 7);
  if (diffWeek < 8) return isZh ? `${diffWeek}周` : `${diffWeek}w`;
  const diffMonth = Math.floor(diffDay / 30);
  if (diffMonth < 12) return isZh ? `${diffMonth}个月` : `${diffMonth}mo`;
  const diffYear = Math.floor(diffDay / 365);
  return isZh ? `${diffYear}年` : `${diffYear}y`;
}

/**
 * Formats an active run's elapsed duration for live sidebar clocks
 * (e.g. "14s", "2m 08s", "1h 05m" or "14秒", "2分08秒", "1时05分").
 */
export function formatCompactElapsedDuration(
  startedAtMs: number,
  locale: RuntimeLocale = "en",
  nowMs: number = Date.now(),
): string {
  if (!Number.isFinite(startedAtMs) || startedAtMs <= 0) {
    return "";
  }
  const isZh = locale === "zh-CN";
  const totalSec = Math.max(0, Math.floor((nowMs - startedAtMs) / 1000));
  if (totalSec < 60) return isZh ? `${totalSec}秒` : `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  const remSec = totalSec % 60;
  if (totalMin < 60) {
    const padded = String(remSec).padStart(2, "0");
    return isZh ? `${totalMin}分${padded}秒` : `${totalMin}m ${padded}s`;
  }
  const hrs = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  const padded = String(remMin).padStart(2, "0");
  return isZh ? `${hrs}时${padded}分` : `${hrs}h ${padded}m`;
}

export function formatList(
  items: readonly string[],
  locale: RuntimeLocale = "en",
  type: Intl.ListFormatType = "conjunction",
): string {
  if (items.length === 0) return "";
  return getListFormat(locale, type).format(items);
}

export interface LocaleFormatters {
  readonly number: (value: number, options?: Intl.NumberFormatOptions) => string;
  readonly bytes: (bytes: number) => string;
  readonly dateTime: (timestampMs: number, style?: DateTimeStyle) => string;
  readonly relativeTime: (
    timestampMs: number,
    nowMs?: number,
    style?: Intl.RelativeTimeFormatStyle,
  ) => string;
  readonly compactRelativeTime: (timestampMs: number, nowMs?: number) => string;
  readonly compactElapsedDuration: (startedAtMs: number, nowMs?: number) => string;
  readonly list: (items: readonly string[], type?: Intl.ListFormatType) => string;
}

export function createFormatters(locale: RuntimeLocale): LocaleFormatters {
  return {
    number: (value, options) => formatNumber(value, locale, options),
    bytes: (bytes) => formatBytes(bytes, locale),
    dateTime: (ts, style) => formatDateTime(ts, locale, style),
    relativeTime: (ts, nowMs, style) => formatRelativeTime(ts, locale, nowMs, style),
    compactRelativeTime: (ts, nowMs) => formatCompactRelativeTime(ts, locale, nowMs),
    compactElapsedDuration: (startedAtMs, nowMs) =>
      formatCompactElapsedDuration(startedAtMs, locale, nowMs),
    list: (items, type) => formatList(items, locale, type),
  };
}
