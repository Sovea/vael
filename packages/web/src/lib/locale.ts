import {
  createTranslator,
  getLocaleDirection,
  isLocalePreference,
  LOCALE_BOOT_CACHE_KEY,
  LOCALE_STORAGE_KEY,
  type LocalePreference,
  type MessageCatalog,
  PSEUDO_LOCALE,
  type RuntimeLocale,
  resolveLocale,
} from "@vael/i18n";
import { webEnMessages } from "@vael/i18n/web";
import { BRAND } from "@vael/shared";
import { getHostBridge } from "../host/index.js";

export type { LocalePreference, RuntimeLocale };
export { LOCALE_BOOT_CACHE_KEY, LOCALE_STORAGE_KEY };

export function getBrowserLocales(): string[] {
  if (typeof navigator === "undefined") return [];
  const langs: string[] = [];
  if (Array.isArray(navigator.languages)) {
    for (const lang of navigator.languages) {
      if (typeof lang === "string" && lang.trim()) langs.push(lang);
    }
  }
  if (typeof navigator.language === "string" && navigator.language.trim()) {
    langs.push(navigator.language);
  }
  return langs;
}

export function readUrlLocaleOverride(): LocalePreference | null {
  if (typeof window === "undefined") return null;
  try {
    const param = new URLSearchParams(window.location.search).get("locale")?.trim();
    if (!param) return null;
    if (param === PSEUDO_LOCALE) return PSEUDO_LOCALE;
    return isLocalePreference(param) ? param : null;
  } catch {
    return null;
  }
}

export function loadLocalePreference(storage?: Pick<Storage, "getItem"> | null): LocalePreference {
  const urlOverride = readUrlLocaleOverride();
  if (urlOverride) return urlOverride;

  if (!storage) {
    const hostLocale = getHostBridge().getLocale?.();
    if (isLocalePreference(hostLocale)) return hostLocale;
  }

  try {
    const store = storage ?? (typeof window !== "undefined" ? window.localStorage : null);
    const raw = store?.getItem(LOCALE_STORAGE_KEY);
    return isLocalePreference(raw) ? raw : "system";
  } catch {
    return "system";
  }
}

export function saveLocalePreference(
  preference: LocalePreference,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  try {
    const store = storage ?? (typeof window !== "undefined" ? window.localStorage : null);
    store?.setItem(LOCALE_STORAGE_KEY, preference);
  } catch {
    // Ignore storage quota / private mode failures
  }
}

export function resolveBrowserLocale(
  preference: LocalePreference,
  browserLocales: readonly string[] = getBrowserLocales(),
): RuntimeLocale {
  return resolveLocale(preference, browserLocales);
}

export function applyResolvedLocale(
  locale: RuntimeLocale,
  messages: MessageCatalog = webEnMessages,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  const dir = getLocaleDirection(locale);
  const langAttr = locale === PSEUDO_LOCALE ? "en" : locale;

  if (typeof document !== "undefined") {
    const root = document.documentElement;
    root.lang = langAttr;
    root.dir = dir;
    root.dataset.locale = locale;
  }

  try {
    const store = storage ?? (typeof window !== "undefined" ? window.localStorage : null);
    if (store) {
      const tr = createTranslator({
        locale,
        messages,
        fallbackMessages: webEnMessages,
        brand: BRAND,
      });
      store.setItem(
        LOCALE_BOOT_CACHE_KEY,
        JSON.stringify({
          lang: langAttr,
          dir,
          startingLabel: tr.t("common.boot.starting"),
          loadingAria: tr.t("common.boot.loadingAria"),
        }),
      );
    }
  } catch {
    // Ignore storage quota / private mode failures
  }
}

export function subscribeLocaleStorage(
  onChange: (preference: LocalePreference) => void,
): () => void {
  if (typeof window === "undefined") return () => {};
  const handleStorage = (event: StorageEvent) => {
    if (event.key !== LOCALE_STORAGE_KEY) return;
    onChange(isLocalePreference(event.newValue) ? event.newValue : "system");
  };
  window.addEventListener("storage", handleStorage);
  return () => window.removeEventListener("storage", handleStorage);
}

export function subscribeBrowserLanguageChange(onChange: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  window.addEventListener("languagechange", onChange);
  return () => window.removeEventListener("languagechange", onChange);
}
