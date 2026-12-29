import { isValidReferenceLeftBoundary, type PromptSigil } from "./prompt-tokens.js";

export type ComposerTriggerPrefix = PromptSigil;

export interface ComposerTriggerMatch {
  readonly trigger: ComposerTriggerPrefix;
  readonly query: string;
  readonly nodeKey: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface CaretTextSnapshot {
  readonly isCollapsed: boolean;
  readonly nodeKey: string;
  readonly text: string;
  readonly offset: number;
  /** True when any preceding sibling in the same paragraph contains non-whitespace text or a ReferenceNode. */
  readonly hasNonEmptyPrevSibling: boolean;
  /** Trailing character of an immediately preceding TextNode sibling (only relevant if unmerged during IME). */
  readonly prevSiblingLastChar?: string;
}

export type TriggerUpdateOrigin =
  | "typing"
  | "selection"
  | "paste"
  | "cut"
  | "historic"
  | "hydrate"
  | "dismiss";

export interface TriggerDismissedAnchor {
  readonly nodeKey: string;
  readonly startOffset: number;
  readonly trigger: ComposerTriggerPrefix;
}

export interface TriggerSessionState {
  readonly active: ComposerTriggerMatch | null;
  readonly dismissed: TriggerDismissedAnchor | null;
}

export const INITIAL_TRIGGER_SESSION: TriggerSessionState = {
  active: null,
  dismissed: null,
};

const TRIGGER_SUFFIX_RE = /([@/$])([\p{L}\p{N}._-]*)$/u;
const SEGMENT_BOUNDARY_RE = /[-_./\s]/;

/**
 * Pure detection of a trigger token (`@query`, `$query`, or line-start `/query`) immediately
 * before a collapsed caret, validated via the shared token left-boundary rules.
 */
export function detectTriggerAtCaret(caret: CaretTextSnapshot | null): ComposerTriggerMatch | null {
  if (!caret?.isCollapsed) return null;

  const textBefore = caret.text.slice(0, caret.offset);
  const match = textBefore.match(TRIGGER_SUFFIX_RE);
  if (!match?.[1]) return null;

  const trigger = match[1] as ComposerTriggerPrefix;
  const query = match[2] ?? "";
  const startOffset = caret.offset - query.length - 1;

  if (trigger === "/") {
    if (caret.hasNonEmptyPrevSibling) return null;
    if (textBefore.slice(0, startOffset).trim().length > 0) return null;
  } else {
    const charBefore = startOffset > 0 ? textBefore[startOffset - 1] : caret.prevSiblingLastChar;
    if (!isValidReferenceLeftBoundary(trigger, charBefore)) {
      return null;
    }
  }

  return {
    trigger,
    query,
    nodeKey: caret.nodeKey,
    startOffset,
    endOffset: caret.offset,
  };
}

function sameAnchor(
  a: { nodeKey: string; startOffset: number; trigger: ComposerTriggerPrefix },
  b: { nodeKey: string; startOffset: number; trigger: ComposerTriggerPrefix },
): boolean {
  return a.nodeKey === b.nodeKey && a.startOffset === b.startOffset && a.trigger === b.trigger;
}

/**
 * Explicit Trigger Session state machine.
 *
 * Invariants:
 * - Paste, cut, undo/redo (`historic`), and programmatic hydration (`hydrate`) NEVER open a
 *   trigger session and always close an open one.
 * - Pure caret movement (`selection`) never opens a closed session; if a session is already
 *   open, moving the caret within the same trigger anchor keeps it open, and moving out closes it.
 * - Typing (`typing`) opens a closed session ONLY when the trigger at `(nodeKey, startOffset)`
 *   was newly introduced by this edit (preventing popups when editing pasted/existing `@foo` text).
 * - Explicit `dismiss` (Escape) remembers the anchor so continuing to type inside that same
 *   token will not re-open the palette.
 */
export function nextTriggerSession(
  state: TriggerSessionState,
  input: {
    readonly origin: TriggerUpdateOrigin;
    readonly caret: CaretTextSnapshot | null;
    readonly prevCaret: CaretTextSnapshot | null;
    readonly rememberDismiss?: boolean;
  },
): TriggerSessionState {
  if (input.origin === "dismiss") {
    const dismissed =
      input.rememberDismiss && state.active
        ? {
            nodeKey: state.active.nodeKey,
            startOffset: state.active.startOffset,
            trigger: state.active.trigger,
          }
        : null;
    return { active: null, dismissed };
  }

  if (
    input.origin === "paste" ||
    input.origin === "cut" ||
    input.origin === "historic" ||
    input.origin === "hydrate"
  ) {
    return INITIAL_TRIGGER_SESSION;
  }

  const candidate = detectTriggerAtCaret(input.caret);

  if (input.origin === "selection") {
    if (!state.active) {
      const nextDismissed =
        state.dismissed && candidate && sameAnchor(state.dismissed, candidate)
          ? state.dismissed
          : null;
      return nextDismissed === state.dismissed ? state : { active: null, dismissed: nextDismissed };
    }
    if (candidate && sameAnchor(state.active, candidate)) {
      return { active: candidate, dismissed: null };
    }
    return INITIAL_TRIGGER_SESSION;
  }

  // origin === "typing"
  if (!candidate) {
    return state.active === null && state.dismissed === null ? state : INITIAL_TRIGGER_SESSION;
  }

  if (state.dismissed && sameAnchor(state.dismissed, candidate)) {
    return state.active === null ? state : { active: null, dismissed: state.dismissed };
  }

  if (state.active && sameAnchor(state.active, candidate)) {
    return { active: candidate, dismissed: null };
  }

  // Closed session (or different anchor): only open if this typing edit newly introduced the trigger.
  const prev = input.prevCaret;
  const hadSameTriggerBefore = Boolean(
    prev?.isCollapsed &&
      prev.nodeKey === candidate.nodeKey &&
      prev.text[candidate.startOffset] === candidate.trigger &&
      prev.offset >= candidate.startOffset + 1,
  );

  if (hadSameTriggerBefore) {
    return state.active === null && state.dismissed === null ? state : INITIAL_TRIGGER_SESSION;
  }

  return { active: candidate, dismissed: null };
}

function rankFieldMatch(value: string, query: string): number | null {
  const lower = value.trim().toLowerCase();
  if (!lower) return null;
  if (lower === query) return 0;
  if (lower.startsWith(query)) return 1;

  let idx = lower.indexOf(query);
  while (idx !== -1) {
    if (idx > 0 && SEGMENT_BOUNDARY_RE.test(lower[idx - 1] ?? "")) {
      return 2;
    }
    idx = lower.indexOf(query, idx + 1);
  }

  if (lower.includes(query)) return 3;
  return null;
}

/**
 * Computes a deterministic relevance tier for a trigger palette candidate.
 * Lower scores rank higher:
 * - `0`: empty query or exact primary field match
 * - `1`: primary prefix match
 * - `2`: primary word/segment boundary match (e.g. `ipc` in `electron-ipc-service`)
 * - `3`: primary substring match
 * - `4`: secondary field (e.g. skill/command description) substring match
 * - `null`: no match
 */
export function rankTriggerMatch(
  query: string,
  primaryFields: readonly string[],
  secondaryFields?: readonly string[],
): number | null {
  const q = query.trim().toLowerCase();
  if (!q) return 0;

  let best: number | null = null;
  for (const field of primaryFields) {
    const score = rankFieldMatch(field, q);
    if (score !== null && (best === null || score < best)) {
      best = score;
      if (best === 0) return 0;
    }
  }
  if (best !== null) return best;

  if (secondaryFields) {
    for (const field of secondaryFields) {
      if (field.toLowerCase().includes(q)) {
        return 4;
      }
    }
  }

  return null;
}
