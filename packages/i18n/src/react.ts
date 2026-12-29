import { BRAND, type BrandConfig } from "@vael/shared";
import { createContext, createElement, Fragment, type ReactNode, useContext, useMemo } from "react";
import type { LocaleFormatters } from "./format.js";
import type { IcuValues } from "./icu.js";
import type { VaelMessageCatalog, VaelMessageKey } from "./locales/en/index.js";
import { DEFAULT_LOCALE, type LocaleDirection, type RuntimeLocale } from "./locales.js";
import { createTranslator, type MessageCatalog, type Translator } from "./translator.js";
import type { MessageParamsForPattern, RichTagsForPattern } from "./types.js";

export type RichTagMap = Readonly<Record<string, (children: ReactNode) => ReactNode>>;

export interface I18nContextValue {
  readonly locale: RuntimeLocale;
  readonly dir: LocaleDirection;
  readonly format: LocaleFormatters;
  readonly t: Translator<VaelMessageCatalog>["t"];
  readonly tDynamic: Translator<VaelMessageCatalog>["tDynamic"];
  readonly rich: <K extends VaelMessageKey>(
    key: K,
    params: MessageParamsForPattern<VaelMessageCatalog[K]> | undefined,
    tags: RichTagsForPattern<VaelMessageCatalog[K], ReactNode>,
  ) => ReactNode;
  readonly translator: Translator<VaelMessageCatalog>;
}

const EMPTY_CATALOG: MessageCatalog = {};

const defaultTranslator = createTranslator({
  locale: DEFAULT_LOCALE,
  messages: EMPTY_CATALOG,
  fallbackMessages: EMPTY_CATALOG as unknown as VaelMessageCatalog,
  brand: BRAND,
});

function buildRichHelper(translator: Translator<VaelMessageCatalog>) {
  return <K extends VaelMessageKey>(
    key: K,
    params: MessageParamsForPattern<VaelMessageCatalog[K]> | undefined,
    tags: RichTagsForPattern<VaelMessageCatalog[K], ReactNode>,
  ): ReactNode => {
    const tagMap = tags as RichTagMap;
    const parts = translator.richParts<K, ReactNode>(key, params, (tagName, children, idx) => {
      const render = tagMap[tagName];
      const childNode: ReactNode =
        children.length === 0
          ? null
          : children.length === 1
            ? children[0]
            : createElement(Fragment, null, ...children);
      if (!render) {
        return createElement(Fragment, { key: idx }, childNode);
      }
      return createElement(Fragment, { key: idx }, render(childNode));
    });
    return createElement(Fragment, null, ...parts);
  };
}

const defaultContextValue: I18nContextValue = {
  locale: defaultTranslator.locale,
  dir: defaultTranslator.dir,
  format: defaultTranslator.format,
  t: defaultTranslator.t,
  tDynamic: defaultTranslator.tDynamic,
  rich: buildRichHelper(defaultTranslator),
  translator: defaultTranslator,
};

const I18nContext = createContext<I18nContextValue>(defaultContextValue);

export interface I18nProviderProps {
  readonly locale: RuntimeLocale;
  readonly messages?: MessageCatalog;
  /**
   * Canonical fallback messages for missing keys (typically the surface-scoped English catalog,
   * e.g. `webEnMessages` or `desktopRendererEnMessages`, so unused namespaces tree-shake cleanly).
   */
  readonly fallbackMessages?: MessageCatalog;
  readonly brand?: BrandConfig;
  readonly children: ReactNode;
}

export function I18nProvider({
  locale,
  messages,
  fallbackMessages,
  brand = BRAND,
  children,
}: I18nProviderProps): ReactNode {
  const value = useMemo<I18nContextValue>(() => {
    const fallback = (fallbackMessages ?? messages ?? EMPTY_CATALOG) as VaelMessageCatalog;
    const translator = createTranslator({
      locale,
      messages: messages ?? fallback,
      fallbackMessages: fallback,
      brand,
    });
    return {
      locale: translator.locale,
      dir: translator.dir,
      format: translator.format,
      t: translator.t,
      tDynamic: translator.tDynamic,
      rich: buildRichHelper(translator),
      translator,
    };
  }, [locale, messages, fallbackMessages, brand]);

  return createElement(I18nContext.Provider, { value }, children);
}

export function useT(): I18nContextValue {
  return useContext(I18nContext);
}

export function useLocale(): RuntimeLocale {
  return useContext(I18nContext).locale;
}

export function useFormatters(): LocaleFormatters {
  return useContext(I18nContext).format;
}

export type { IcuValues };
