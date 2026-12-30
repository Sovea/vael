import { z } from "zod";

export type PromptSigil = "$" | "@" | "/";

export const PromptReferenceInputSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("machine"),
    nodeId: z.string().min(1),
  }),
  z.object({
    kind: z.literal("preset"),
    profileId: z.string().min(1),
  }),
  z.object({
    kind: z.literal("skill"),
    name: z.string().min(1),
  }),
  z.object({
    kind: z.literal("task"),
    taskId: z.string().min(1),
  }),
]);
export type PromptReferenceInput = z.infer<typeof PromptReferenceInputSchema>;

export const MAX_PROMPT_REFERENCES_PER_TURN = 64;

/**
 * Characters that bind to `@` as part of an email address, handle, or escaped sequence.
 * Everything else (start of line, whitespace, CJK characters, CJK/Latin punctuation)
 * is a valid left boundary for `@` mentions and inline references.
 */
const AT_BLOCKED_LEFT_RE = /[a-zA-Z0-9._%+-\\]/;

/**
 * Characters that bind to `$` as part of an identifier, currency chain, or escaped sequence.
 */
const DOLLAR_BLOCKED_LEFT_RE = /[a-zA-Z0-9_$\\]/;

/**
 * Characters immediately following a reference body that indicate a compound path,
 * scoped npm package (e.g. `@vael/shared`), or chained handle rather than a standalone token.
 */
const TOKEN_BLOCKED_RIGHT_RE = /[a-zA-Z0-9_/@-]/;

/**
 * Single source of truth for whether a sigil (`@`, `$`, `/`) has a valid left boundary.
 */
export function isValidReferenceLeftBoundary(
  sigil: PromptSigil,
  charBefore: string | undefined,
  textBeforeOnLine?: string,
): boolean {
  if (sigil === "/") {
    if (textBeforeOnLine !== undefined) {
      return textBeforeOnLine.trim().length === 0;
    }
    return !charBefore || /\s/.test(charBefore);
  }
  if (!charBefore) return true;
  if (sigil === "@") return !AT_BLOCKED_LEFT_RE.test(charBefore);
  return !DOLLAR_BLOCKED_LEFT_RE.test(charBefore);
}

/**
 * Single source of truth for whether a reference token has a valid right boundary.
 */
export function isValidReferenceRightBoundary(
  sigil: PromptSigil,
  charAfter: string | undefined,
): boolean {
  if (!charAfter) return true;
  if (sigil === "/") {
    return !/[a-zA-Z0-9_/-]/.test(charAfter);
  }
  return !TOKEN_BLOCKED_RIGHT_RE.test(charAfter);
}

export interface MarkdownCodeRange {
  readonly start: number;
  readonly end: number;
}

/**
 * Finds all CommonMark fenced code blocks (```` ``` ```` / `~~~`) and inline code spans
 * (`` `...` ``) in `text`. Returns non-overlapping ranges sorted by `start`.
 */
export function findMarkdownCodeRanges(text: string): MarkdownCodeRange[] {
  const ranges: MarkdownCodeRange[] = [];
  const len = text.length;
  let i = 0;

  while (i < len) {
    const atLineStart = i === 0 || text[i - 1] === "\n";
    if (atLineStart) {
      let indent = 0;
      while (indent < 3 && i + indent < len && text[i + indent] === " ") {
        indent += 1;
      }
      const fenceStart = i + indent;
      const ch = text[fenceStart];
      if (ch === "`" || ch === "~") {
        let fenceLen = 0;
        while (fenceStart + fenceLen < len && text[fenceStart + fenceLen] === ch) {
          fenceLen += 1;
        }
        if (fenceLen >= 3) {
          const lineEndIdx = text.indexOf("\n", fenceStart + fenceLen);
          const lineEnd = lineEndIdx === -1 ? len : lineEndIdx;
          const infoString = text.slice(fenceStart + fenceLen, lineEnd);
          // CommonMark: backtick fence info strings cannot contain backticks (prevents
          // misclassifying a single-line triple-backtick inline code span as a fenced block).
          if (ch === "~" || !infoString.includes("`")) {
            let scan = lineEndIdx === -1 ? len : lineEndIdx + 1;
            let blockEnd = len;
            while (scan < len) {
              const nextNl = text.indexOf("\n", scan);
              const curLineEnd = nextNl === -1 ? len : nextNl;
              let closeIndent = 0;
              while (
                closeIndent < 3 &&
                scan + closeIndent < curLineEnd &&
                text[scan + closeIndent] === " "
              ) {
                closeIndent += 1;
              }
              const closeStart = scan + closeIndent;
              let closeLen = 0;
              while (closeStart + closeLen < curLineEnd && text[closeStart + closeLen] === ch) {
                closeLen += 1;
              }
              if (closeLen >= fenceLen) {
                const trailing = text.slice(closeStart + closeLen, curLineEnd);
                if (/^[ \t\r]*$/.test(trailing)) {
                  blockEnd = nextNl === -1 ? len : nextNl + 1;
                  break;
                }
              }
              scan = nextNl === -1 ? len : nextNl + 1;
            }
            ranges.push({ start: i, end: blockEnd });
            i = blockEnd;
            continue;
          }
        }
      }
    }

    if (text[i] === "`") {
      let tickLen = 0;
      while (i + tickLen < len && text[i + tickLen] === "`") {
        tickLen += 1;
      }
      let scan = i + tickLen;
      let matchedEnd = -1;
      while (scan < len) {
        if (text[scan] === "`") {
          let runLen = 0;
          while (scan + runLen < len && text[scan + runLen] === "`") {
            runLen += 1;
          }
          if (runLen === tickLen) {
            matchedEnd = scan + runLen;
            break;
          }
          scan += runLen;
          continue;
        }
        scan += 1;
      }
      if (matchedEnd !== -1) {
        ranges.push({ start: i, end: matchedEnd });
        i = matchedEnd;
        continue;
      }
      // Unclosed backtick run stays literal text.
      i += tickLen;
      continue;
    }

    i += 1;
  }

  return ranges;
}

export function isOffsetInsideCodeRanges(
  offset: number,
  ranges: readonly MarkdownCodeRange[],
): boolean {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const range = ranges[mid];
    if (!range) break;
    if (offset < range.start) {
      hi = mid - 1;
    } else if (offset >= range.end) {
      lo = mid + 1;
    } else {
      return true;
    }
  }
  return false;
}

export interface ScannedPromptToken {
  readonly sigil: PromptSigil;
  readonly body: string;
  readonly raw: string;
  readonly start: number;
  readonly end: number;
}

/**
 * Scans boundary-validated `$`, `@`, or `/` tokens across `text`, skipping Markdown fenced
 * code blocks and inline code spans by default.
 */
export function scanPromptSigilTokens(
  text: string,
  options?: {
    sigils?: readonly PromptSigil[];
    skipCode?: boolean;
    codeRanges?: readonly MarkdownCodeRange[];
  },
): ScannedPromptToken[] {
  if (!text) return [];
  const allowedSigils = options?.sigils ? new Set<PromptSigil>(options.sigils) : null;
  const skipCode = options?.skipCode !== false;
  const codeRanges = skipCode ? (options?.codeRanges ?? findMarkdownCodeRanges(text)) : [];

  const regex = /([$@/])([a-zA-Z0-9][a-zA-Z0-9._-]*)/g;
  const tokens: ScannedPromptToken[] = [];

  for (const match of text.matchAll(regex)) {
    const start = match.index ?? 0;
    const sigil = match[1] as PromptSigil;
    if (allowedSigils && !allowedSigils.has(sigil)) continue;
    if (skipCode && isOffsetInsideCodeRanges(start, codeRanges)) continue;

    const rawBody = match[2] ?? "";
    const body = rawBody.replace(/[._-]+$/, "");
    if (!body) continue;

    const end = start + 1 + body.length;
    const charBefore = start > 0 ? text[start - 1] : undefined;
    const lineStart = text.lastIndexOf("\n", start - 1) + 1;
    const beforeOnLine = text.slice(lineStart, start);
    if (!isValidReferenceLeftBoundary(sigil, charBefore, beforeOnLine)) continue;

    const charAfter = end < text.length ? text[end] : undefined;
    if (!isValidReferenceRightBoundary(sigil, charAfter)) continue;

    tokens.push({
      sigil,
      body,
      raw: text.slice(start, end),
      start,
      end,
    });
  }

  return tokens;
}

const BARE_TASK_ID_RE = /(?<![a-zA-Z0-9_])tsk_\d{8}_[a-z0-9]{6,16}\b/gi;
const TASK_ID_BODY_RE = /^tsk_\d{8}_[a-z0-9]{6,16}$/i;

/**
 * Extracts bare `tsk_YYYYMMDD_xxxxxxxx` task IDs outside Markdown code spans.
 */
export function extractBareTaskIds(
  text: string,
  options?: { skipCode?: boolean; codeRanges?: readonly MarkdownCodeRange[] },
): string[] {
  if (!text?.includes("tsk_")) return [];
  const skipCode = options?.skipCode !== false;
  const codeRanges = skipCode ? (options?.codeRanges ?? findMarkdownCodeRanges(text)) : [];
  const out: string[] = [];
  const seen = new Set<string>();

  for (const match of text.matchAll(BARE_TASK_ID_RE)) {
    const start = match.index ?? 0;
    if (skipCode && isOffsetInsideCodeRanges(start, codeRanges)) continue;
    const id = match[0];
    if (!id) continue;
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(id);
  }
  return out;
}

export interface PlainTextAtReferenceCatalog {
  readonly repoSlugs?: readonly string[];
  readonly profiles?: ReadonlyArray<{ id: string; name: string }>;
  readonly nodes?: ReadonlyArray<{ id: string; name: string }>;
  readonly currentNodeId?: string | null;
}

export interface ResolvedPlainTextAtReferences {
  readonly taskIds: string[];
  readonly profileIds: string[];
  readonly nodeIds: string[];
}

/**
 * Resolves `@` references in plain text (CLI / API / legacy callers without structured
 * editor references) using a single priority-disambiguated pass outside Markdown code spans.
 * Priority per `@token`: `repo > task > preset > machine` (matching the web tokenizer).
 */
export function resolvePlainTextAtReferences(
  text: string,
  catalog: PlainTextAtReferenceCatalog,
): ResolvedPlainTextAtReferences {
  const taskIds: string[] = [];
  const profileIds: string[] = [];
  const nodeIds: string[] = [];
  if (!text) return { taskIds, profileIds, nodeIds };

  const codeRanges = findMarkdownCodeRanges(text);

  const repoSlugSet = new Set<string>();
  for (const slug of catalog.repoSlugs ?? []) {
    repoSlugSet.add(slug.trim().toLowerCase());
  }

  const profileById = new Map<string, string>();
  const profileByName = new Map<string, string>();
  for (const p of catalog.profiles ?? []) {
    profileById.set(p.id.toLowerCase(), p.id);
    profileByName.set(p.name.trim().toLowerCase(), p.id);
  }

  const nodeById = new Map<string, string>();
  const nodeByName = new Map<string, string>();
  if ((catalog.nodes?.length ?? 0) >= 2) {
    for (const n of catalog.nodes ?? []) {
      nodeById.set(n.id.toLowerCase(), n.id);
      nodeByName.set(n.name.trim().toLowerCase(), n.id);
    }
  }

  const seenTasks = new Set<string>();
  const seenProfiles = new Set<string>();
  const seenNodes = new Set<string>();

  if (text.includes("@")) {
    const tokens = scanPromptSigilTokens(text, { sigils: ["@"], codeRanges });
    for (const tok of tokens) {
      const lower = tok.body.toLowerCase();

      // 1. Registered/mounted repo slug takes precedence and consumes the token.
      if (repoSlugSet.has(lower)) {
        continue;
      }

      // 2. Task reference (`@tsk_YYYYMMDD_xxxxxxxx`)
      if (TASK_ID_BODY_RE.test(tok.body)) {
        if (!seenTasks.has(lower)) {
          seenTasks.add(lower);
          taskIds.push(tok.body);
        }
        continue;
      }

      // 3. Enabled Orchestrator preset
      const profileId = profileById.get(lower) ?? profileByName.get(lower);
      if (profileId) {
        if (!seenProfiles.has(profileId)) {
          seenProfiles.add(profileId);
          profileIds.push(profileId);
        }
        continue;
      }

      // 4. Execution machine (only when >= 2 machines are registered and target != current node)
      const nodeId = nodeById.get(lower) ?? nodeByName.get(lower);
      if (nodeId && (!catalog.currentNodeId || nodeId !== catalog.currentNodeId)) {
        if (!seenNodes.has(nodeId)) {
          seenNodes.add(nodeId);
          nodeIds.push(nodeId);
        }
      }
    }
  }

  // Also include bare `tsk_...` IDs outside code blocks.
  for (const id of extractBareTaskIds(text, { codeRanges })) {
    const key = id.toLowerCase();
    if (!seenTasks.has(key)) {
      seenTasks.add(key);
      taskIds.push(id);
    }
  }

  return { taskIds, profileIds, nodeIds };
}
