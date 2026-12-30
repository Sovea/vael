import { type IcuNode, parseIcuMessage } from "./icu.js";

const ACCENT_MAP: Readonly<Record<string, string>> = {
  A: "Å",
  B: "ß",
  C: "Ç",
  D: "Ð",
  E: "Ē",
  F: "Ƒ",
  G: "Ĝ",
  H: "Ĥ",
  I: "Ī",
  J: "Ĵ",
  K: "Ķ",
  L: "Ŀ",
  M: "Ḿ",
  N: "Ñ",
  O: "Ō",
  P: "Ƥ",
  Q: "Ɋ",
  R: "Ŕ",
  S: "Š",
  T: "Ŧ",
  U: "Ū",
  V: "Ṽ",
  W: "Ŵ",
  X: "Ẍ",
  Y: "Ŷ",
  Z: "Ž",
  a: "ā",
  b: "ƀ",
  c: "ç",
  d: "ƌ",
  e: "ē",
  f: "ƒ",
  g: "ğ",
  h: "ĥ",
  i: "ī",
  j: "ĵ",
  k: "ķ",
  l: "ŀ",
  m: "ḿ",
  n: "ń",
  o: "ō",
  p: "ƥ",
  q: "ɋ",
  r: "ŕ",
  s: "š",
  t: "ŧ",
  u: "ū",
  v: "ṽ",
  w: "ŵ",
  x: "ẋ",
  y: "ŷ",
  z: "ž",
};

const VOWELS = new Set(["a", "e", "i", "o", "u", "A", "E", "I", "O", "U"]);

function accentText(text: string): string {
  let out = "";
  let vowelCount = 0;
  for (const ch of text) {
    const mapped = ACCENT_MAP[ch] ?? ch;
    out += mapped;
    // Add ~30% expansion on every second vowel to expose layout clipping early
    if (VOWELS.has(ch)) {
      vowelCount += 1;
      if (vowelCount % 2 === 1) {
        out += mapped;
      }
    }
  }
  return out;
}

function escapeIcuLiteral(text: string): string {
  return text.replace(/'/g, "''").replace(/([{}#<>])/g, "'$1'");
}

function transformNodes(nodes: readonly IcuNode[]): string {
  let out = "";
  for (const node of nodes) {
    switch (node.type) {
      case "literal":
        out += escapeIcuLiteral(accentText(node.value));
        break;
      case "pound":
        out += "#";
        break;
      case "argument":
        out += `{${node.name}}`;
        break;
      case "number":
        out += node.style ? `{${node.name}, number, ${node.style}}` : `{${node.name}, number}`;
        break;
      case "plural": {
        const kw = node.pluralType === "ordinal" ? "selectordinal" : "plural";
        const offset = node.offset > 0 ? `offset:${node.offset} ` : "";
        const branches = Object.entries(node.options)
          .map(([sel, branch]) => `${sel} {${transformNodes(branch)}}`)
          .join(" ");
        out += `{${node.name}, ${kw}, ${offset}${branches}}`;
        break;
      }
      case "select": {
        const branches = Object.entries(node.options)
          .map(([sel, branch]) => `${sel} {${transformNodes(branch)}}`)
          .join(" ");
        out += `{${node.name}, select, ${branches}}`;
        break;
      }
      case "tag":
        out += `<${node.name}>${transformNodes(node.children)}</${node.name}>`;
        break;
    }
  }
  return out;
}

/**
 * Pseudo-localizes an ICU MessageFormat string while keeping all `{placeholders}`,
 * plural/select syntax, and `<tags>` completely intact.
 *
 * Wraps the result in `[...]` so any hardcoded, untranslated string in the UI
 * stands out immediately during development or QA.
 */
export function pseudoLocalizePattern(pattern: string): string {
  try {
    const ast = parseIcuMessage(pattern);
    return `[${transformNodes(ast)}]`;
  } catch {
    return `[${accentText(pattern)}]`;
  }
}
