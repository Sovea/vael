const MAX_HEURISTIC_TITLE_CHARS = 72;
const MAX_GENERATED_TITLE_CHARS = 64;

const MENTION_TOKEN_RE =
  /(?:^|\s)(?:@[a-zA-Z0-9._/-]+|\$[a-zA-Z0-9._:-]+|#tsk_[a-zA-Z0-9_-]+)(?=\s|$)/g;
const URL_TOKEN_RE = /https?:\/\/\S+/gi;
const LEADING_MARKUP_RE = /^(?:#+\s*|>\s*|[-*+]\s+|\d+[.)]\s+)+/;
const FENCE_LINE_RE = /^\s*```/;

function truncateTitle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const slice = text.slice(0, maxChars - 3).trimEnd();
  // Avoid splitting an ASCII word mid-token when a nearby whitespace boundary exists.
  const lastSpace = slice.lastIndexOf(" ");
  if (lastSpace > maxChars * 0.65) {
    return `${slice.slice(0, lastSpace).trimEnd()}...`;
  }
  return `${slice}...`;
}

function cleanCandidateLine(rawLine: string): string {
  let line = rawLine.trim().replace(LEADING_MARKUP_RE, "").trim();
  if (!line) return "";
  // Strip inline @repo / $skill / #tsk_... tokens when meaningful prose remains.
  const withoutMentions = line.replace(MENTION_TOKEN_RE, " ").replace(/\s+/g, " ").trim();
  if (withoutMentions.length >= 2) {
    line = withoutMentions;
  }
  // Strip bare URLs when other meaningful text remains on the line.
  const withoutUrls = line.replace(URL_TOKEN_RE, " ").replace(/\s+/g, " ").trim();
  if (withoutUrls.length >= 4) {
    line = withoutUrls;
  }
  return line.replace(/\s+/g, " ").trim();
}

/**
 * Fast, synchronous T0 fallback title derived from the user's initial prompt.
 * Prefers prose outside fenced code blocks, strips leading markdown markers and inline mention
 * tokens when prose remains, and collapses whitespace cleanly.
 */
export function deriveTaskTitleFromPrompt(prompt: string): string {
  const rawLines = prompt.split(/\r?\n/);
  let inFence = false;
  let fallbackInFence = "";

  for (const rawLine of rawLines) {
    if (FENCE_LINE_RE.test(rawLine)) {
      inFence = !inFence;
      continue;
    }
    const cleaned = cleanCandidateLine(rawLine);
    if (!cleaned) continue;
    if (!inFence) {
      return truncateTitle(cleaned, MAX_HEURISTIC_TITLE_CHARS);
    }
    if (!fallbackInFence) {
      fallbackInFence = cleaned;
    }
  }

  return fallbackInFence ? truncateTitle(fallbackInFence, MAX_HEURISTIC_TITLE_CHARS) : "";
}

const CJK_CHAR_RE = /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/;
const VAGUE_SHORT_PROMPT_RE =
  /^(?:hi|hello|hey|help|check|fix|look|see|this|that|please|pls|ok|test|ping|看看|看下|看一下|帮我看下|帮我看看|修一下|改一下|分析一下|这个|这是啥|怎么回事)[!！?？.。,\s]*$/i;

/**
 * Decides whether the first prompt carries enough semantic intent to run T1 immediate naming
 * right on task creation, or whether naming should wait until the Lead's first turn reveals intent
 * (e.g. image-only uploads or vague one-word prompts).
 */
export function isPromptInformativeForImmediateTitle(prompt: string): boolean {
  const cleaned = deriveTaskTitleFromPrompt(prompt);
  if (!cleaned) return false;
  if (VAGUE_SHORT_PROMPT_RE.test(cleaned)) return false;
  // CJK characters carry higher information density per character than Latin text.
  if (CJK_CHAR_RE.test(cleaned)) {
    return cleaned.length >= 6;
  }
  return cleaned.length >= 12 && /\s/.test(cleaned);
}

export interface TaskTitlePromptTurn {
  /** 1-based user turn number in the conversation (defaults to array index + 1). */
  turnNumber?: number;
  userPrompt: string;
  assistantSummary?: string;
  attachmentNames?: string[];
}

export interface TaskTitlePromptInput {
  mode: "initial" | "refine";
  currentTitle: string;
  turns: TaskTitlePromptTurn[];
  mountedRepos: string[];
}

const MAX_MIDDLE_SAMPLED_TURNS = 4;
const TAIL_CONTEXT_TURNS = 3;

function clipText(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, maxChars - 1).trimEnd()}…`;
}

/**
 * Selects turns to include in the title prompt while ALWAYS anchoring Turn 1 (the task's original
 * request) and preserving real turn numbers. Short histories (<= 8 turns) are included in full;
 * longer histories keep Turn 1 + evenly sampled middle user turns + the trailing turns so long
 * conversations never lose their origin.
 */
function selectAnchoredTurns(
  turns: readonly TaskTitlePromptTurn[],
): Array<{ turn: TaskTitlePromptTurn; turnNumber: number; role: "origin" | "middle" | "tail" }> {
  const indexed = turns.map((turn, idx) => ({
    turn,
    turnNumber: turn.turnNumber ?? idx + 1,
  }));
  if (indexed.length === 0) return [];

  const maxUncompressed = 1 + MAX_MIDDLE_SAMPLED_TURNS + TAIL_CONTEXT_TURNS;
  if (indexed.length <= maxUncompressed) {
    return indexed.map((entry, idx) => ({
      ...entry,
      role: idx === 0 ? "origin" : idx === indexed.length - 1 ? "tail" : "middle",
    }));
  }

  const first = indexed[0];
  if (!first) return [];

  const tailStart = indexed.length - TAIL_CONTEXT_TURNS;
  const middlePool = indexed.slice(1, tailStart);
  const selectedMiddle: typeof indexed = [];
  if (middlePool.length > 0 && MAX_MIDDLE_SAMPLED_TURNS > 0) {
    for (let slot = 0; slot < MAX_MIDDLE_SAMPLED_TURNS; slot += 1) {
      const idx = Math.floor(((slot + 0.5) * middlePool.length) / MAX_MIDDLE_SAMPLED_TURNS);
      const picked = middlePool[Math.min(idx, middlePool.length - 1)];
      if (picked && !selectedMiddle.includes(picked)) {
        selectedMiddle.push(picked);
      }
    }
  }

  const tail = indexed.slice(tailStart);
  return [
    { ...first, role: "origin" },
    ...selectedMiddle.map((entry) => ({ ...entry, role: "middle" as const })),
    ...tail.map((entry) => ({ ...entry, role: "tail" as const })),
  ];
}

/**
 * Builds a concise, deterministic prompt for stateless utility title generation (initial /
 * manual regeneration) or KEEP-or-replace calibration (refine).
 */
export function buildTaskTitlePrompt(input: TaskTitlePromptInput): string {
  const lines: string[] = [];

  if (input.mode === "initial") {
    lines.push(
      "Generate a concise, high-signal title for this software engineering task.",
      "Rules:",
      "- Match the primary language of the user's original request (Chinese -> concise Chinese, English -> concise English; keep code identifiers, repo names, and technical terms as-is).",
      "- Anchor on the core overall goal and target (e.g. 'Fix OAuth refresh race in auth-api' or '设计 Task 动态摘要命名方案').",
      "- Keep it compact for a narrow sidebar: 8-18 Chinese characters OR 3-7 English words (max 56 characters).",
      "- Strip conversational filler ('help me check', '现在的实现...', 'can you...').",
      '- Output ONLY a single JSON object with no surrounding prose or markdown: {"title":"<concise title>"}',
    );
  } else {
    lines.push(
      "Review whether the current title accurately summarizes this software engineering task's overall goal.",
      `Current title: ${input.currentTitle}`,
      "Rules:",
      '- Default to {"action":"keep"} whenever the current title already covers the task\'s core topic and intent. Do NOT reword for minor synonyms, phrasing preferences, or normal progress steps.',
      '- Always return {"action":"keep"} for routine follow-up phases of the same task (e.g. fixing a sub-bug, adding tests, resolving lint/typecheck errors, minor refactors, committing/PRs, or answering clarifying questions).',
      '- Return {"action":"replace","title":"<concise title>"} ONLY if the current title is clearly too vague/inaccurate (e.g. from an ambiguous first message), misses a newly mounted key repository, or the user explicitly upgraded or expanded the core goal (e.g. from analysis-only to full implementation).',
      "- When replacing: stay anchored on the original request while covering the overall task (never narrow the title to just the latest subtask), match the primary language of the user's original request, and keep it compact (8-18 Chinese characters OR 3-7 English words, max 56 characters).",
      '- Output ONLY the single JSON object with no surrounding prose or markdown: {"action":"keep"} or {"action":"replace","title":"<concise title>"}',
    );
  }

  if (input.mountedRepos.length > 0) {
    lines.push("", `Mounted repositories: ${input.mountedRepos.join(", ")}`);
  }

  lines.push("", "Task context:");
  const selected = selectAnchoredTurns(input.turns);
  let prevTurnNumber = 0;
  for (let i = 0; i < selected.length; i += 1) {
    const entry = selected[i];
    if (!entry) continue;
    const isFirst = i === 0;
    const isLast = i === selected.length - 1;

    if (prevTurnNumber > 0 && entry.turnNumber > prevTurnNumber + 1) {
      const skipped = entry.turnNumber - prevTurnNumber - 1;
      lines.push(`... (${skipped} intermediate user turn${skipped === 1 ? "" : "s"} omitted) ...`);
    }
    prevTurnNumber = entry.turnNumber;

    const promptBudget = isFirst ? 500 : isLast ? 340 : entry.role === "tail" ? 220 : 140;
    const parts: string[] = [];
    const promptClip = clipText(entry.turn.userPrompt, promptBudget);
    if (promptClip) parts.push(`User: ${promptClip}`);
    if (entry.turn.attachmentNames && entry.turn.attachmentNames.length > 0) {
      parts.push(`Attachments: ${entry.turn.attachmentNames.slice(0, 5).join(", ")}`);
    }
    // Include assistant summaries only on the original turn and the latest turn so intermediate
    // tactical replies do not drown out the user's overarching intent.
    if ((isFirst || isLast) && entry.turn.assistantSummary) {
      const replyClip = clipText(entry.turn.assistantSummary, isFirst ? 300 : 240);
      if (replyClip) parts.push(`Assistant outcome: ${replyClip}`);
    }
    if (parts.length > 0) {
      const label = isFirst
        ? `Turn ${entry.turnNumber} (original request)`
        : `Turn ${entry.turnNumber}`;
      lines.push(`${label}: ${parts.join(" | ")}`);
    }
  }

  return lines.join("\n");
}

const TITLE_LABEL_PREFIX_RE =
  /^(?:title|new title|task title|summary|标题|新标题|任务标题)\s*[:：]\s*/i;
const SURROUNDING_QUOTES_RE = /^[`"“”'‘’《》【】[\]]+|[`"“”'‘’《》【】[\]]+$/g;
const TRAILING_PUNCT_RE = /[。．.!?！？;；:：]+$/;

/**
 * Cleans a raw LLM title value into a single safe sidebar-ready string, or null if invalid.
 */
export function sanitizeGeneratedTitle(raw: string): string | null {
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !FENCE_LINE_RE.test(line));
  if (!firstLine) return null;

  let cleaned = firstLine
    .replace(LEADING_MARKUP_RE, "")
    .replace(TITLE_LABEL_PREFIX_RE, "")
    .replace(SURROUNDING_QUOTES_RE, "")
    .replace(/\*\*|__/g, "")
    .replace(/\s+/g, " ")
    .trim();

  // Strip trailing punctuation and surrounding quotes/brackets in either nesting order
  // (e.g. `"Fix auth."`, `` `KEEP`. ``, `Title: "实现方案"。`).
  let prev = "";
  while (cleaned !== prev) {
    prev = cleaned;
    cleaned = cleaned.replace(TRAILING_PUNCT_RE, "").replace(SURROUNDING_QUOTES_RE, "").trim();
  }

  if (cleaned.length < 2) return null;
  if (cleaned.length > MAX_GENERATED_TITLE_CHARS) {
    cleaned = truncateTitle(cleaned, MAX_GENERATED_TITLE_CHARS);
  }
  return cleaned;
}

export type ParsedTaskTitleResponse =
  | { action: "keep" }
  | { action: "replace"; title: string }
  | { action: "invalid" };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Scans `raw` for balanced JSON object literals (`{ ... }`), handling string escapes and
 * ignoring stray unmatched braces from any preceding system notice or wrapper prose.
 */
function extractJsonObjects(raw: string): Array<Record<string, unknown>> {
  const results: Array<Record<string, unknown>> = [];
  for (let start = 0; start < raw.length; start += 1) {
    if (raw[start] !== "{") continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let end = start; end < raw.length; end += 1) {
      const ch = raw[end];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          const slice = raw.slice(start, end + 1);
          try {
            const parsed: unknown = JSON.parse(slice);
            if (isPlainObject(parsed)) {
              results.push(parsed);
            }
          } catch {
            // Not a valid JSON object; continue scanning.
          }
          break;
        }
      }
    }
  }
  return results;
}

const ALLOWED_TITLE_ENVELOPE_KEYS = new Set(["action", "title"]);

function parseTitleEnvelopeObject(
  obj: Record<string, unknown>,
  mode: "initial" | "refine",
): ParsedTaskTitleResponse {
  const keys = Object.keys(obj);
  if (keys.length === 0 || keys.some((k) => !ALLOWED_TITLE_ENVELOPE_KEYS.has(k))) {
    return { action: "invalid" };
  }

  const rawAction =
    typeof obj.action === "string"
      ? obj.action.trim().toLowerCase()
      : obj.action === undefined
        ? undefined
        : null;
  if (rawAction === null) return { action: "invalid" };

  if (rawAction === "keep") {
    if (mode !== "refine") return { action: "invalid" };
    if (obj.title !== undefined && obj.title !== null && obj.title !== "") {
      return { action: "invalid" };
    }
    return { action: "keep" };
  }

  if (rawAction !== undefined && rawAction !== "replace") {
    return { action: "invalid" };
  }

  if (typeof obj.title !== "string") return { action: "invalid" };
  const cleaned = sanitizeGeneratedTitle(obj.title);
  if (!cleaned || /^keep$/i.test(cleaned)) return { action: "invalid" };
  return { action: "replace", title: cleaned };
}

/**
 * Strictly parses the structured JSON utility completion envelope for initial or refinement title
 * generation. Fails closed (`{ action: "invalid" }`) on free-form text, provider notices, or
 * error payloads so stray agent output can never corrupt a task title.
 */
export function parseTaskTitleResponse(
  raw: string,
  mode: "initial" | "refine",
): ParsedTaskTitleResponse {
  const candidates = extractJsonObjects(raw);
  // Inspect from last to first so the model's final JSON payload wins over any earlier fragments.
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const candidate = candidates[i];
    if (!candidate) continue;
    const parsed = parseTitleEnvelopeObject(candidate, mode);
    if (parsed.action !== "invalid") {
      return parsed;
    }
  }
  return { action: "invalid" };
}
