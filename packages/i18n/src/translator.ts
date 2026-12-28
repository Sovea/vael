import { BRAND, type BrandConfig } from "@vael/shared";
import { createFormatters, type LocaleFormatters } from "./format.js";
import {
  formatIcuToParts,
  formatIcuToString,
  type IcuValues,
  type RichTagRenderer,
} from "./icu.js";
import {
  getIntlLocale,
  getLocaleDirection,
  type LocaleDirection,
  PSEUDO_LOCALE,
  type RuntimeLocale,
} from "./locales.js";
import { pseudoLocalizePattern } from "./pseudo.js";
import type { MessageParamsForPattern, RequiredParamNames } from "./types.js";

export type MessageCatalog = Readonly<Record<string, string>>;

export interface TranslatorOptions<TCatalog extends MessageCatalog = MessageCatalog> {
  readonly locale: RuntimeLocale;
  readonly messages: MessageCatalog;
  readonly fallbackMessages: TCatalog;
  readonly brand?: BrandConfig;
}

export type TranslateFn<TCatalog extends MessageCatalog> = <K extends keyof TCatalog & string>(
  key: K,
  ...args: [RequiredParamNames<TCatalog[K]>] extends [never]
    ? [params?: MessageParamsForPattern<TCatalog[K]>]
    : [params: MessageParamsForPattern<TCatalog[K]>]
) => string;

export type RichTranslateFn<TCatalog extends MessageCatalog> = <
  K extends keyof TCatalog & string,
  TNode = unknown,
>(
  key: K,
  params: MessageParamsForPattern<TCatalog[K]> | undefined,
  renderTag: RichTagRenderer<TNode>,
) => Array<string | TNode>;

export interface Translator<TCatalog extends MessageCatalog = MessageCatalog> {
  readonly locale: RuntimeLocale;
  readonly dir: LocaleDirection;
  readonly format: LocaleFormatters;
  readonly t: TranslateFn<TCatalog>;
  readonly richParts: RichTranslateFn<TCatalog>;
  /** Untyped runtime lookup for dynamic keys (e.g. structured API errors or server push). */
  readonly tDynamic: (key: string, params?: IcuValues, fallback?: string) => string;
  readonly hasKey: (key: string) => boolean;
}

function buildBrandValues(brand: BrandConfig): IcuValues {
  return {
    brand: brand.name,
    cli: brand.cli,
    daemonBin: brand.daemonBin,
    nodeBin: brand.nodeBin,
  };
}

function resolvePattern(
  key: string,
  locale: RuntimeLocale,
  messages: MessageCatalog,
  fallbackMessages: MessageCatalog,
): string | null {
  if (locale === PSEUDO_LOCALE) {
    const base = fallbackMessages[key] ?? messages[key];
    return base !== undefined ? pseudoLocalizePattern(base) : null;
  }
  const primary = messages[key];
  if (primary !== undefined) return primary;
  const fallback = fallbackMessages[key];
  return fallback !== undefined ? fallback : null;
}

export function createTranslator<TCatalog extends MessageCatalog>(
  options: TranslatorOptions<TCatalog>,
): Translator<TCatalog> {
  const { locale, messages, fallbackMessages, brand = BRAND } = options;
  const intlLocale = getIntlLocale(locale);
  const dir = getLocaleDirection(locale);
  const brandDefaults = buildBrandValues(brand);
  const format = createFormatters(locale);

  const mergeValues = (params?: IcuValues): IcuValues =>
    params ? { ...brandDefaults, ...params } : brandDefaults;

  const t = ((key: string, params?: IcuValues): string => {
    const pattern = resolvePattern(key, locale, messages, fallbackMessages);
    if (pattern === null) return key;
    return formatIcuToString(pattern, intlLocale, mergeValues(params));
  }) as TranslateFn<TCatalog>;

  const richParts = (<TNode>(
    key: string,
    params: IcuValues | undefined,
    renderTag: RichTagRenderer<TNode>,
  ): Array<string | TNode> => {
    const pattern = resolvePattern(key, locale, messages, fallbackMessages);
    if (pattern === null) return [key];
    return formatIcuToParts(pattern, intlLocale, mergeValues(params), renderTag);
  }) as RichTranslateFn<TCatalog>;

  const tDynamic = (key: string, params?: IcuValues, fallback?: string): string => {
    const pattern = resolvePattern(key, locale, messages, fallbackMessages);
    if (pattern === null) return fallback ?? key;
    return formatIcuToString(pattern, intlLocale, mergeValues(params));
  };

  const hasKey = (key: string): boolean => key in messages || key in fallbackMessages;

  return {
    locale,
    dir,
    format,
    t,
    richParts,
    tDynamic,
    hasKey,
  };
}
