import type { Translator, VaelMessageCatalog } from "@vael/i18n";
import {
  type RunRecord,
  type RunToolCallRecord,
  type RunTranscriptBlock,
  stripMarkdownToPlainText,
} from "@vael/shared";

type TranslateFn = Translator<VaelMessageCatalog>["t"];

export type ToolCategory =
  | "read"
  | "edit"
  | "delete"
  | "move"
  | "search"
  | "execute"
  | "delegate"
  | "fetch"
  | "think"
  | "other";

export interface ToolActivityDescriptor {
  category: ToolCategory;
  activeVerb: string;
  doneVerb: string;
  failedVerb: string;
  target: string | null;
  filePath: string | null;
  outputPreview: string | null;
  isMutating: boolean;
}

export type RunLivePhase =
  | "waking"
  | "thinking"
  | "tools"
  | "subagents"
  | "blocked"
  | "streaming"
  | "settled";

export const ACTIVE_RECENT_STEPS_WINDOW = 2;
export const ACTIVE_COMPRESS_THRESHOLD = 3;
export const ACTIVE_VISIBLE_SEGMENTS_LIMIT = 12;
export const SETTLED_AUTO_EXPAND_MAX_ENTRIES = 3;
export const LEDGER_PAGE_SIZE = 20;

export type LedgerStepEntry =
  | { kind: "tool"; key: string; tool: RunToolCallRecord }
  | { kind: "prose"; key: string; text: string }
  | { kind: "thought"; key: string; text: string };

export interface WorkGroupSegment {
  kind: "work_group";
  key: string;
  settledTools: Extract<LedgerStepEntry, { kind: "tool" }>[];
  entries: LedgerStepEntry[];
  stepCount: number;
  editedFileCount: number;
  thoughtCount: number;
  summaryLabel: string;
}

export interface ProseSegment {
  kind: "prose";
  key: string;
  text: string;
  isTrailing: boolean;
}

export type TurnTimelineSegment = WorkGroupSegment | ProseSegment;

export interface SegmentedTurnTimeline {
  segments: TurnTimelineSegment[];
  allProcessEntries: LedgerStepEntry[];
  finalText: string | null;
}

export interface LedgerWindowSlice<T> {
  visible: T[];
  hiddenCount: number;
  nextPageCount: number;
}
export interface RunLiveSummary {
  phase: RunLivePhase;
  tone: "live" | "blocked" | "settled";
  wakingLabel: string;
  activeTools: RunToolCallRecord[];
  latestThought: string | null;
  thoughtFocus: string | null;
  blockedReason: "permission" | "elicitation" | "decision" | null;
  frontierLabel: string;
  receiptLabel: string;
  isRedirected: boolean;
  isStopped: boolean;
  stepCount: number;
  editedFileCount: number;
}

/**
 * Returns true when a run was stopped directly by the user (plain cancellation
 * without an error payload or system/steer interruption reason).
 */
export function isUserStoppedRun(
  run: Pick<RunRecord, "status"> & {
    interruptedReason?: string | null;
    errorMessage?: string | null;
  },
): boolean {
  return (
    run.status === "cancelled" &&
    !run.interruptedReason &&
    !(run.errorMessage && run.errorMessage.trim().length > 0)
  );
}

const FILE_PATH_KEYS = [
  "path",
  "file_path",
  "filePath",
  "Path",
  "TargetFile",
  "target_file",
  "AbsolutePath",
  "absolute_path",
  "file",
  "filename",
  "directory",
  "DirectoryPath",
  "dir_path",
] as const;

const COMMAND_KEYS = ["command", "CommandLine", "cmd", "script"] as const;
const SEARCH_KEYS = [
  "query",
  "Query",
  "pattern",
  "Pattern",
  "regex",
  "search",
  "glob",
  "SearchTerm",
] as const;
const URL_KEYS = ["url", "Url", "uri", "href"] as const;

const CATEGORY_VERBS: Record<
  ToolCategory,
  { active: string; done: string; failed: string; mutating: boolean }
> = {
  read: { active: "Reading", done: "Read", failed: "Read failed", mutating: false },
  edit: { active: "Editing", done: "Edited", failed: "Edit failed", mutating: true },
  delete: { active: "Removing", done: "Removed", failed: "Remove failed", mutating: true },
  move: { active: "Moving", done: "Moved", failed: "Move failed", mutating: true },
  search: { active: "Searching", done: "Searched", failed: "Search failed", mutating: false },
  execute: { active: "Running", done: "Ran", failed: "Command failed", mutating: false },
  delegate: {
    active: "Delegating",
    done: "Delegated",
    failed: "Delegation failed",
    mutating: false,
  },
  fetch: { active: "Fetching", done: "Fetched", failed: "Fetch failed", mutating: false },
  think: { active: "Thinking", done: "Reasoned", failed: "Reasoning failed", mutating: false },
  other: { active: "Running", done: "Ran", failed: "Failed", mutating: false },
};

function resolveCategoryVerbs(
  category: ToolCategory,
  t?: TranslateFn,
): { active: string; done: string; failed: string; mutating: boolean } {
  const fallback = CATEGORY_VERBS[category];
  if (!t) return fallback;
  switch (category) {
    case "read":
      return {
        active: t("tasks.liveActivity.verb.read.active"),
        done: t("tasks.liveActivity.verb.read.done"),
        failed: t("tasks.liveActivity.verb.read.failed"),
        mutating: fallback.mutating,
      };
    case "edit":
      return {
        active: t("tasks.liveActivity.verb.edit.active"),
        done: t("tasks.liveActivity.verb.edit.done"),
        failed: t("tasks.liveActivity.verb.edit.failed"),
        mutating: fallback.mutating,
      };
    case "delete":
      return {
        active: t("tasks.liveActivity.verb.delete.active"),
        done: t("tasks.liveActivity.verb.delete.done"),
        failed: t("tasks.liveActivity.verb.delete.failed"),
        mutating: fallback.mutating,
      };
    case "move":
      return {
        active: t("tasks.liveActivity.verb.move.active"),
        done: t("tasks.liveActivity.verb.move.done"),
        failed: t("tasks.liveActivity.verb.move.failed"),
        mutating: fallback.mutating,
      };
    case "search":
      return {
        active: t("tasks.liveActivity.verb.search.active"),
        done: t("tasks.liveActivity.verb.search.done"),
        failed: t("tasks.liveActivity.verb.search.failed"),
        mutating: fallback.mutating,
      };
    case "execute":
      return {
        active: t("tasks.liveActivity.verb.execute.active"),
        done: t("tasks.liveActivity.verb.execute.done"),
        failed: t("tasks.liveActivity.verb.execute.failed"),
        mutating: fallback.mutating,
      };
    case "delegate":
      return {
        active: t("tasks.liveActivity.verb.delegate.active"),
        done: t("tasks.liveActivity.verb.delegate.done"),
        failed: t("tasks.liveActivity.verb.delegate.failed"),
        mutating: fallback.mutating,
      };
    case "fetch":
      return {
        active: t("tasks.liveActivity.verb.fetch.active"),
        done: t("tasks.liveActivity.verb.fetch.done"),
        failed: t("tasks.liveActivity.verb.fetch.failed"),
        mutating: fallback.mutating,
      };
    case "think":
      return {
        active: t("tasks.liveActivity.verb.think.active"),
        done: t("tasks.liveActivity.verb.think.done"),
        failed: t("tasks.liveActivity.verb.think.failed"),
        mutating: fallback.mutating,
      };
    case "other":
      return {
        active: t("tasks.liveActivity.verb.other.active"),
        done: t("tasks.liveActivity.verb.other.done"),
        failed: t("tasks.liveActivity.verb.other.failed"),
        mutating: fallback.mutating,
      };
  }
}

const ACP_KIND_TO_CATEGORY: Record<string, ToolCategory> = {
  read: "read",
  edit: "edit",
  delete: "delete",
  move: "move",
  search: "search",
  execute: "execute",
  think: "think",
  fetch: "fetch",
};

const PREFORMATTED_TITLE_RE =
  /^(read|reading|view|viewing|open|opening|list|listing|edit|editing|write|writing|update|updating|patch|patching|create|creating|delete|deleting|remove|removing|move|moving|rename|renaming|search|searching|grep|grepping|find|finding|run|running|exec|executing|fetch|fetching|delegate|delegating)\s+(.+)$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pickString(rec: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const val = rec[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return null;
}

export function fileBasename(rawPath: string): string {
  const clean = rawPath.replace(/[\\/]+$/, "");
  const parts = clean.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? clean;
}

export function extractToolFilePath(input: unknown): string | null {
  if (!isRecord(input)) return null;
  return pickString(input, FILE_PATH_KEYS);
}

function unwrapShellWrapper(raw: string): string {
  const trimmed = raw.trim();
  const match =
    /^(?:\/usr\/bin\/env\s+)?(?:(?:\/[\w.-]+)*\/)?(?:ba|z|da|a)?sh\s+-[a-z]*c[a-z]*\s+([\s\S]+)$/i.exec(
      trimmed,
    );
  if (!match?.[1]) return trimmed;
  const inner = match[1].trim();
  if (
    inner.length >= 2 &&
    ((inner.startsWith('"') && inner.endsWith('"')) ||
      (inner.startsWith("'") && inner.endsWith("'")))
  ) {
    return inner
      .slice(1, -1)
      .replace(/\\(["'\\])/g, "$1")
      .trim();
  }
  // Handle truncated wrapper payloads clipped before their closing quote.
  if (inner.length >= 2 && (inner.startsWith('"') || inner.startsWith("'"))) {
    return inner.slice(1).trim();
  }
  return inner;
}

export function compactCommand(raw: string): string {
  const unwrapped = unwrapShellWrapper(raw);
  const firstLine =
    unwrapped
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0) ?? unwrapped.trim();
  // Strip noisy leading `set -... &&` or `cd <dir> &&` prefixes so the real command stands out.
  const stripped = firstLine
    .replace(/^(?:set\s+-[a-z]+\s*(?:&&|;)\s*)+/i, "")
    .replace(/^(?:cd\s+(?:"[^"]+"|'[^']+'|\S+)\s*&&\s*)+/, "");
  return stripped.length > 180 ? `${stripped.slice(0, 179)}…` : stripped;
}

function compactUrl(raw: string): string {
  try {
    const u = new URL(raw);
    const path = u.pathname === "/" ? "" : u.pathname;
    const combined = `${u.hostname}${path}`;
    return combined.length > 120 ? `${combined.slice(0, 119)}…` : combined;
  } catch {
    return raw.length > 120 ? `${raw.slice(0, 119)}…` : raw;
  }
}

function stripToolNamespace(rawName: string): string {
  // Handles `mcp__vael__vael_spawn_run`, `default_api:read_file`, `functions.bash`, etc.
  return rawName
    .replace(/^mcp__[^_]+__/i, "")
    .replace(/^[a-z0-9_-]+[:./]/i, "")
    .trim();
}

function humanizeToolName(rawName: string): string {
  const cleaned = stripToolNamespace(rawName)
    .replace(/^vael_/i, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || rawName;
}

function classifyByVerbWord(verb: string): ToolCategory | null {
  const v = verb.toLowerCase();
  if (
    v.startsWith("read") ||
    v.startsWith("view") ||
    v.startsWith("open") ||
    v.startsWith("list")
  ) {
    return "read";
  }
  if (
    v.startsWith("edit") ||
    v.startsWith("writ") ||
    v.startsWith("updat") ||
    v.startsWith("patch") ||
    v.startsWith("creat")
  ) {
    return "edit";
  }
  if (v.startsWith("delet") || v.startsWith("remov")) return "delete";
  if (v.startsWith("mov") || v.startsWith("renam")) return "move";
  if (v.startsWith("search") || v.startsWith("grep") || v.startsWith("find")) return "search";
  if (v.startsWith("run") || v.startsWith("exec")) return "execute";
  if (v.startsWith("fetch")) return "fetch";
  if (v.startsWith("delegat")) return "delegate";
  return null;
}

function classifyByName(rawName: string): ToolCategory | null {
  const norm = stripToolNamespace(rawName).toLowerCase();
  if (
    /^(read|view|cat|open_file|get_file|list_dir|ls|stat|inspect|file_outline|view_code)/.test(norm)
  ) {
    return "read";
  }
  if (
    /^(edit|write|patch|replace|multi_edit|create_file|insert|apply_patch|str_replace|notebook_edit)/.test(
      norm,
    ) ||
    norm.includes("write_to_file") ||
    norm.includes("replace_file")
  ) {
    return "edit";
  }
  if (/^(delete|remove|rm|unlink)/.test(norm)) return "delete";
  if (/^(move|rename|mv)/.test(norm)) return "move";
  if (
    /^(grep|search|find|glob|rg|ripgrep|codebase|symbol|locate)/.test(norm) ||
    norm.includes("search")
  ) {
    return norm.includes("web") ? "fetch" : "search";
  }
  if (/^(bash|shell|sh|zsh|run_command|exec|terminal|command|cmd|powershell)/.test(norm)) {
    return "execute";
  }
  if (
    norm.includes("spawn_run") ||
    norm.includes("subagent") ||
    norm.includes("delegate") ||
    norm === "task"
  ) {
    return "delegate";
  }
  if (/^(fetch|web|http|curl|browse|read_url)/.test(norm)) return "fetch";
  if (/^(think|plan|reason|todo|update_steps)/.test(norm)) return "think";
  return null;
}

function classifyByInputShape(input: unknown): ToolCategory | null {
  if (!isRecord(input)) return null;
  if (pickString(input, COMMAND_KEYS)) return "execute";
  if (pickString(input, URL_KEYS)) return "fetch";
  if (pickString(input, SEARCH_KEYS)) return "search";
  if (pickString(input, FILE_PATH_KEYS)) {
    if (
      "Replacement" in input ||
      "ReplacementContent" in input ||
      "new_string" in input ||
      "Content" in input ||
      "content" in input ||
      "Edits" in input ||
      "edits" in input
    ) {
      return "edit";
    }
    return "read";
  }
  return null;
}

function extractOutputPreview(output: unknown): string | null {
  if (output === null || output === undefined) return null;
  let text = "";
  if (typeof output === "string") {
    text = output;
  } else if (isRecord(output)) {
    const candidate =
      pickString(output, ["summary", "message", "stdout", "text", "output"]) ?? null;
    if (candidate) text = candidate;
  }
  if (!text) return null;
  const trimmed = text.trim();
  // Avoid displaying raw JSON blobs as a prose preview line.
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) return null;
  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const lastLine = lines[lines.length - 1] ?? "";
  if (!lastLine) return null;
  return lastLine.length > 96 ? `${lastLine.slice(0, 95)}…` : lastLine;
}

/**
 * Translates any ACP / MCP tool call record into a human-readable verb, category, target, and
 * clickable file path without depending on a single provider's tool naming conventions.
 */
export function describeToolActivity(
  tool: RunToolCallRecord,
  t?: TranslateFn,
): ToolActivityDescriptor {
  const inputRec = isRecord(tool.input) ? tool.input : null;
  const rawKind = tool.kind?.toLowerCase().trim() ?? "";
  const acpCategory = rawKind ? (ACP_KIND_TO_CATEGORY[rawKind] ?? null) : null;

  // Detect ACP titles that already pair a verb and target (e.g., "Read src/App.tsx").
  const titleMatch = PREFORMATTED_TITLE_RE.exec(tool.name.trim());
  const titleVerbCategory = titleMatch?.[1] ? classifyByVerbWord(titleMatch[1]) : null;
  const titleTarget = titleMatch?.[2]?.trim() || null;

  const category: ToolCategory =
    acpCategory ??
    classifyByName(tool.name) ??
    titleVerbCategory ??
    classifyByInputShape(tool.input) ??
    "other";

  const verbs = resolveCategoryVerbs(category, t);
  const filePath = extractToolFilePath(tool.input);

  let target: string | null = null;
  if (category === "execute") {
    const cmd = inputRec ? pickString(inputRec, COMMAND_KEYS) : null;
    target = cmd ? compactCommand(cmd) : titleTarget ? compactCommand(titleTarget) : null;
  } else if (category === "search") {
    const q = inputRec ? pickString(inputRec, SEARCH_KEYS) : null;
    if (q) {
      const shortQ = q.length > 44 ? `${q.slice(0, 43)}…` : q;
      target = `"${shortQ}"`;
    } else if (titleTarget) {
      target = titleTarget.length > 48 ? `${titleTarget.slice(0, 47)}…` : titleTarget;
    }
  } else if (category === "fetch") {
    const url = inputRec ? pickString(inputRec, URL_KEYS) : null;
    target = url ? compactUrl(url) : titleTarget;
  } else if (category === "delegate") {
    const delegateTarget = inputRec
      ? (pickString(inputRec, ["profileId", "role", "cwdScope", "agentId", "alias"]) ?? null)
      : null;
    target = delegateTarget ?? titleTarget;
  } else if (filePath) {
    target = fileBasename(filePath);
  } else if (titleTarget) {
    target = titleTarget.length > 52 ? `${titleTarget.slice(0, 51)}…` : titleTarget;
  }

  // Fallback target when a custom or unrecognized tool has no structured input target.
  if (!target && category === "other") {
    target = humanizeToolName(tool.name);
  }

  return {
    category,
    activeVerb: verbs.active,
    doneVerb: verbs.done,
    failedVerb: verbs.failed,
    target,
    filePath,
    outputPreview: extractOutputPreview(tool.output),
    isMutating: verbs.mutating,
  };
}

/** Formats a live elapsed duration as a compact monotonic clock (e.g., `0:04`, `1:12`). */
export function formatElapsedClock(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

/** Formats a settled or per-step duration concisely (`0.4s`, `14s`, `1m 12s`). */
export function formatStepDuration(ms: number): string | null {
  if (!Number.isFinite(ms) || ms < 0) return null;
  if (ms < 100) return "0.1s";
  const secs = ms / 1000;
  if (secs < 10) return `${secs.toFixed(1)}s`;
  if (secs < 60) return `${Math.round(secs)}s`;
  const mins = Math.floor(secs / 60);
  const rem = Math.round(secs % 60);
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

/**
 * Extracts a calm short focus headline and clean plain-text tail from streaming thought markdown
 * for the soft-masked Thought Whisper viewport.
 */
export function extractThoughtWhisper(text: string): { focus: string | null; tail: string } {
  // Check for a bold reasoning heading like `**Checking layout tokens**`.
  const boldHeadingMatch = /\*\*([^*\n]{3,68})\*\*/g;
  let lastHeading: string | null = null;
  for (const match of text.matchAll(boldHeadingMatch)) {
    const candidate = match[1]?.trim();
    if (candidate) lastHeading = candidate;
  }

  const plain = stripMarkdownToPlainText(text).replace(/\s+/g, " ").trim();
  const tail = plain.length > 360 ? `…${plain.slice(-360).trimStart()}` : plain;
  return { focus: lastHeading, tail };
}

/** Formats a single-line human summary for a single active tool (used in pills & subagents). */
export function formatToolFrontierLine(tool: RunToolCallRecord, t?: TranslateFn): string {
  const desc = describeToolActivity(tool, t);
  return desc.target ? `${desc.activeVerb} ${desc.target}` : desc.activeVerb;
}

/**
 * Computes the complete live phase, frontier copy, and settled editorial receipt for any run
 * across Lead turns, delegated subagents, review turns, and floating telemetry pills.
 */
export function deriveRunLiveState(params: {
  run: Pick<RunRecord, "status" | "startedAt" | "endedAt" | "createdAt" | "waitingForRunIds"> & {
    id?: string;
    interruptedReason?: string | null;
    errorMessage?: string | null;
  };
  blocks: readonly RunTranscriptBlock[];
  mountEventCount?: number;
  activeSubagentCount?: number;
  hasPendingPermission?: boolean;
  hasPendingElicitation?: boolean;
  hasPendingDecision?: boolean;
  hasDeltaContext?: boolean;
  idlePlaceholder?: string;
  t?: TranslateFn;
}): RunLiveSummary {
  const {
    run,
    blocks,
    mountEventCount = 0,
    activeSubagentCount = 0,
    hasPendingPermission = false,
    hasPendingElicitation = false,
    hasPendingDecision = false,
    hasDeltaContext = false,
    idlePlaceholder,
    t,
  } = params;

  const isStreaming =
    run.status === "queued" || run.status === "starting" || run.status === "running";

  const activeTools: RunToolCallRecord[] = [];
  let toolCount = 0;
  let thoughtCount = 0;
  let latestThought: string | null = null;
  const editedPaths = new Set<string>();
  let untitledEditCount = 0;

  for (const block of blocks) {
    if (block.kind === "tool") {
      toolCount += 1;
      if (isStreaming && block.tool.status === "running") {
        activeTools.push(block.tool);
      }
      const desc = describeToolActivity(block.tool);
      if (desc.isMutating && block.tool.status !== "failed") {
        if (desc.filePath) editedPaths.add(desc.filePath);
        else untitledEditCount += 1;
      }
    } else if (block.kind === "thought") {
      if (block.text.trim().length > 0) {
        thoughtCount += 1;
        latestThought = block.text;
      }
    }
  }

  const lastBlock = blocks[blocks.length - 1] ?? null;
  const hasTrailingText = lastBlock?.kind === "text" && lastBlock.text.trim().length > 0;
  const hasTrailingThought = lastBlock?.kind === "thought" && lastBlock.text.trim().length > 0;
  const editedFileCount = editedPaths.size + untitledEditCount;
  const stepCount = toolCount + mountEventCount;

  const waitingChildrenCount =
    activeSubagentCount > 0 ? activeSubagentCount : run.waitingForRunIds.length;

  let blockedReason: "permission" | "elicitation" | "decision" | null = null;
  if (hasPendingPermission) blockedReason = "permission";
  else if (hasPendingElicitation) blockedReason = "elicitation";
  else if (hasPendingDecision || run.status === "waiting_decision") blockedReason = "decision";

  let wakingLabel =
    idlePlaceholder?.replace(/[.…]+$/, "") ||
    (t ? t("tasks.liveActivity.waking.default") : "Waking session");
  if (run.id?.startsWith("opt_")) {
    wakingLabel = t ? t("tasks.liveActivity.waking.sending") : "Sending";
  } else if (run.status === "queued") {
    wakingLabel =
      mountEventCount > 0
        ? t
          ? t("tasks.liveActivity.waking.preparingWorkspace")
          : "Preparing workspace"
        : t
          ? t("tasks.liveActivity.waking.startingWorkspace")
          : "Starting workspace";
  } else if (run.status === "waiting_node") {
    wakingLabel = t ? t("tasks.liveActivity.waking.waitingMachine") : "Waiting for machine";
  } else if (hasDeltaContext && blocks.length === 0) {
    wakingLabel = t ? t("tasks.liveActivity.waking.syncingContext") : "Syncing context";
  }

  let phase: RunLivePhase = "settled";
  if (blockedReason) {
    phase = "blocked";
  } else if (isStreaming) {
    if (activeTools.length > 0) {
      phase = "tools";
    } else if (hasTrailingText) {
      phase = "streaming";
    } else if (waitingChildrenCount > 0) {
      phase = "subagents";
    } else if (hasTrailingThought || stepCount > 0 || thoughtCount > 0) {
      phase = "thinking";
    } else {
      phase = "waking";
    }
  } else if (run.status === "waiting_children" || waitingChildrenCount > 0) {
    phase = "subagents";
  } else if (run.status === "waiting_node") {
    phase = "waking";
  }

  const tone: RunLiveSummary["tone"] =
    phase === "blocked" ? "blocked" : phase === "settled" ? "settled" : "live";

  const whisper = hasTrailingThought && latestThought ? extractThoughtWhisper(latestThought) : null;

  // Concise single-line frontier label for floating pills and collapsed subagent cards.
  let frontierLabel = wakingLabel;
  if (phase === "blocked") {
    frontierLabel =
      blockedReason === "permission"
        ? t
          ? t("tasks.liveActivity.frontier.approvalNeeded")
          : "Approval needed"
        : blockedReason === "elicitation"
          ? t
            ? t("tasks.liveActivity.frontier.waitingInput")
            : "Waiting for your input"
          : t
            ? t("tasks.liveActivity.frontier.waitingDecision")
            : "Waiting for your decision";
  } else if (phase === "tools" && activeTools.length > 0) {
    const first = activeTools[0];
    if (first && activeTools.length === 1) {
      frontierLabel = formatToolFrontierLine(first, t);
    } else if (first) {
      const desc = describeToolActivity(first, t);
      frontierLabel = t
        ? t("tasks.liveActivity.frontier.toolsActive", {
            verb: desc.activeVerb,
            count: activeTools.length,
          })
        : `${desc.activeVerb} (${activeTools.length} active)`;
    }
  } else if (phase === "subagents") {
    frontierLabel =
      waitingChildrenCount > 0
        ? t
          ? t("tasks.liveActivity.frontier.waitingSubagents", { count: waitingChildrenCount })
          : `Waiting on ${waitingChildrenCount} subagent${waitingChildrenCount > 1 ? "s" : ""}`
        : t
          ? t("tasks.liveActivity.frontier.coordinatingSubagents")
          : "Coordinating subagents";
  } else if (phase === "thinking") {
    frontierLabel = whisper?.focus
      ? t
        ? t("tasks.liveActivity.frontier.thinkingFocus", { focus: whisper.focus })
        : `Thinking — ${whisper.focus}`
      : t
        ? t("tasks.liveActivity.frontier.thinking")
        : "Thinking";
  } else if (phase === "streaming") {
    frontierLabel = t ? t("tasks.liveActivity.frontier.writingResponse") : "Writing response";
  }

  // Editorial completion receipt (e.g., "Worked 23s — 7 steps, 2 files edited").
  const durationMs =
    run.startedAt && run.endedAt && run.endedAt >= run.startedAt
      ? run.endedAt - run.startedAt
      : null;
  const durationText = durationMs !== null ? formatStepDuration(durationMs) : null;

  const detailParts: string[] = [];
  if (stepCount > 0) {
    detailParts.push(
      t
        ? t("tasks.liveActivity.detail.steps", { count: stepCount })
        : `${stepCount} step${stepCount === 1 ? "" : "s"}`,
    );
  }
  if (editedFileCount > 0) {
    detailParts.push(
      t
        ? t("tasks.liveActivity.detail.filesEdited", { count: editedFileCount })
        : `${editedFileCount} file${editedFileCount === 1 ? "" : "s"} edited`,
    );
  }
  if (stepCount === 0 && thoughtCount > 0) {
    detailParts.push(
      t
        ? t("tasks.liveActivity.detail.reasoningNotes", { count: thoughtCount })
        : `${thoughtCount} reasoning note${thoughtCount === 1 ? "" : "s"}`,
    );
  }

  const isRedirected = run.status === "cancelled" && run.interruptedReason === "steered";
  const isStopped = isUserStoppedRun(run);
  const detailText = detailParts.join(", ");

  let receiptLabel: string;
  if (isRedirected) {
    if (durationText && detailParts.length > 0) {
      receiptLabel = t
        ? t("tasks.liveActivity.receipt.redirectedAfterDetail", {
            duration: durationText,
            detail: detailText,
          })
        : `Redirected after ${durationText} — ${detailText}`;
    } else if (detailParts.length > 0) {
      receiptLabel = t
        ? t("tasks.liveActivity.receipt.redirectedDetail", { detail: detailText })
        : `Redirected — ${detailText}`;
    } else if (durationText) {
      receiptLabel = t
        ? t("tasks.liveActivity.receipt.redirectedAfter", { duration: durationText })
        : `Redirected after ${durationText}`;
    } else {
      receiptLabel = t ? t("tasks.liveActivity.receipt.redirected") : "Redirected";
    }
  } else if (isStopped) {
    if (durationText && detailParts.length > 0) {
      receiptLabel = t
        ? t("tasks.liveActivity.receipt.stoppedAfterDetail", {
            duration: durationText,
            detail: detailText,
          })
        : `Stopped after ${durationText} — ${detailText}`;
    } else if (detailParts.length > 0) {
      receiptLabel = t
        ? t("tasks.liveActivity.receipt.stoppedDetail", { detail: detailText })
        : `Stopped — ${detailText}`;
    } else {
      receiptLabel = t ? t("tasks.liveActivity.receipt.stopped") : "Stopped";
    }
  } else if (durationText && detailParts.length > 0) {
    receiptLabel =
      stepCount === 0 && thoughtCount > 0
        ? t
          ? t("tasks.liveActivity.receipt.thoughtFor", { duration: durationText })
          : `Thought for ${durationText}`
        : t
          ? t("tasks.liveActivity.receipt.workedDetail", {
              duration: durationText,
              detail: detailText,
            })
          : `Worked ${durationText} — ${detailText}`;
  } else if (detailParts.length > 0) {
    receiptLabel = detailText;
  } else if (durationText) {
    receiptLabel = t
      ? t("tasks.liveActivity.receipt.worked", { duration: durationText })
      : `Worked ${durationText}`;
  } else {
    receiptLabel = t ? t("tasks.liveActivity.receipt.activity") : "Activity";
  }

  return {
    phase,
    tone,
    wakingLabel,
    activeTools,
    latestThought: whisper?.tail ?? null,
    thoughtFocus: whisper?.focus ?? null,
    blockedReason,
    frontierLabel,
    receiptLabel,
    isRedirected,
    isStopped,
    stepCount,
    editedFileCount,
  };
}

function buildWorkGroupSummary(
  stepCount: number,
  editedFileCount: number,
  thoughtCount: number,
  t?: TranslateFn,
): string {
  const parts: string[] = [];
  if (stepCount > 0) {
    parts.push(
      t
        ? t("tasks.liveActivity.detail.steps", { count: stepCount })
        : `${stepCount} step${stepCount === 1 ? "" : "s"}`,
    );
  }
  if (editedFileCount > 0) {
    parts.push(
      t
        ? t("tasks.liveActivity.detail.filesEdited", { count: editedFileCount })
        : `${editedFileCount} file${editedFileCount === 1 ? "" : "s"} edited`,
    );
  }
  if (stepCount === 0 && thoughtCount > 0) {
    parts.push(
      thoughtCount === 1
        ? t
          ? t("tasks.liveActivity.detail.reasoningNoteSingle")
          : "Reasoning note"
        : t
          ? t("tasks.liveActivity.detail.reasoningNotes", { count: thoughtCount })
          : `${thoughtCount} reasoning notes`,
    );
  }
  return parts.length > 0
    ? parts.join(" · ")
    : t
      ? t("tasks.liveActivity.receipt.activity")
      : "Activity";
}

/**
 * Splits a turn's transcript blocks into chronological alternating work groups (tools + thoughts)
 * and assistant prose milestones. Keeps intermediate narration decoupled from tool queues so
 * prose never bounces between active/settled lanes or gets evicted by high-volume tool calls.
 */
export function segmentTurnBlocks(
  blocks: readonly RunTranscriptBlock[],
  activeToolCount: number,
  t?: TranslateFn,
): SegmentedTurnTimeline {
  const lastBlock = blocks[blocks.length - 1] ?? null;
  const hasTrailingFinalText =
    lastBlock?.kind === "text" && lastBlock.text.trim().length > 0 && activeToolCount === 0;

  const segments: TurnTimelineSegment[] = [];
  const allProcessEntries: LedgerStepEntry[] = [];

  let workGroupIdx = 0;
  let proseIdx = 0;
  let pendingEntries: LedgerStepEntry[] = [];
  let pendingSettledTools: Extract<LedgerStepEntry, { kind: "tool" }>[] = [];
  let pendingStepCount = 0;
  let pendingThoughtCount = 0;
  let pendingEditedPaths = new Set<string>();
  let pendingUntitledEdits = 0;

  const flushWorkGroup = () => {
    if (pendingEntries.length === 0) return;
    const editedFileCount = pendingEditedPaths.size + pendingUntitledEdits;
    segments.push({
      kind: "work_group",
      key: `wg-${workGroupIdx}`,
      settledTools: pendingSettledTools,
      entries: pendingEntries,
      stepCount: pendingStepCount,
      editedFileCount,
      thoughtCount: pendingThoughtCount,
      summaryLabel: buildWorkGroupSummary(
        pendingStepCount,
        editedFileCount,
        pendingThoughtCount,
        t,
      ),
    });
    workGroupIdx += 1;
    pendingEntries = [];
    pendingSettledTools = [];
    pendingStepCount = 0;
    pendingThoughtCount = 0;
    pendingEditedPaths = new Set<string>();
    pendingUntitledEdits = 0;
  };

  for (let i = 0; i < blocks.length; i += 1) {
    const b = blocks[i];
    if (!b) continue;
    const isFinalTrailing = hasTrailingFinalText && i === blocks.length - 1;

    if (b.kind === "text") {
      if (b.text.trim().length === 0) continue;
      flushWorkGroup();
      segments.push({
        kind: "prose",
        key: `prose-${proseIdx}`,
        text: b.text,
        isTrailing: isFinalTrailing,
      });
      proseIdx += 1;
      if (!isFinalTrailing) {
        allProcessEntries.push({ kind: "prose", key: `txt-${i}`, text: b.text });
      }
      continue;
    }

    if (b.kind === "tool") {
      const entry: Extract<LedgerStepEntry, { kind: "tool" }> = {
        kind: "tool",
        key: `tool-${b.tool.id}`,
        tool: b.tool,
      };
      pendingEntries.push(entry);
      allProcessEntries.push(entry);
      if (b.tool.status !== "running") {
        pendingSettledTools.push(entry);
        pendingStepCount += 1;
        const desc = describeToolActivity(b.tool);
        if (desc.isMutating && b.tool.status !== "failed") {
          if (desc.filePath) pendingEditedPaths.add(desc.filePath);
          else pendingUntitledEdits += 1;
        }
      }
      continue;
    }

    if (b.kind === "thought" && b.text.trim().length > 0) {
      const entry: LedgerStepEntry = { kind: "thought", key: `th-${i}`, text: b.text };
      pendingEntries.push(entry);
      allProcessEntries.push(entry);
      pendingThoughtCount += 1;
    }
  }

  flushWorkGroup();

  return {
    segments,
    allProcessEntries,
    finalText: hasTrailingFinalText && lastBlock?.kind === "text" ? lastBlock.text : null,
  };
}

/**
 * Slices the tail of a potentially large ledger list so expanding a 150-step turn stays bounded
 * and progressive (showing the most recent `visibleLimit` entries first).
 */
export function computeLedgerWindow<T>(
  items: readonly T[],
  visibleLimit: number,
  pageSize = LEDGER_PAGE_SIZE,
): LedgerWindowSlice<T> {
  if (items.length <= visibleLimit) {
    return {
      visible: [...items],
      hiddenCount: 0,
      nextPageCount: 0,
    };
  }
  const safeLimit = Math.max(1, visibleLimit);
  const hiddenCount = items.length - safeLimit;
  return {
    visible: items.slice(hiddenCount),
    hiddenCount,
    nextPageCount: Math.min(pageSize, hiddenCount),
  };
}

/**
 * Decides whether a settled turn's Work Receipt should default to expanded when the user has not
 * explicitly toggled it. Keeps large abnormal/no-reply turns collapsed so they never flood the view.
 */
export function shouldAutoExpandSettledReceipt(params: {
  finalText: string | null;
  processEntryCount: number;
  mountEventCount: number;
  inheritedExpandIntent?: boolean;
  isStopped?: boolean;
}): boolean {
  if (params.inheritedExpandIntent) return true;
  if (params.isStopped) return false;
  const totalCount = params.processEntryCount + params.mountEventCount;
  if (totalCount === 0) return false;
  if (params.finalText !== null) return false;
  return totalCount <= SETTLED_AUTO_EXPAND_MAX_ENTRIES;
}
