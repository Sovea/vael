import { useEffect, useRef, useState } from "react";

const INSTANT_CATCHUP_BACKLOG = 1200;
const BASE_CHARS_PER_SEC = 82;
const BACKLOG_ACCEL_FACTOR = 3.0;
const MAX_CHARS_PER_SEC = 360;
const MAX_FRAME_DELTA_MS = 48;

function isHighSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

/**
 * Pure adaptive catch-up step calculation for smooth streaming text reveal.
 * - Low backlog: steady, comfortable reading cadence (~82 chars/sec)
 * - Growing backlog: accelerates smoothly up to 360 chars/sec so fast models never lag behind
 * - Huge backlog (e.g. background tab wakeup): snaps immediately to avoid stale replay
 * - Surrogate-pair safe: never slices between a UTF-16 high/low surrogate (emoji / astral CJK)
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
  const charsPerSec = Math.min(
    MAX_CHARS_PER_SEC,
    BASE_CHARS_PER_SEC + backlog * BACKLOG_ACCEL_FACTOR,
  );
  const step = Math.max(1, Math.round((charsPerSec * clampedDt) / 1000));
  let next = Math.min(targetLen, currentLen + step);

  if (next < targetLen && next > 0 && isHighSurrogate(targetText.charCodeAt(next - 1))) {
    next += 1;
  }
  return next;
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Smooths bursty streaming Markdown deltas into a steady 60fps reveal cadence while preserving:
 * - Zero latency on static/historical messages (`isStreaming === false`)
 * - Zero replay when mounting an already-populated live reply (starts at initial `content.length`)
 * - Instant completion when streaming ends (`isStreaming` transitions to `false`)
 * - Full respect for `prefers-reduced-motion: reduce`
 */
export function useSmoothedStreamingText(content: string, isStreaming: boolean): string {
  const [revealedLen, setRevealedLen] = useState<number>(() => content.length);
  const revealedLenRef = useRef<number>(content.length);
  const targetRef = useRef<string>(content);
  const rafRef = useRef<number | null>(null);
  const lastTsRef = useRef<number>(0);

  targetRef.current = content;

  useEffect(() => {
    const cancelLoop = () => {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };

    if (!isStreaming || prefersReducedMotion() || typeof window === "undefined") {
      cancelLoop();
      if (revealedLenRef.current !== content.length) {
        revealedLenRef.current = content.length;
        setRevealedLen(content.length);
      }
      return;
    }

    // If content shrank or reset (e.g. rewind/edit/different block), snap immediately
    if (content.length < revealedLenRef.current) {
      cancelLoop();
      revealedLenRef.current = content.length;
      setRevealedLen(content.length);
      return;
    }

    if (content.length === revealedLenRef.current) {
      return;
    }

    if (rafRef.current !== null) {
      return;
    }

    lastTsRef.current = performance.now();
    const tick = (now: number) => {
      const target = targetRef.current;
      const dt = now - lastTsRef.current;
      lastTsRef.current = now;

      const nextLen = computeNextRevealLength(revealedLenRef.current, target.length, dt, target);
      if (nextLen !== revealedLenRef.current) {
        revealedLenRef.current = nextLen;
        setRevealedLen(nextLen);
      }

      if (nextLen < target.length) {
        rafRef.current = window.requestAnimationFrame(tick);
      } else {
        rafRef.current = null;
      }
    };

    rafRef.current = window.requestAnimationFrame(tick);
  }, [content, isStreaming]);

  useEffect(() => {
    return () => {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, []);

  if (!isStreaming || revealedLen >= content.length) {
    return content;
  }
  return content.slice(0, revealedLen);
}
