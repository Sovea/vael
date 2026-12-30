import { commonEn } from "./locales/en/common.js";
import { composerEn } from "./locales/en/composer.js";
import { errorsEn } from "./locales/en/errors.js";
import { fleetEn } from "./locales/en/fleet.js";
import { inspectorEn } from "./locales/en/inspector.js";
import { pushEn } from "./locales/en/push.js";
import { settingsEn } from "./locales/en/settings.js";
import { tasksEn } from "./locales/en/tasks.js";
import { PSEUDO_LOCALE, type RuntimeLocale } from "./locales.js";
import type { MessageCatalog } from "./translator.js";
import { prefixMessages } from "./types.js";

/**
 * Web SPA English catalog (excludes CLI & Desktop-only namespaces so Vite/Rolldown
 * never ships unused strings in the browser bundle).
 */
export const webEnMessages = {
  ...prefixMessages("common", commonEn),
  ...prefixMessages("tasks", tasksEn),
  ...prefixMessages("composer", composerEn),
  ...prefixMessages("inspector", inspectorEn),
  ...prefixMessages("settings", settingsEn),
  ...prefixMessages("fleet", fleetEn),
  ...prefixMessages("push", pushEn),
  ...prefixMessages("errors", errorsEn),
} as const;

const webCatalogCache = new Map<RuntimeLocale, MessageCatalog>([
  ["en", webEnMessages],
  [PSEUDO_LOCALE, webEnMessages],
]);

export async function loadWebLocaleCatalog(locale: RuntimeLocale): Promise<MessageCatalog> {
  const cached = webCatalogCache.get(locale);
  if (cached) return cached;

  let loaded: MessageCatalog = webEnMessages;
  switch (locale) {
    case "zh-CN": {
      const mod = await import("./locales/zh-CN/web.js");
      loaded = mod.zhCnWebMessages;
      break;
    }
    default:
      loaded = webEnMessages;
      break;
  }

  webCatalogCache.set(locale, loaded);
  return loaded;
}

export function getCachedWebLocaleCatalog(locale: RuntimeLocale): MessageCatalog | null {
  return webCatalogCache.get(locale) ?? null;
}
