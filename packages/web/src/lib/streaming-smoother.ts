import { useEffect, useRef, useState } from "react";

const INSTANT_CATCHUP_BACKLOG = 1200;
const DRAIN_MAX_BACKLOG = 400;
const BASE_UNITS_PER_SEC = 96;
const BACKLOG_ACCEL_FACTOR = 3.2;
const MAX_UNITS_PER_SEC = 480;
const DRAIN_MIN_UNITS_PER_SEC = 420;
const DRAIN_MAX_UNITS_PER_SEC = 960;
const DRAIN_TARGET_DURATION_SEC = 0.16;
const MAX_FRAME_DELTA_MS = 48;
const TARGET_BUFFER_SEC = 0.085;
const MAX_TARGET_BUFFER_CHARS = 48;
const MAX_LINK_URL_SCAN = 512;
const MAX_WORD_SNAP_CHARS = 6;
const MAX_VELOCITY_ACCEL_PER_SEC = 1400;
const MAX_VELOCITY_DECEL_PER_SEC = 900;

function isHighSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

function isCjkOrFullwidth(code: number): boolean {
  return (
    (code >= 0x2e80 && code <= 0x9fff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xff00 && code <= 0xffef)
  );
}

function isAsciiWordChar(code: number): boolean {
  return (
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    (code >= 0x30 && code <= 0x39)
  );
}

function isAsciiUpper(code: number): boolean {
  return code >= 0x41 && code <= 0x5a;
}

function isAsciiLower(code: number): boolean {
  return code >= 0x61 && code <= 0x7a;
}

function visualUnitCost(code: number): number {
  if (isCjkOrFullwidth(code)) return 1.65;
  // Markdown inline delimiters carry zero or minimal visible width
  if (
    code === 0x2a || // *
    code === 0x5f || // _
    code === 0x60 || // `
    code === 0x7e || // ~
    code === 0x5b || // [
    code === 0x5d // ]
  ) {
    return 0.25;
  }
  return 1.0;
}

/**
 * Finds the matching `)` for a Markdown link URL starting at `openParenIdx` (`(`).
 * Returns:
 * - index of closing `)` when complete within `targetText`
 * - `-1` when still streaming inside the URL (no `\n` yet, within scan bound)
 * - `-2` when this is not a valid single-line Markdown link URL (hit newline or scan limit)
 */
function findMarkdownLinkCloseParen(targetText: string, openParenIdx: number): number {
  const limit = Math.min(targetText.length, openParenIdx + MAX_LINK_URL_SCAN);
  let depth = 0;
  for (let i = openParenIdx; i < limit; i += 1) {
    const ch = targetText.charCodeAt(i);
    if (ch === 0x0a || ch === 0x0d) {
      return -2;
    }
    if (ch === 0x28) {
      // '('
      depth += 1;
    } else if (ch === 0x29) {
      // ')'
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return limit < targetText.length ? -2 : -1;
}

/**
 * Checks whether `pos` is currently sitting right after `](` of an active link URL,
 * or if `targetText` has a `](` immediately at `pos - 1` / `pos`.
 */
function countBackticksOnCurrentLine(text: string, endPos: number): number {
  const lineStart = text.lastIndexOf("\n", endPos - 1) + 1;
  let count = 0;
  for (let i = lineStart; i < endPos; i += 1) {
    if (text.charCodeAt(i) === 0x60) count += 1;
  }
  return count;
}

/**
 * Advances `currentLen` forward by `visualBudget` visual units while respecting:
 * - Atomic skipping of invisible Markdown link URLs `[label](url)` (zero freeze on long file paths)
 * - Holding cleanly at `](` while a link URL is still mid-flight so `@pierre/words` keeps
 *   rendering `<a data-markdown-incomplete>label</a>` without per-byte churn
 * - Natural ASCII word-ending snap (up to 6 chars) to reduce mid-word line-wrap flicker
 * - Avoiding bare empty inline code pills (`` ` ``) or empty list bullets (`\n- `) when
 *   following characters are already buffered
 * - UTF-16 surrogate-pair safety
 */
export function advanceSyntaxAwareReveal(
  currentLen: number,
  targetText: string,
  visualBudget: number,
  options?: { allowHoldForIncompleteUrl?: boolean },
): { nextLen: number; unitsSpent: number; heldForIncompleteUrl: boolean } {
  const allowHold = options?.allowHoldForIncompleteUrl ?? true;
  const targetLen = targetText.length;
  if (currentLen >= targetLen) {
    return { nextLen: targetLen, unitsSpent: 0, heldForIncompleteUrl: false };
  }

  // If we were previously parked right after `](` waiting for the URL to close,
  // re-check whether the closing `)` has now arrived.
  if (
    currentLen >= 2 &&
    targetText.charCodeAt(currentLen - 1) === 0x28 &&
    targetText.charCodeAt(currentLen - 2) === 0x5d
  ) {
    const closeIdx = findMarkdownLinkCloseParen(targetText, currentLen - 1);
    if (closeIdx === -1 && allowHold) {
      return { nextLen: currentLen, unitsSpent: 0, heldForIncompleteUrl: true };
    }
    if (closeIdx >= 0) {
      const afterClose = closeIdx + 1;
      const rest = advanceSyntaxAwareReveal(afterClose, targetText, visualBudget, options);
      return {
        nextLen: Math.max(afterClose, rest.nextLen),
        unitsSpent: rest.unitsSpent,
        heldForIncompleteUrl: rest.heldForIncompleteUrl,
      };
    }
  }

  let pos = currentLen;
  let spent = 0;

  while (pos < targetLen && spent < visualBudget) {
    const ch = targetText.charCodeAt(pos);

    // Check for Markdown link URL opener `](` so invisible URLs never stall visible cadence.
    if (ch === 0x5d && pos + 1 < targetLen && targetText.charCodeAt(pos + 1) === 0x28) {
      const closeIdx = findMarkdownLinkCloseParen(targetText, pos + 1);
      if (closeIdx >= 0) {
        pos = closeIdx + 1;
        spent += 0.25;
        continue;
      }
      if (closeIdx === -1 && allowHold) {
        // Hold right after `](` so @pierre/words renders clean incomplete link label with zero URL churn.
        pos = pos + 2;
        return { nextLen: pos, unitsSpent: spent, heldForIncompleteUrl: true };
      }
    }

    spent += visualUnitCost(ch);
    pos += 1;

    if (pos < targetLen && isHighSurrogate(ch)) {
      pos += 1;
    }
  }

  // Natural word snap: if we landed mid-ASCII-word, finish short words cleanly (<= 6 chars)
  // while breaking cleanly on camelCase transitions so huge identifiers still stream smoothly.
  if (
    pos < targetLen &&
    pos > currentLen &&
    isAsciiWordChar(targetText.charCodeAt(pos - 1)) &&
    isAsciiWordChar(targetText.charCodeAt(pos))
  ) {
    let lookahead = pos;
    const maxSnap = Math.min(targetLen, pos + MAX_WORD_SNAP_CHARS);
    while (lookahead < maxSnap && isAsciiWordChar(targetText.charCodeAt(lookahead))) {
      const prev = targetText.charCodeAt(lookahead - 1);
      const curr = targetText.charCodeAt(lookahead);
      if (isAsciiLower(prev) && isAsciiUpper(curr)) {
        break;
      }
      lookahead += 1;
    }
    if (lookahead === targetLen || !isAsciiWordChar(targetText.charCodeAt(lookahead))) {
      for (let i = pos; i < lookahead; i += 1) {
        spent += visualUnitCost(targetText.charCodeAt(i));
      }
      pos = lookahead;
    }
  }

  // Avoid stopping inside a double-char emphasis opener (`**`, `__`, `~~`) or empty backtick / bullet shell
  // when subsequent characters are already buffered in `targetText`.
  if (pos < targetLen && pos > 0) {
    const lastCh = targetText.charCodeAt(pos - 1);
    const nextCh = targetText.charCodeAt(pos);

    // Complete paired delimiter (`**`, `__`, `~~`) + first visible char
    if (
      (lastCh === 0x2a || lastCh === 0x5f || lastCh === 0x7e) &&
      nextCh === lastCh &&
      pos + 1 <= targetLen
    ) {
      pos += 1;
      if (pos < targetLen && targetText.charCodeAt(pos) !== 0x0a) {
        const c = targetText.charCodeAt(pos);
        pos += 1;
        if (pos < targetLen && isHighSurrogate(c)) pos += 1;
      }
    }

    // Never leave an empty freshly-opened inline code pill (` `) when characters follow it
    if (
      pos < targetLen &&
      targetText.charCodeAt(pos - 1) === 0x60 &&
      targetText.charCodeAt(pos) !== 0x60 &&
      targetText.charCodeAt(pos) !== 0x0a &&
      countBackticksOnCurrentLine(targetText, pos) % 2 === 1
    ) {
      const end = Math.min(targetLen, pos + 3);
      while (pos < end && targetText.charCodeAt(pos) !== 0x0a) {
        const c = targetText.charCodeAt(pos);
        pos += 1;
        if (pos < targetLen && isHighSurrogate(c)) pos += 1;
        if (c === 0x60) break;
      }
    }

    // Never leave a freshly started empty list marker (`\n- `, `\n* `, `\n1. `) when its text is buffered
    if (pos < targetLen) {
      const lineStart = targetText.lastIndexOf("\n", pos - 1) + 1;
      const linePrefix = targetText.slice(lineStart, pos);
      if (/^\s*(?:[-*+]|\d+[.)])\s+$/.test(linePrefix) && targetText.charCodeAt(pos) !== 0x0a) {
        const c = targetText.charCodeAt(pos);
        pos += 1;
        if (pos < targetLen && isHighSurrogate(c)) pos += 1;
      }
    }

    // If our lookahead landed right at `](`, handle the link URL immediately as well
    if (
      pos < targetLen &&
      targetText.charCodeAt(pos - 1) === 0x5d &&
      targetText.charCodeAt(pos) === 0x28
    ) {
      const closeIdx = findMarkdownLinkCloseParen(targetText, pos);
      if (closeIdx >= 0) {
        pos = closeIdx + 1;
      } else if (closeIdx === -1 && allowHold) {
        return { nextLen: pos + 1, unitsSpent: spent, heldForIncompleteUrl: true };
      }
    }
  }

  // Surrogate-pair final guard
  if (pos < targetLen && pos > 0 && isHighSurrogate(targetText.charCodeAt(pos - 1))) {
    pos += 1;
  }

  return {
    nextLen: Math.min(targetLen, pos),
    unitsSpent: spent,
    heldForIncompleteUrl: false,
  };
}

/**
 * Pure adaptive catch-up step calculation for smooth streaming text reveal.
 * - Low backlog: steady, comfortable reading cadence (~96 visual units/sec)
 * - Growing backlog: accelerates smoothly up to 480 units/sec so fast models never lag behind
 * - Huge backlog (e.g. background tab wakeup): snaps immediately to avoid stale replay
 * - Syntax-aware: skips invisible Markdown link URLs and preserves word/surrogate boundaries
 */
export function computeNextRevealLength(
  currentLen: number,
  targetLen: number,
  dtMs: number,
  targetText: string,
): number {
  if (currentLen >= targetLen) return targetLen;
  const backlog = targetLen - currentLen;
  if (backlog >= INSTANT_CATCHUP_BACKLOG) return targetLen;

  const clampedDt = Math.min(MAX_FRAME_DELTA_MS, Math.max(4, dtMs));
  const unitsPerSec = Math.min(
    MAX_UNITS_PER_SEC,
    BASE_UNITS_PER_SEC + backlog * BACKLOG_ACCEL_FACTOR,
  );
  const budget = Math.max(1, (unitsPerSec * clampedDt) / 1000);
  const { nextLen } = advanceSyntaxAwareReveal(currentLen, targetText, budget);
  return Math.min(targetLen, nextLen);
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export interface SmoothedStreamingState {
  text: string;
  /** True while smoothly draining the last few characters after `isStreaming` becomes `false`. */
  isDraining: boolean;
}

/**
 * Smooths bursty streaming Markdown deltas into a steady 60/120fps reveal cadence while preserving:
 * - Zero latency on static/historical messages (`isStreaming === false` on mount)
 * - Zero replay when mounting an already-populated live reply (starts at initial `content.length`)
 * - EWMA arrival-rate tracking with fractional frame budgets (identical speed at 60Hz and 120Hz)
 * - Syntax-aware advancement (atomically skips invisible Markdown URLs, avoids empty code pills)
 * - Smooth ~160ms tail drain when streaming finishes instead of an abrupt multi-line pop
 * - Full respect for `prefers-reduced-motion: reduce`
 */
export function useSmoothedStreamingState(
  content: string,
  isStreaming: boolean,
): SmoothedStreamingState {
  const [revealedLen, setRevealedLen] = useState<number>(() => content.length);
  const [isDraining, setIsDraining] = useState<boolean>(false);

  const revealedLenRef = useRef<number>(content.length);
  const targetRef = useRef<string>(content);
  const isStreamingRef = useRef<boolean>(isStreaming);
  const wasStreamingRef = useRef<boolean>(isStreaming);
  const rafRef = useRef<number | null>(null);
  const lastTsRef = useRef<number>(0);

  // EWMA arrival-rate & velocity smoothing state
  const prevTargetLenRef = useRef<number>(content.length);
  const lastArrivalTsRef = useRef<number>(0);
  const ewmaRateRef = useRef<number>(BASE_UNITS_PER_SEC);
  const velocityRef = useRef<number>(BASE_UNITS_PER_SEC);
  const budgetRef = useRef<number>(0);

  targetRef.current = content;
  isStreamingRef.current = isStreaming;

  useEffect(() => {
    const cancelLoop = () => {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };

    const snapImmediately = () => {
      cancelLoop();
      budgetRef.current = 0;
      if (revealedLenRef.current !== content.length) {
        revealedLenRef.current = content.length;
        setRevealedLen(content.length);
      }
      setIsDraining(false);
    };

    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    const deltaChars = content.length - prevTargetLenRef.current;
    prevTargetLenRef.current = content.length;

    if (deltaChars > 0 && isStreaming) {
      if (lastArrivalTsRef.current > 0) {
        const elapsedSec = Math.min(1.0, Math.max(0.016, (now - lastArrivalTsRef.current) / 1000));
        const instRate = Math.min(600, Math.max(40, deltaChars / elapsedSec));
        ewmaRateRef.current = ewmaRateRef.current * 0.72 + instRate * 0.28;
      }
      lastArrivalTsRef.current = now;
    }

    if (prefersReducedMotion() || typeof window === "undefined") {
      wasStreamingRef.current = isStreaming;
      snapImmediately();
      return;
    }

    // If content shrank or reset (e.g. rewind/edit/different block), snap immediately
    if (content.length < revealedLenRef.current) {
      wasStreamingRef.current = isStreaming;
      snapImmediately();
      return;
    }

    const backlog = content.length - revealedLenRef.current;
    const justFinishedStreaming = wasStreamingRef.current && !isStreaming;
    wasStreamingRef.current = isStreaming;

    if (!isStreaming) {
      // Smoothly drain small tails after live streaming ends instead of popping multiple lines in 1 frame.
      const shouldDrain =
        backlog > 0 &&
        backlog <= DRAIN_MAX_BACKLOG &&
        (justFinishedStreaming || rafRef.current !== null || isDraining);
      if (!shouldDrain) {
        snapImmediately();
        return;
      }
      setIsDraining(true);
    } else if (isDraining) {
      setIsDraining(false);
    }

    if (backlog === 0) {
      if (!isStreaming) setIsDraining(false);
      return;
    }

    if (backlog >= INSTANT_CATCHUP_BACKLOG) {
      snapImmediately();
      return;
    }

    if (rafRef.current !== null) {
      return;
    }

    lastTsRef.current = performance.now();
    const tick = (frameNow: number) => {
      const target = targetRef.current;
      const streaming = isStreamingRef.current;
      const dtMs = Math.min(MAX_FRAME_DELTA_MS, Math.max(4, frameNow - lastTsRef.current));
      const dtSec = dtMs / 1000;
      lastTsRef.current = frameNow;

      const current = revealedLenRef.current;
      const currentBacklog = target.length - current;

      if (currentBacklog <= 0) {
        rafRef.current = null;
        budgetRef.current = 0;
        if (!streaming) setIsDraining(false);
        return;
      }

      if (currentBacklog >= INSTANT_CATCHUP_BACKLOG) {
        revealedLenRef.current = target.length;
        setRevealedLen(target.length);
        rafRef.current = null;
        budgetRef.current = 0;
        if (!streaming) setIsDraining(false);
        return;
      }

      let desiredRate: number;
      if (!streaming) {
        desiredRate = Math.min(
          DRAIN_MAX_UNITS_PER_SEC,
          Math.max(DRAIN_MIN_UNITS_PER_SEC, currentBacklog / DRAIN_TARGET_DURATION_SEC),
        );
      } else {
        const targetBuffer = Math.min(
          MAX_TARGET_BUFFER_CHARS,
          ewmaRateRef.current * TARGET_BUFFER_SEC,
        );
        const excessBacklog = Math.max(0, currentBacklog - targetBuffer);
        const baseRate = Math.max(BASE_UNITS_PER_SEC, ewmaRateRef.current);
        desiredRate = Math.min(MAX_UNITS_PER_SEC, baseRate + excessBacklog * BACKLOG_ACCEL_FACTOR);
      }

      // Bounded slew rate keeps velocity changes velvety across bursts and pauses
      const prevVel = velocityRef.current;
      const velDiff = desiredRate - prevVel;
      const maxDelta =
        velDiff >= 0 ? MAX_VELOCITY_ACCEL_PER_SEC * dtSec : MAX_VELOCITY_DECEL_PER_SEC * dtSec;
      const nextVel =
        Math.abs(velDiff) <= maxDelta ? desiredRate : prevVel + Math.sign(velDiff) * maxDelta;
      velocityRef.current = nextVel;

      budgetRef.current += nextVel * dtSec;

      if (budgetRef.current >= 1.0) {
        const stepBudget = budgetRef.current;
        const { nextLen, unitsSpent, heldForIncompleteUrl } = advanceSyntaxAwareReveal(
          current,
          target,
          stepBudget,
          { allowHoldForIncompleteUrl: streaming },
        );

        if (heldForIncompleteUrl) {
          budgetRef.current = 0;
          if (nextLen !== current) {
            revealedLenRef.current = nextLen;
            setRevealedLen(nextLen);
          }
          // Pause the rAF loop while waiting for the closing `)` of an in-flight URL;
          // the effect will restart it as soon as new content arrives.
          rafRef.current = null;
          return;
        }

        // Carry fractional remainder (capped so word-snap overshoots dampen naturally without stalling)
        budgetRef.current = Math.max(-2, Math.min(4, stepBudget - unitsSpent));

        if (nextLen !== current) {
          revealedLenRef.current = nextLen;
          setRevealedLen(nextLen);
        }

        if (nextLen < target.length) {
          rafRef.current = window.requestAnimationFrame(tick);
        } else {
          rafRef.current = null;
          budgetRef.current = 0;
          if (!streaming) setIsDraining(false);
        }
      } else {
        rafRef.current = window.requestAnimationFrame(tick);
      }
    };

    rafRef.current = window.requestAnimationFrame(tick);
  }, [content, isStreaming, isDraining]);

  useEffect(() => {
    return () => {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, []);

  if ((!isStreaming && !isDraining) || revealedLen >= content.length) {
    return { text: content, isDraining: false };
  }
  return { text: content.slice(0, revealedLen), isDraining };
}

export function useSmoothedStreamingText(content: string, isStreaming: boolean): string {
  return useSmoothedStreamingState(content, isStreaming).text;
}
