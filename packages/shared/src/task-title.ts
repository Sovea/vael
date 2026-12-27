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

export interface TaskTitlePromptInput {
  mode: "initial" | "refine";
  currentTitle: string;
  turns: Array<{
    userPrompt: string;
    assistantSummary?: string;
    attachmentNames?: string[];
  }>;
  mountedRepos: string[];
}

function clipText(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, maxChars - 1).trimEnd()}…`;
}

/**
 * Builds a concise, deterministic prompt for stateless utility title generation (T1 initial) or
 * KEEP-or-replace refinement (T2 evolution).
 */
export function buildTaskTitlePrompt(input: TaskTitlePromptInput): string {
  const lines: string[] = [];

  if (input.mode === "initial") {
    lines.push(
      "Generate a concise, high-signal title for this software engineering task.",
      "Rules:",
      "- Match the user's primary language (Chinese -> concise Chinese, English -> concise English; keep code identifiers, repo names, and technical terms as-is).",
      "- Capture the core action and target (e.g. 'Fix OAuth refresh race in auth-api' or '设计 Task 动态摘要命名方案').",
      "- Keep it compact for a narrow sidebar: 8-18 Chinese characters OR 3-7 English words (max 56 characters).",
      "- Strip conversational filler ('help me check', '现在的实现...', 'can you...').",
      '- Output ONLY a single JSON object with no surrounding prose or markdown: {"title":"<concise title>"}',
    );
  } else {
    lines.push(
      "Review whether the current title still accurately summarizes this software engineering task as it evolved.",
      `Current title: ${input.currentTitle}`,
      "Rules:",
      '- Return {"action":"keep"} if the current title still accurately covers the task\'s overall topic and intent. Do NOT reword for minor synonyms or phrasing preferences.',
      '- Return {"action":"replace","title":"<concise title>"} ONLY if the current title is too vague/misleading, or if the task\'s main focus clearly shifted or expanded.',
      "- When replacing: match the user's primary language, stay compact (8-18 Chinese characters OR 3-7 English words, max 56 characters), and capture the overall task rather than just the latest tiny detail.",
      '- Output ONLY the single JSON object with no surrounding prose or markdown: {"action":"keep"} or {"action":"replace","title":"<concise title>"}',
    );
  }

  if (input.mountedRepos.length > 0) {
    lines.push("", `Mounted repositories: ${input.mountedRepos.join(", ")}`);
  }

  lines.push("", "Task context:");
  const recentTurns = input.turns.slice(-5);
  for (let i = 0; i < recentTurns.length; i += 1) {
    const turn = recentTurns[i];
    if (!turn) continue;
    const parts: string[] = [];
    const promptClip = clipText(turn.userPrompt, 500);
    if (promptClip) parts.push(`User: ${promptClip}`);
    if (turn.attachmentNames && turn.attachmentNames.length > 0) {
      parts.push(`Attachments: ${turn.attachmentNames.slice(0, 5).join(", ")}`);
    }
    const replyClip = turn.assistantSummary ? clipText(turn.assistantSummary, 320) : "";
    if (replyClip) parts.push(`Assistant outcome: ${replyClip}`);
    if (parts.length > 0) {
      lines.push(`Turn ${i + 1}: ${parts.join(" | ")}`);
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
