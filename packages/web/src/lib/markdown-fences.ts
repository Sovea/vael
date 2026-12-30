const MARKDOWN_INFO_RE = /^(?:markdown|md|mdx)(?:\s|$)/i;
const FENCE_LINE_RE = /^([ ]{0,3})(`{3,}|~{3,})([^\n]*)$/;

export interface BalanceNestedMarkdownFencesOptions {
  /**
   * When true (active streaming), an unclosed outer `markdown` fence that already contains a
   * conflicting inner labeled fence is upgraded immediately so the inner closer does not split
   * the live block mid-stream. When false (settled static render), only outer fences with a
   * matching closing fence are upgraded so stray unclosed fences never swallow later prose.
   */
  streaming?: boolean;
}

interface ParsedFenceLine {
  indent: string;
  char: "`" | "~";
  len: number;
  rawInfo: string;
  trimmedInfo: string;
}

function parseFenceLine(lineWithoutCr: string): ParsedFenceLine | null {
  const match = FENCE_LINE_RE.exec(lineWithoutCr);
  if (!match) return null;
  const indent = match[1] ?? "";
  const fence = match[2] ?? "";
  const rawInfo = match[3] ?? "";
  const char = fence[0] === "~" ? "~" : "`";
  const trimmedInfo = rawInfo.trim();

  // CommonMark §4.5: backtick info strings cannot contain backticks (prevents matching inline ```code```).
  if (char === "`" && trimmedInfo.includes("`")) {
    return null;
  }

  return {
    indent,
    char,
    len: fence.length,
    rawInfo,
    trimmedInfo,
  };
}

function stripCr(line: string): { clean: string; suffix: string } {
  if (line.endsWith("\r")) {
    return { clean: line.slice(0, -1), suffix: "\r" };
  }
  return { clean: line, suffix: "" };
}

/**
 * Balances accidentally unescaped nested labeled fences inside ```markdown / ```md / ```mdx
 * blocks (e.g. an LLM emitting ```bash inside a 3-backtick ```markdown block).
 *
 * CommonMark §4.5 guarantees that a closing fence can never carry an info string, so a labeled
 * inner fence followed by a bare closer inside a markdown fence is structurally unambiguous.
 * Non-markdown blocks, valid 4+ backtick wrappers, and unlabeled nested fences are left intact.
 */
export function balanceNestedMarkdownFences(
  input: string,
  options?: BalanceNestedMarkdownFencesOptions,
): string {
  if (!input.includes("```") && !input.includes("~~~")) {
    return input;
  }

  const streaming = Boolean(options?.streaming);
  const lines = input.split("\n");
  let changed = false;
  let i = 0;

  while (i < lines.length) {
    const rawLine = lines[i] ?? "";
    const { clean, suffix } = stripCr(rawLine);
    const open = parseFenceLine(clean);
    if (!open) {
      i += 1;
      continue;
    }

    // Non-markdown code block: skip directly to its standard CommonMark closer so any
    // literal ```markdown string inside e.g. a TS/bash block is never touched.
    if (!MARKDOWN_INFO_RE.test(open.trimmedInfo)) {
      i += 1;
      while (i < lines.length) {
        const inner = parseFenceLine(stripCr(lines[i] ?? "").clean);
        if (
          inner &&
          inner.trimmedInfo.length === 0 &&
          inner.char === open.char &&
          inner.len >= open.len
        ) {
          break;
        }
        i += 1;
      }
      i += 1;
      continue;
    }

    // Scan inside the markdown fence, pairing inner labeled fences on a stack.
    let j = i + 1;
    const innerStack: Array<{ char: "`" | "~"; len: number }> = [];
    let maxSameCharInnerLen = 0;
    let sawNestedConflict = false;
    let outerCloseIndex = -1;

    while (j < lines.length) {
      const parsed = parseFenceLine(stripCr(lines[j] ?? "").clean);
      if (parsed) {
        if (parsed.trimmedInfo.length > 0) {
          innerStack.push({ char: parsed.char, len: parsed.len });
          if (parsed.char === open.char) {
            if (parsed.len > maxSameCharInnerLen) maxSameCharInnerLen = parsed.len;
            if (parsed.len >= open.len) sawNestedConflict = true;
          }
          j += 1;
          continue;
        }

        // Bare closing fence (no info string)
        const top = innerStack[innerStack.length - 1];
        if (top && parsed.char === top.char && parsed.len >= top.len) {
          innerStack.pop();
          if (parsed.char === open.char) {
            if (parsed.len > maxSameCharInnerLen) maxSameCharInnerLen = parsed.len;
            if (parsed.len >= open.len) sawNestedConflict = true;
          }
          j += 1;
          continue;
        }

        if (innerStack.length === 0 && parsed.char === open.char && parsed.len >= open.len) {
          outerCloseIndex = j;
          break;
        }
      }
      j += 1;
    }

    if (sawNestedConflict && (outerCloseIndex !== -1 || streaming)) {
      const nextLen = Math.max(open.len, maxSameCharInnerLen) + 1;
      const nextFence = open.char.repeat(nextLen);
      lines[i] = `${open.indent}${nextFence}${open.rawInfo}${suffix}`;
      if (outerCloseIndex !== -1) {
        const closeLine = stripCr(lines[outerCloseIndex] ?? "");
        const closeParsed = parseFenceLine(closeLine.clean);
        const closeIndent = closeParsed?.indent ?? open.indent;
        lines[outerCloseIndex] = `${closeIndent}${nextFence}${closeLine.suffix}`;
      }
      changed = true;
      i = outerCloseIndex !== -1 ? outerCloseIndex + 1 : lines.length;
    } else {
      i = outerCloseIndex !== -1 ? outerCloseIndex + 1 : j + 1;
    }
  }

  return changed ? lines.join("\n") : input;
}
