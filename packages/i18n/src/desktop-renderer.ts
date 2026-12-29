import { commonEn } from "./locales/en/common.js";
import { desktopEn } from "./locales/en/desktop.js";
import { PSEUDO_LOCALE, type RuntimeLocale } from "./locales.js";
import type { MessageCatalog } from "./translator.js";
import { prefixMessages } from "./types.js";

/**
 * Desktop Launcher renderer English catalog (only `common` + `desktop` namespaces,
 * keeping the Electron Launcher bundle ~90% leaner than loading the full Web catalog).
 */
export const desktopRendererEnMessages = {
  ...prefixMessages("common", commonEn),
  ...prefixMessages("desktop", desktopEn),
} as const;

const desktopRendererCatalogCache = new Map<RuntimeLocale, MessageCatalog>([
  ["en", desktopRendererEnMessages],
  [PSEUDO_LOCALE, desktopRendererEnMessages],
]);

export async function loadDesktopRendererLocaleCatalog(
  locale: RuntimeLocale,
): Promise<MessageCatalog> {
  const cached = desktopRendererCatalogCache.get(locale);
  if (cached) return cached;

  let loaded: MessageCatalog = desktopRendererEnMessages;
  switch (locale) {
    case "zh-CN": {
      const mod = await import("./locales/zh-CN/desktop-renderer.js");
      loaded = mod.zhCnDesktopRendererMessages;
      break;
    }
    default:
      loaded = desktopRendererEnMessages;
      break;
  }

  desktopRendererCatalogCache.set(locale, loaded);
  return loaded;
}

export function getCachedDesktopRendererLocaleCatalog(
  locale: RuntimeLocale,
): MessageCatalog | null {
  return desktopRendererCatalogCache.get(locale) ?? null;
}
