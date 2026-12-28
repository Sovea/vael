import type { IcuValue } from "./icu.js";

/**
 * Brand variables injected automatically by `createTranslator()` so callers never need
 * to pass `{ brand, cli, daemonBin, nodeBin }` manually unless overriding them.
 */
export type DefaultBrandParamKey = "brand" | "cli" | "daemonBin" | "nodeBin";

type TrimSpace<S extends string> = S extends ` ${infer R}`
  ? TrimSpace<R>
  : S extends `\n${infer R}`
    ? TrimSpace<R>
    : S extends `\t${infer R}`
      ? TrimSpace<R>
      : S;

type ReadIdent<S extends string, Acc extends string = ""> = S extends `${infer C}${infer Rest}`
  ? C extends "," | "}" | " " | "\n" | "\t" | "{"
    ? [Acc, S]
    : ReadIdent<Rest, `${Acc}${C}`>
  : [Acc, S];

type SkipUntilChar<
  S extends string,
  Target extends string,
> = S extends `${string}${Target}${infer Rest}` ? Rest : "";

type SkipSelector<S extends string> =
  TrimSpace<S> extends `${infer C}${infer Rest}`
    ? C extends "}"
      ? ["end", Rest]
      : C extends "{"
        ? ["branch", Rest]
        : SkipSelector<Rest>
    : ["end", ""];

/**
 * Tail-recursive ICU parameter extractor.
 * Accurately distinguishes `{var}` / `{var, plural, ...}` from literal single-word
 * plural/select branches like `one {Yes}`.
 */
type ExtractIcuVars<
  S extends string,
  Stack extends readonly ("text" | "options")[] = [],
  Acc extends string = never,
> = Stack extends [infer Top, ...infer Tail extends readonly ("text" | "options")[]]
  ? Top extends "options"
    ? SkipSelector<S> extends ["end", infer AfterEnd extends string]
      ? ExtractIcuVars<AfterEnd, Tail, Acc>
      : SkipSelector<S> extends ["branch", infer BranchBody extends string]
        ? ExtractIcuVars<BranchBody, ["text", "options", ...Tail], Acc>
        : Acc
    : ExtractIcuVarsText<S, Stack, Acc>
  : ExtractIcuVarsText<S, [], Acc>;

type ExtractIcuVarsText<
  S extends string,
  Stack extends readonly ("text" | "options")[],
  Acc extends string,
> = S extends `${infer Before}'${infer AfterQuote}`
  ? Before extends `${string}{${string}` | `${string}}${string}`
    ? ExtractIcuVarsChar<S, Stack, Acc>
    : AfterQuote extends `'${infer AfterEscaped}`
      ? ExtractIcuVarsText<AfterEscaped, Stack, Acc>
      : ExtractIcuVarsChar<S, Stack, Acc>
  : ExtractIcuVarsChar<S, Stack, Acc>;

type ExtractIcuVarsChar<
  S extends string,
  Stack extends readonly ("text" | "options")[],
  Acc extends string,
> = S extends `${infer Before}{${infer AfterOpen}`
  ? Before extends `${string}}${string}`
    ? S extends `${string}}${infer AfterClose}`
      ? Stack extends [unknown, ...infer Tail extends readonly ("text" | "options")[]]
        ? ExtractIcuVars<AfterClose, Tail, Acc>
        : ExtractIcuVars<AfterClose, [], Acc>
      : Acc
    : ParseOpenArg<AfterOpen, Stack, Acc>
  : S extends `${string}}${infer AfterClose}`
    ? Stack extends [unknown, ...infer Tail extends readonly ("text" | "options")[]]
      ? ExtractIcuVars<AfterClose, Tail, Acc>
      : ExtractIcuVars<AfterClose, [], Acc>
    : Acc;

type ParseOpenArg<
  AfterOpen extends string,
  Stack extends readonly ("text" | "options")[],
  Acc extends string,
> =
  ReadIdent<TrimSpace<AfterOpen>> extends [infer Name extends string, infer Rest extends string]
    ? TrimSpace<Rest> extends `}${infer AfterArg}`
      ? ExtractIcuVars<AfterArg, Stack, Acc | (Name extends "" ? never : Name)>
      : TrimSpace<Rest> extends `,${infer AfterComma}`
        ? ReadIdent<TrimSpace<AfterComma>> extends [
            infer Kind extends string,
            infer AfterKind extends string,
          ]
          ? Kind extends "plural" | "select" | "selectordinal"
            ? TrimSpace<AfterKind> extends `,${infer OptionsBody}`
              ? ExtractIcuVars<
                  OptionsBody,
                  ["options", ...Stack],
                  Acc | (Name extends "" ? never : Name)
                >
              : Acc | (Name extends "" ? never : Name)
            : ExtractIcuVars<
                SkipUntilChar<AfterKind, "}">,
                Stack,
                Acc | (Name extends "" ? never : Name)
              >
          : Acc
        : Acc
    : Acc;

export type IcuParamNames<Pattern extends string> = ExtractIcuVars<Pattern>;

export type RequiredParamNames<Pattern extends string> = Exclude<
  IcuParamNames<Pattern>,
  DefaultBrandParamKey
>;

export type MessageParamsForPattern<Pattern extends string> = [
  RequiredParamNames<Pattern>,
] extends [never]
  ? [IcuParamNames<Pattern>] extends [never]
    ? Record<string, never> | undefined
    : Partial<Record<IcuParamNames<Pattern>, IcuValue>> | undefined
  : Record<RequiredParamNames<Pattern>, IcuValue> &
      Partial<Record<Extract<IcuParamNames<Pattern>, DefaultBrandParamKey>, IcuValue>>;

export type PrefixRecord<Prefix extends string, T extends Readonly<Record<string, string>>> = {
  readonly [K in keyof T & string as `${Prefix}.${K}`]: T[K];
};

export function prefixMessages<
  const Prefix extends string,
  const T extends Readonly<Record<string, string>>,
>(prefix: Prefix, entries: T): PrefixRecord<Prefix, T> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(entries)) {
    out[`${prefix}.${key}`] = value;
  }
  return out as PrefixRecord<Prefix, T>;
}
