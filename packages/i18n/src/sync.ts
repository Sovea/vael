import { BRAND, type BrandConfig } from "@vael/shared";
import { enMessages, type VaelMessageCatalog } from "./locales/en/index.js";
import { zhCnMessages } from "./locales/zh-CN/index.js";
import { PSEUDO_LOCALE, type RuntimeLocale } from "./locales.js";
import { createTranslator, type MessageCatalog, type Translator } from "./translator.js";

const ALL_SYNC_CATALOGS: Readonly<Record<RuntimeLocale, MessageCatalog>> = {
  en: enMessages,
  "zh-CN": zhCnMessages,
  [PSEUDO_LOCALE]: enMessages,
};

/**
 * Synchronously creates a `Translator` for Node runtimes (Daemon Web Push, CLI, Electron Main)
 * where all locale catalogs are local and zero-await rendering is required.
 */
export function createSyncTranslator(
  locale: RuntimeLocale,
  brand: BrandConfig = BRAND,
): Translator<VaelMessageCatalog> {
  return createTranslator({
    locale,
    messages: ALL_SYNC_CATALOGS[locale] ?? enMessages,
    fallbackMessages: enMessages,
    brand,
  });
}

export function getSyncLocaleCatalog(locale: RuntimeLocale): MessageCatalog {
  return ALL_SYNC_CATALOGS[locale] ?? enMessages;
}
