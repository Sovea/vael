export type LocaleDirection = "ltr" | "rtl";
export type LocaleTier = "core" | "community";

export interface LocaleDefinition<TId extends string = string> {
  readonly id: TId;
  readonly nativeName: string;
  readonly englishName: string;
  readonly dir: LocaleDirection;
  readonly tier: LocaleTier;
}

/**
 * Canonical registry of shipped locales.
 * Add new languages here; `SupportedLocale`, resolution, and UI pickers derive automatically.
 */
export const SUPPORTED_LOCALES = [
  {
    id: "en",
    nativeName: "English",
    englishName: "English",
    dir: "ltr",
    tier: "core",
  },
  {
    id: "zh-CN",
    nativeName: "简体中文",
    englishName: "Simplified Chinese",
    dir: "ltr",
    tier: "core",
  },
] as const satisfies readonly LocaleDefinition[];

export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number]["id"];
export type RuntimeLocale = SupportedLocale | "pseudo";
export type LocalePreference = "system" | RuntimeLocale;

export const DEFAULT_LOCALE: SupportedLocale = "en";
export const PSEUDO_LOCALE = "pseudo" as const;

export const LOCALE_STORAGE_KEY = "vael.locale.v1";
export const LOCALE_BOOT_CACHE_KEY = "vael.locale.boot.v1";

const SUPPORTED_LOCALE_MAP = new Map<string, (typeof SUPPORTED_LOCALES)[number]>(
  SUPPORTED_LOCALES.map((entry) => [entry.id, entry]),
);

const SUPPORTED_LOCALE_LOWER_MAP = new Map<string, SupportedLocale>(
  SUPPORTED_LOCALES.map((entry) => [entry.id.toLowerCase(), entry.id]),
);

export function isSupportedLocale(value: unknown): value is SupportedLocale {
  return typeof value === "string" && SUPPORTED_LOCALE_MAP.has(value);
}

export function isRuntimeLocale(value: unknown): value is RuntimeLocale {
  return value === PSEUDO_LOCALE || isSupportedLocale(value);
}

export function isLocalePreference(value: unknown): value is LocalePreference {
  return value === "system" || isRuntimeLocale(value);
}

export function getLocaleDefinition(locale: RuntimeLocale): LocaleDefinition {
  if (locale === PSEUDO_LOCALE) {
    return {
      id: PSEUDO_LOCALE,
      nativeName: "[Ƥšēūƌō]",
      englishName: "Pseudo-locale (Debug)",
      dir: "ltr",
      tier: "community",
    };
  }
  return SUPPORTED_LOCALE_MAP.get(locale) ?? SUPPORTED_LOCALES[0];
}

export function getLocaleDirection(locale: RuntimeLocale): LocaleDirection {
  return getLocaleDefinition(locale).dir;
}

export function getIntlLocale(locale: RuntimeLocale): string {
  return locale === PSEUDO_LOCALE ? DEFAULT_LOCALE : locale;
}

export function lookupSupportedLocaleCaseInsensitive(raw: string): SupportedLocale | null {
  return SUPPORTED_LOCALE_LOWER_MAP.get(raw.toLowerCase()) ?? null;
}
