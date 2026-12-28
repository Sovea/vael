import { BRAND, type BrandConfig } from "@vael/shared";
import { enMessages, type VaelMessageCatalog } from "./locales/en/index.js";
import { PSEUDO_LOCALE, type RuntimeLocale } from "./locales.js";
import { createTranslator, type MessageCatalog, type Translator } from "./translator.js";

const catalogCache = new Map<RuntimeLocale, MessageCatalog>([
  ["en", enMessages],
  [PSEUDO_LOCALE, enMessages],
]);

/**
 * Lazily loads a locale catalog via dynamic `import()` so bundlers (Vite / Rolldown)
 * automatically code-split non-English locales into separate cacheable chunks.
 */
export async function loadLocaleCatalog(locale: RuntimeLocale): Promise<MessageCatalog> {
  const cached = catalogCache.get(locale);
  if (cached) return cached;

  let loaded: MessageCatalog = enMessages;
  switch (locale) {
    case "zh-CN": {
      const mod = await import("./locales/zh-CN/index.js");
      loaded = mod.zhCnMessages;
      break;
    }
    default:
      loaded = enMessages;
      break;
  }

  catalogCache.set(locale, loaded);
  return loaded;
}

/**
 * Returns an already-loaded locale catalog synchronously if cached, or `null` if not yet loaded.
 */
export function getCachedLocaleCatalog(locale: RuntimeLocale): MessageCatalog | null {
  return catalogCache.get(locale) ?? null;
}

/**
 * Creates a ready-to-use `Translator` for `locale` by loading its catalog asynchronously.
 */
export async function createLocaleTranslator(
  locale: RuntimeLocale,
  brand: BrandConfig = BRAND,
): Promise<Translator<VaelMessageCatalog>> {
  const messages = await loadLocaleCatalog(locale);
  return createTranslator({
    locale,
    messages,
    fallbackMessages: enMessages,
    brand,
  });
}
