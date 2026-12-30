import { BRAND, type BrandConfig, readBrandEnv } from "@vael/shared";
import {
  DEFAULT_LOCALE,
  isRuntimeLocale,
  type LocalePreference,
  lookupSupportedLocaleCaseInsensitive,
  PSEUDO_LOCALE,
  type RuntimeLocale,
  type SupportedLocale,
} from "./locales.js";

/**
 * Normalizes a BCP 47 or POSIX locale tag (e.g. `zh_CN.UTF-8`, `en_US@euro`, `zh-Hans-SG`)
 * into a clean hyphenated BCP 47 tag.
 */
export function normalizeLocaleTag(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  // Strip POSIX encoding (`.UTF-8`) and modifier (`@euro`) suffixes
  const withoutPosix = trimmed.split(".")[0]?.split("@")[0]?.trim() ?? "";
  if (!withoutPosix) return "";
  const lower = withoutPosix.toLowerCase();
  if (lower === "c" || lower === "posix") return "";
  return withoutPosix.replace(/_/g, "-");
}

/**
 * Matches a single candidate locale tag against `SUPPORTED_LOCALES` using BCP 47 best-fit rules.
 */
export function matchSupportedLocale(candidate: string): SupportedLocale | null {
  const normalized = normalizeLocaleTag(candidate);
  if (!normalized) return null;

  // 1. Exact case-insensitive match (e.g. "zh-CN", "en")
  const exact = lookupSupportedLocaleCaseInsensitive(normalized);
  if (exact) return exact;

  const parts = normalized.toLowerCase().split("-").filter(Boolean);
  const lang = parts[0];
  if (!lang) return null;

  // 2. Chinese script / region normalization
  if (lang === "zh") {
    const hasTrad = parts.some((p) => p === "hant" || p === "tw" || p === "hk" || p === "mo");
    if (hasTrad) {
      const trad = lookupSupportedLocaleCaseInsensitive("zh-TW");
      if (trad) return trad;
    }
    const simp = lookupSupportedLocaleCaseInsensitive("zh-CN");
    if (simp) return simp;
  }

  // 3. Language-only prefix fallback (e.g. "en-GB" -> "en")
  const byLang = lookupSupportedLocaleCaseInsensitive(lang);
  if (byLang) return byLang;

  return null;
}

/**
 * Resolves a `LocalePreference` (`"system" | SupportedLocale | "pseudo"`) against an ordered list
 * of candidate system locales (such as `navigator.languages`, Electron `app.getLocale()`, or POSIX env).
 */
export function resolveLocale(
  preference: LocalePreference,
  systemLocales: readonly string[] = [],
): RuntimeLocale {
  if (preference === PSEUDO_LOCALE) return PSEUDO_LOCALE;
  if (preference !== "system" && isRuntimeLocale(preference)) {
    return preference;
  }

  for (const candidate of systemLocales) {
    if (!candidate) continue;
    if (candidate.trim().toLowerCase() === PSEUDO_LOCALE) {
      return PSEUDO_LOCALE;
    }
    const matched = matchSupportedLocale(candidate);
    if (matched) return matched;
  }

  return DEFAULT_LOCALE;
}

/**
 * Reads system locale candidates from environment variables for Node/CLI runtimes.
 * Priority: `<BRAND_ENV>_LANG` / `VAEL_LANG` -> `LC_ALL` -> `LC_MESSAGES` -> `LANG` -> `Intl` default.
 */
export function detectNodeLocaleCandidates(
  env?: Record<string, string | undefined>,
  brand: BrandConfig = BRAND,
): string[] {
  const source = env ?? (typeof process !== "undefined" ? process.env : undefined);
  const candidates: string[] = [];

  const brandLang = readBrandEnv("LANG", source, brand)?.trim();
  if (brandLang) candidates.push(brandLang);

  if (source) {
    for (const key of ["LC_ALL", "LC_MESSAGES", "LANG"] as const) {
      const val = source[key]?.trim();
      if (val) candidates.push(val);
    }
  }

  try {
    const intlLocale = Intl.DateTimeFormat().resolvedOptions().locale;
    if (intlLocale) candidates.push(intlLocale);
  } catch {
    // Ignore Intl lookup errors
  }

  return candidates;
}

/**
 * Resolves the effective runtime locale for Node/CLI processes.
 */
export function resolveNodeLocale(
  env?: Record<string, string | undefined>,
  brand: BrandConfig = BRAND,
): RuntimeLocale {
  const candidates = detectNodeLocaleCandidates(env, brand);
  return resolveLocale("system", candidates);
}
