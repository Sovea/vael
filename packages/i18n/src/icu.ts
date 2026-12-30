/**
 * Spec-compliant, zero-dependency ICU MessageFormat parser and evaluator.
 *
 * Supports:
 * - Variable interpolation: `{name}`
 * - Number formatting: `{count, number}` / `{ratio, number, percent}`
 * - Cardinal & ordinal pluralization via `Intl.PluralRules`:
 *     `{count, plural, =0 {None} one {# item} other {# items}}`
 *     `{count, plural, offset:1 =0 {Nobody} one {You} other {You and # others}}`
 *     `{rank, selectordinal, one {#st} two {#nd} few {#rd} other {#th}}`
 * - Select branching: `{role, select, lead {Lead} worker {Worker} other {Agent}}`
 * - Rich-text XML tags: `Enable TLS on <code>{daemonBin}</code> under <strong>Settings</strong>`
 * - ICU apostrophe escaping: `''` -> `'`, `'{'` -> `{`
 */

export type IcuNode =
  | { readonly type: "literal"; readonly value: string }
  | { readonly type: "argument"; readonly name: string }
  | { readonly type: "number"; readonly name: string; readonly style?: string }
  | {
      readonly type: "plural";
      readonly name: string;
      readonly pluralType: "cardinal" | "ordinal";
      readonly offset: number;
      readonly options: Readonly<Record<string, readonly IcuNode[]>>;
    }
  | {
      readonly type: "select";
      readonly name: string;
      readonly options: Readonly<Record<string, readonly IcuNode[]>>;
    }
  | { readonly type: "pound" }
  | {
      readonly type: "tag";
      readonly name: string;
      readonly children: readonly IcuNode[];
    };

export type IcuValue = string | number | boolean | null | undefined;
export type IcuValues = Readonly<Record<string, IcuValue>>;

export class IcuSyntaxError extends Error {
  readonly offset: number;
  readonly pattern: string;

  constructor(message: string, pattern: string, offset: number) {
    super(`ICU syntax error at offset ${offset}: ${message} (in "${pattern}")`);
    this.name = "IcuSyntaxError";
    this.offset = offset;
    this.pattern = pattern;
  }
}

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const TAG_NAME_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;

class IcuParser {
  private pos = 0;

  constructor(private readonly input: string) {}

  parse(): IcuNode[] {
    const nodes = this.parseElements(0, false, null);
    if (this.pos < this.input.length) {
      throw new IcuSyntaxError(
        `Unexpected character "${this.input[this.pos]}"`,
        this.input,
        this.pos,
      );
    }
    return nodes;
  }

  private parseElements(depth: number, inPlural: boolean, openTag: string | null): IcuNode[] {
    const nodes: IcuNode[] = [];
    let literalBuf = "";

    const flushLiteral = () => {
      if (literalBuf.length > 0) {
        nodes.push({ type: "literal", value: literalBuf });
        literalBuf = "";
      }
    };

    while (this.pos < this.input.length) {
      const ch = this.input[this.pos];

      if (ch === "}") {
        if (depth === 0) {
          throw new IcuSyntaxError('Unmatched closing "}"', this.input, this.pos);
        }
        if (openTag !== null) {
          throw new IcuSyntaxError(`Unclosed tag <${openTag}> before "}"`, this.input, this.pos);
        }
        break;
      }

      if (ch === "#") {
        if (inPlural) {
          flushLiteral();
          nodes.push({ type: "pound" });
          this.pos += 1;
          continue;
        }
        literalBuf += ch;
        this.pos += 1;
        continue;
      }

      if (ch === "'") {
        const next = this.input[this.pos + 1];
        if (next === "'") {
          literalBuf += "'";
          this.pos += 2;
          continue;
        }
        if (next === "{" || next === "}" || next === "<" || (inPlural && next === "#")) {
          // Quoted literal sequence until matching single quote or end of string
          this.pos += 1;
          while (this.pos < this.input.length) {
            const qch = this.input[this.pos];
            if (qch === "'") {
              if (this.input[this.pos + 1] === "'") {
                literalBuf += "'";
                this.pos += 2;
              } else {
                this.pos += 1;
                break;
              }
            } else {
              literalBuf += qch;
              this.pos += 1;
            }
          }
          continue;
        }
        literalBuf += "'";
        this.pos += 1;
        continue;
      }

      if (ch === "{") {
        flushLiteral();
        nodes.push(this.parseArgument(depth));
        continue;
      }

      if (ch === "<") {
        const next = this.input[this.pos + 1];
        if (next === "/") {
          const closeStart = this.pos;
          const closeName = this.tryReadClosingTag();
          if (closeName !== null) {
            if (openTag === null) {
              throw new IcuSyntaxError(
                `Unexpected closing tag </${closeName}>`,
                this.input,
                closeStart,
              );
            }
            if (closeName !== openTag) {
              throw new IcuSyntaxError(
                `Mismatched closing tag </${closeName}>, expected </${openTag}>`,
                this.input,
                closeStart,
              );
            }
            flushLiteral();
            return nodes;
          }
        } else if (next && /[A-Za-z]/.test(next)) {
          const openParsed = this.tryReadOpeningTag();
          if (openParsed !== null) {
            flushLiteral();
            if (openParsed.selfClosing) {
              nodes.push({ type: "tag", name: openParsed.name, children: [] });
            } else {
              const children = this.parseElements(depth, inPlural, openParsed.name);
              nodes.push({ type: "tag", name: openParsed.name, children });
            }
            continue;
          }
        }
        literalBuf += ch;
        this.pos += 1;
        continue;
      }

      literalBuf += ch;
      this.pos += 1;
    }

    if (openTag !== null) {
      throw new IcuSyntaxError(`Unclosed tag <${openTag}>`, this.input, this.pos);
    }

    flushLiteral();
    return nodes;
  }

  private tryReadOpeningTag(): { name: string; selfClosing: boolean } | null {
    const start = this.pos;
    if (this.input[this.pos] !== "<") return null;
    let idx = this.pos + 1;
    while (idx < this.input.length && /[A-Za-z0-9_-]/.test(this.input[idx] ?? "")) {
      idx += 1;
    }
    const name = this.input.slice(start + 1, idx);
    if (!TAG_NAME_RE.test(name)) return null;
    if (this.input[idx] === "/" && this.input[idx + 1] === ">") {
      this.pos = idx + 2;
      return { name, selfClosing: true };
    }
    if (this.input[idx] === ">") {
      this.pos = idx + 1;
      return { name, selfClosing: false };
    }
    return null;
  }

  private tryReadClosingTag(): string | null {
    const start = this.pos;
    if (this.input[start] !== "<" || this.input[start + 1] !== "/") return null;
    let idx = start + 2;
    while (idx < this.input.length && /[A-Za-z0-9_-]/.test(this.input[idx] ?? "")) {
      idx += 1;
    }
    const name = this.input.slice(start + 2, idx);
    if (!TAG_NAME_RE.test(name)) return null;
    if (this.input[idx] === ">") {
      this.pos = idx + 1;
      return name;
    }
    return null;
  }

  private skipWhitespace(): void {
    while (this.pos < this.input.length && /\s/.test(this.input[this.pos] ?? "")) {
      this.pos += 1;
    }
  }

  private readIdentifier(): string {
    const start = this.pos;
    while (this.pos < this.input.length && /[A-Za-z0-9_-]/.test(this.input[this.pos] ?? "")) {
      this.pos += 1;
    }
    return this.input.slice(start, this.pos);
  }

  private parseArgument(depth: number): IcuNode {
    const openPos = this.pos;
    this.pos += 1; // skip '{'
    this.skipWhitespace();
    const name = this.readIdentifier();
    if (!IDENT_RE.test(name)) {
      throw new IcuSyntaxError(`Invalid argument name "${name}"`, this.input, openPos);
    }
    this.skipWhitespace();

    if (this.input[this.pos] === "}") {
      this.pos += 1;
      return { type: "argument", name };
    }

    if (this.input[this.pos] !== ",") {
      throw new IcuSyntaxError('Expected "," or "}" after argument name', this.input, this.pos);
    }
    this.pos += 1; // skip ','
    this.skipWhitespace();

    const argType = this.readIdentifier();
    this.skipWhitespace();

    if (argType === "number") {
      let style: string | undefined;
      if (this.input[this.pos] === ",") {
        this.pos += 1;
        this.skipWhitespace();
        const styleStart = this.pos;
        while (this.pos < this.input.length && this.input[this.pos] !== "}") {
          this.pos += 1;
        }
        style = this.input.slice(styleStart, this.pos).trim() || undefined;
      }
      if (this.input[this.pos] !== "}") {
        throw new IcuSyntaxError('Expected "}" to close number argument', this.input, this.pos);
      }
      this.pos += 1;
      return style ? { type: "number", name, style } : { type: "number", name };
    }

    if (argType === "plural" || argType === "selectordinal" || argType === "select") {
      if (this.input[this.pos] !== ",") {
        throw new IcuSyntaxError(`Expected "," after "${argType}"`, this.input, this.pos);
      }
      this.pos += 1; // skip ','
      this.skipWhitespace();

      let offset = 0;
      if (
        (argType === "plural" || argType === "selectordinal") &&
        this.input.startsWith("offset:", this.pos)
      ) {
        this.pos += "offset:".length;
        const numStart = this.pos;
        while (this.pos < this.input.length && /[0-9]/.test(this.input[this.pos] ?? "")) {
          this.pos += 1;
        }
        const rawOffset = this.input.slice(numStart, this.pos);
        if (!rawOffset) {
          throw new IcuSyntaxError("Invalid plural offset", this.input, numStart);
        }
        offset = Number.parseInt(rawOffset, 10);
        this.skipWhitespace();
      }

      const options: Record<string, IcuNode[]> = {};
      const isPlural = argType === "plural" || argType === "selectordinal";

      while (this.pos < this.input.length && this.input[this.pos] !== "}") {
        const selectorStart = this.pos;
        while (this.pos < this.input.length && !/[\s{}]/.test(this.input[this.pos] ?? "")) {
          this.pos += 1;
        }
        const selector = this.input.slice(selectorStart, this.pos);
        if (!selector) {
          throw new IcuSyntaxError(`Missing ${argType} selector`, this.input, selectorStart);
        }
        this.skipWhitespace();
        if (this.input[this.pos] !== "{") {
          throw new IcuSyntaxError(
            `Expected "{" after selector "${selector}"`,
            this.input,
            this.pos,
          );
        }
        this.pos += 1; // skip '{'
        const branchNodes = this.parseElements(depth + 1, isPlural, null);
        if (this.input[this.pos] !== "}") {
          throw new IcuSyntaxError(
            `Expected "}" to close selector "${selector}"`,
            this.input,
            this.pos,
          );
        }
        this.pos += 1; // skip '}'
        options[selector] = branchNodes;
        this.skipWhitespace();
      }

      if (this.input[this.pos] !== "}") {
        throw new IcuSyntaxError(`Unclosed "${argType}" block`, this.input, openPos);
      }
      this.pos += 1; // skip closing '}'

      if (!("other" in options)) {
        throw new IcuSyntaxError(
          `"${argType}" block must define an "other" branch`,
          this.input,
          openPos,
        );
      }

      if (argType === "select") {
        return { type: "select", name, options };
      }
      return {
        type: "plural",
        name,
        pluralType: argType === "selectordinal" ? "ordinal" : "cardinal",
        offset,
        options,
      };
    }

    throw new IcuSyntaxError(`Unsupported ICU argument type "${argType}"`, this.input, openPos);
  }
}

const astCache = new Map<string, readonly IcuNode[]>();
const MAX_AST_CACHE_SIZE = 4096;

export function parseIcuMessage(pattern: string): readonly IcuNode[] {
  const cached = astCache.get(pattern);
  if (cached) return cached;
  const parsed = new IcuParser(pattern).parse();
  if (astCache.size >= MAX_AST_CACHE_SIZE) {
    const oldest = astCache.keys().next().value;
    if (oldest !== undefined) astCache.delete(oldest);
  }
  astCache.set(pattern, parsed);
  return parsed;
}

export interface IcuSignature {
  readonly variables: ReadonlySet<string>;
  readonly tags: ReadonlySet<string>;
}

function collectSignature(
  nodes: readonly IcuNode[],
  variables: Set<string>,
  tags: Set<string>,
): void {
  for (const node of nodes) {
    switch (node.type) {
      case "literal":
      case "pound":
        break;
      case "argument":
      case "number":
        variables.add(node.name);
        break;
      case "plural":
      case "select":
        variables.add(node.name);
        for (const branch of Object.values(node.options)) {
          collectSignature(branch, variables, tags);
        }
        break;
      case "tag":
        tags.add(node.name);
        collectSignature(node.children, variables, tags);
        break;
    }
  }
}

/**
 * Parses an ICU pattern and returns the set of all referenced variables and rich-text tags.
 * Throws `IcuSyntaxError` if the pattern is malformed.
 */
export function extractIcuSignature(pattern: string): IcuSignature {
  const ast = new IcuParser(pattern).parse();
  const variables = new Set<string>();
  const tags = new Set<string>();
  collectSignature(ast, variables, tags);
  return { variables, tags };
}

const pluralRulesCache = new Map<string, Intl.PluralRules>();
const numberFormatCache = new Map<string, Intl.NumberFormat>();

function getPluralRules(locale: string, type: "cardinal" | "ordinal"): Intl.PluralRules {
  const key = `${locale}|${type}`;
  let cached = pluralRulesCache.get(key);
  if (!cached) {
    cached = new Intl.PluralRules(locale, { type });
    pluralRulesCache.set(key, cached);
  }
  return cached;
}

function getNumberFormat(locale: string, style?: string): Intl.NumberFormat {
  const key = `${locale}|${style ?? "decimal"}`;
  let cached = numberFormatCache.get(key);
  if (!cached) {
    if (style === "percent") {
      cached = new Intl.NumberFormat(locale, { style: "percent" });
    } else if (style === "integer") {
      cached = new Intl.NumberFormat(locale, { maximumFractionDigits: 0 });
    } else {
      cached = new Intl.NumberFormat(locale);
    }
    numberFormatCache.set(key, cached);
  }
  return cached;
}

function evalNodesToString(
  nodes: readonly IcuNode[],
  locale: string,
  values: IcuValues,
  pluralValue?: number,
): string {
  let out = "";
  for (const node of nodes) {
    switch (node.type) {
      case "literal":
        out += node.value;
        break;
      case "pound":
        out += pluralValue !== undefined ? getNumberFormat(locale).format(pluralValue) : "#";
        break;
      case "argument": {
        const val = values[node.name];
        out += val === undefined || val === null ? `{${node.name}}` : String(val);
        break;
      }
      case "number": {
        const raw = values[node.name];
        const num = typeof raw === "number" ? raw : Number(raw);
        out += Number.isFinite(num)
          ? getNumberFormat(locale, node.style).format(num)
          : raw === undefined || raw === null
            ? `{${node.name}}`
            : String(raw);
        break;
      }
      case "plural": {
        const raw = values[node.name];
        const num = typeof raw === "number" ? raw : Number(raw);
        const safeNum = Number.isFinite(num) ? num : 0;
        const exactKey = `=${safeNum}`;
        const adjusted = safeNum - node.offset;
        const category = getPluralRules(locale, node.pluralType).select(adjusted);
        const branch = node.options[exactKey] ?? node.options[category] ?? node.options.other ?? [];
        out += evalNodesToString(branch, locale, values, adjusted);
        break;
      }
      case "select": {
        const key = String(values[node.name] ?? "other");
        const branch = node.options[key] ?? node.options.other ?? [];
        out += evalNodesToString(branch, locale, values, pluralValue);
        break;
      }
      case "tag":
        out += evalNodesToString(node.children, locale, values, pluralValue);
        break;
    }
  }
  return out;
}

export function formatIcuToString(pattern: string, locale: string, values: IcuValues = {}): string {
  const ast = parseIcuMessage(pattern);
  return evalNodesToString(ast, locale, values);
}

export type RichTagRenderer<T> = (tagName: string, children: Array<string | T>, key: number) => T;

function evalNodesToParts<T>(
  nodes: readonly IcuNode[],
  locale: string,
  values: IcuValues,
  renderTag: RichTagRenderer<T>,
  counter: { next: number },
  pluralValue?: number,
): Array<string | T> {
  const parts: Array<string | T> = [];

  const pushText = (text: string) => {
    if (!text) return;
    const prev = parts[parts.length - 1];
    if (typeof prev === "string") {
      parts[parts.length - 1] = prev + text;
    } else {
      parts.push(text);
    }
  };

  for (const node of nodes) {
    switch (node.type) {
      case "literal":
        pushText(node.value);
        break;
      case "pound":
        pushText(pluralValue !== undefined ? getNumberFormat(locale).format(pluralValue) : "#");
        break;
      case "argument": {
        const val = values[node.name];
        pushText(val === undefined || val === null ? `{${node.name}}` : String(val));
        break;
      }
      case "number": {
        const raw = values[node.name];
        const num = typeof raw === "number" ? raw : Number(raw);
        pushText(
          Number.isFinite(num)
            ? getNumberFormat(locale, node.style).format(num)
            : raw === undefined || raw === null
              ? `{${node.name}}`
              : String(raw),
        );
        break;
      }
      case "plural": {
        const raw = values[node.name];
        const num = typeof raw === "number" ? raw : Number(raw);
        const safeNum = Number.isFinite(num) ? num : 0;
        const exactKey = `=${safeNum}`;
        const adjusted = safeNum - node.offset;
        const category = getPluralRules(locale, node.pluralType).select(adjusted);
        const branch = node.options[exactKey] ?? node.options[category] ?? node.options.other ?? [];
        for (const child of evalNodesToParts(
          branch,
          locale,
          values,
          renderTag,
          counter,
          adjusted,
        )) {
          if (typeof child === "string") pushText(child);
          else parts.push(child);
        }
        break;
      }
      case "select": {
        const key = String(values[node.name] ?? "other");
        const branch = node.options[key] ?? node.options.other ?? [];
        for (const child of evalNodesToParts(
          branch,
          locale,
          values,
          renderTag,
          counter,
          pluralValue,
        )) {
          if (typeof child === "string") pushText(child);
          else parts.push(child);
        }
        break;
      }
      case "tag": {
        const children = evalNodesToParts(
          node.children,
          locale,
          values,
          renderTag,
          counter,
          pluralValue,
        );
        const key = counter.next;
        counter.next += 1;
        parts.push(renderTag(node.name, children, key));
        break;
      }
    }
  }

  return parts;
}

export function formatIcuToParts<T>(
  pattern: string,
  locale: string,
  values: IcuValues,
  renderTag: RichTagRenderer<T>,
): Array<string | T> {
  const ast = parseIcuMessage(pattern);
  return evalNodesToParts(ast, locale, values, renderTag, { next: 0 });
}
