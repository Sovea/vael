import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { dismissVirtualKeyboard, isVirtualKeyboardOpen } from "./input-device.js";
import {
  captureReadingAnchor,
  createElementTopAnchor,
  restoreReadingAnchor,
  type TimelineScrollAnchor,
} from "./timeline-scroll-anchor.js";
import {
  type ScrollGeometry,
  type TimelineScrollCommand,
  TimelineScrollMachine,
  type TimelineScrollMode,
} from "./timeline-scroll-machine.js";
import { VIEWPORT_SYNC_EVENT } from "./viewport.js";

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function readScrollGeometry(
  scrollEl: HTMLDivElement,
  innerEl: HTMLDivElement | null,
): ScrollGeometry {
  return {
    scrollTop: scrollEl.scrollTop,
    scrollHeight: scrollEl.scrollHeight,
    clientHeight: scrollEl.clientHeight,
    innerWidth: innerEl ? innerEl.clientWidth : scrollEl.clientWidth,
    innerHeight: innerEl ? innerEl.offsetHeight : scrollEl.scrollHeight,
  };
}

export interface UseTimelineScrollOptions {
  /** Optional external scroll container ref if callers read it outside this hook. */
  scrollRef?: React.RefObject<HTMLDivElement | null>;
  initialMode: TimelineScrollMode;
  detailLoaded: boolean;
  isActiveRun: boolean;
  hasPendingDeepLink: boolean;
  isPrependRender: boolean;
  /** Layout commit dependency token (e.g. `timelineItems` reference). */
  layoutCommitToken: unknown;
  canLoadOlder: boolean;
  onLoadOlder: () => void;
  onSyncVisibleRuns: () => void;
  onScheduleSyncVisibleRuns: () => void;
  onHighlightRun: (highlightId: string) => void;
}

export interface UseTimelineScrollResult {
  timelineScrollRef: React.RefObject<HTMLDivElement | null>;
  timelineInnerRef: React.RefObject<HTMLDivElement | null>;
  bottomRef: React.RefObject<HTMLDivElement | null>;
  showScrollToBottom: boolean;
  hasUnreadBelow: boolean;
  handleTimelineScroll: () => void;
  followBottom: (options?: { deferred?: boolean }) => void;
  setPendingTargetRun: () => void;
  detachToReading: () => void;
  anchorOnPreviewOpen: () => void;
  handleAboveViewportChunkShift: (deltaPx: number) => void;
  recordPreLoadOlderHeight: () => void;
  scrollDomItemIntoView: (itemKey: string, highlightId: string) => boolean;
  notifyNewContentAppended: () => void;
}

/**
 * Thin React/DOM adapter over `TimelineScrollMachine`.
 *
 * Owns DOM refs, native input listeners, `ResizeObserver`, `VIEWPORT_SYNC_EVENT`,
 * and `requestAnimationFrame` scheduling while delegating all scroll mode
 * transitions and race-condition invariants to `TimelineScrollMachine`.
 */
export function useTimelineScroll(options: UseTimelineScrollOptions): UseTimelineScrollResult {
  const {
    scrollRef: externalScrollRef,
    initialMode,
    detailLoaded,
    isActiveRun,
    hasPendingDeepLink,
    isPrependRender,
    layoutCommitToken,
    canLoadOlder,
    onLoadOlder,
    onSyncVisibleRuns,
    onScheduleSyncVisibleRuns,
    onHighlightRun,
  } = options;

  const internalScrollRef = useRef<HTMLDivElement | null>(null);
  const resolvedScrollRef = externalScrollRef ?? internalScrollRef;
  const scrollRefBox = useRef(resolvedScrollRef);
  scrollRefBox.current = resolvedScrollRef;
  const timelineInnerRef = useRef<HTMLDivElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);

  const machineRef = useRef<TimelineScrollMachine | null>(null);
  if (!machineRef.current) {
    machineRef.current = new TimelineScrollMachine(initialMode);
  }
  const machine = machineRef.current;

  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const [hasUnreadBelow, setHasUnreadBelow] = useState(false);

  const readingAnchorRef = useRef<TimelineScrollAnchor | null>(null);
  const lastTimelinePointerTargetRef = useRef<{ element: HTMLElement; at: number } | null>(null);
  const followRafRef = useRef<number | null>(null);
  const dampedFollowRafRef = useRef<number | null>(null);
  const dampedFollowLastTsRef = useRef<number>(0);

  // Latest-callback/flag refs so persistent observers and listeners never tear down.
  const latestRef = useRef({
    isActiveRun,
    canLoadOlder,
    onLoadOlder,
    onSyncVisibleRuns,
    onScheduleSyncVisibleRuns,
    onHighlightRun,
  });
  latestRef.current = {
    isActiveRun,
    canLoadOlder,
    onLoadOlder,
    onSyncVisibleRuns,
    onScheduleSyncVisibleRuns,
    onHighlightRun,
  };

  const syncUiState = useCallback(() => {
    const ui = machine.getUiState();
    setShowScrollToBottom((prev) =>
      prev === ui.showScrollToBottom ? prev : ui.showScrollToBottom,
    );
    setHasUnreadBelow((prev) => (prev === ui.hasUnreadBelow ? prev : ui.hasUnreadBelow));
  }, [machine]);

  const cancelPendingFollowFrames = useCallback(() => {
    if (followRafRef.current !== null) {
      window.cancelAnimationFrame(followRafRef.current);
      followRafRef.current = null;
    }
    if (dampedFollowRafRef.current !== null) {
      window.cancelAnimationFrame(dampedFollowRafRef.current);
      dampedFollowRafRef.current = null;
    }
  }, []);

  const executeCommandsRef = useRef<
    (commands: TimelineScrollCommand[], syncImmediate?: boolean) => void
  >(() => {});

  const scheduleDampedFollow = useCallback(() => {
    if (dampedFollowRafRef.current !== null) return;
    dampedFollowLastTsRef.current = performance.now();
    const step = (now: number) => {
      dampedFollowRafRef.current = null;
      const scrollEl = scrollRefBox.current.current;
      if (!scrollEl) return;
      const dtMs = now - dampedFollowLastTsRef.current;
      dampedFollowLastTsRef.current = now;
      const geom = readScrollGeometry(scrollEl, timelineInnerRef.current);
      const cmds = machine.onDampedFrame(geom, dtMs);
      executeCommandsRef.current(cmds);
    };
    dampedFollowRafRef.current = window.requestAnimationFrame(step);
  }, [machine]);

  const executeCommands = useCallback(
    (commands: TimelineScrollCommand[], syncImmediate = false) => {
      const scrollEl = scrollRefBox.current.current;
      for (const cmd of commands) {
        switch (cmd.type) {
          case "cancel_follow":
            cancelPendingFollowFrames();
            break;
          case "clear_anchor":
            readingAnchorRef.current = null;
            break;
          case "capture_anchor":
            if (scrollEl) {
              readingAnchorRef.current = captureReadingAnchor(scrollEl);
            }
            break;
          case "restore_anchor":
            if (scrollEl) {
              if (cmd.captureIfMissing && !readingAnchorRef.current) {
                readingAnchorRef.current = captureReadingAnchor(scrollEl);
              }
              if (restoreReadingAnchor(scrollEl, readingAnchorRef.current)) {
                machine.recordAppliedScrollTop(scrollEl.scrollTop, {
                  scrollHeight: scrollEl.scrollHeight,
                  clientHeight: scrollEl.clientHeight,
                });
                latestRef.current.onScheduleSyncVisibleRuns();
              }
            }
            break;
          case "snap_to_bottom":
            if (scrollEl) {
              cancelPendingFollowFrames();
              scrollEl.scrollTop = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
              machine.recordAppliedScrollTop(scrollEl.scrollTop, {
                scrollHeight: scrollEl.scrollHeight,
                clientHeight: scrollEl.clientHeight,
              });
            }
            break;
          case "set_scroll_top":
            if (scrollEl) {
              scrollEl.scrollTop = cmd.top;
              machine.recordAppliedScrollTop(scrollEl.scrollTop, {
                scrollHeight: scrollEl.scrollHeight,
                clientHeight: scrollEl.clientHeight,
              });
            }
            break;
          case "schedule_damped_follow":
            scheduleDampedFollow();
            break;
          case "sync_visible_runs":
            if (syncImmediate) {
              latestRef.current.onSyncVisibleRuns();
            } else {
              latestRef.current.onScheduleSyncVisibleRuns();
            }
            break;
          case "load_older":
            latestRef.current.onLoadOlder();
            break;
        }
      }
      syncUiState();
    },
    [cancelPendingFollowFrames, machine, scheduleDampedFollow, syncUiState],
  );
  executeCommandsRef.current = executeCommands;

  // Cleanup rAF loops on unmount
  useEffect(() => {
    return () => {
      cancelPendingFollowFrames();
    };
  }, [cancelPendingFollowFrames]);

  const followBottom = useCallback(
    (opts?: { deferred?: boolean }) => {
      const scrollEl = scrollRefBox.current.current;
      const geom = scrollEl ? readScrollGeometry(scrollEl, timelineInnerRef.current) : null;
      const cmds = machine.followBottom(opts?.deferred ? null : geom);
      executeCommands(cmds, true);

      if (opts?.deferred || !scrollEl) {
        cancelPendingFollowFrames();
        followRafRef.current = window.requestAnimationFrame(() => {
          followRafRef.current = null;
          if (machine.state.mode !== "following_bottom") return;
          const el = scrollRefBox.current.current;
          if (el) {
            executeCommands([{ type: "snap_to_bottom" }, { type: "sync_visible_runs" }], true);
          } else {
            bottomRef.current?.scrollIntoView({ behavior: "auto", block: "end" });
            latestRef.current.onSyncVisibleRuns();
          }
        });
      }
    },
    [cancelPendingFollowFrames, executeCommands, machine],
  );

  const setPendingTargetRun = useCallback(() => {
    executeCommands(machine.setPendingTargetRun());
  }, [executeCommands, machine]);

  const detachToReading = useCallback(() => {
    const scrollEl = scrollRefBox.current.current;
    const geom = scrollEl ? readScrollGeometry(scrollEl, timelineInnerRef.current) : null;
    executeCommands(machine.detachToReading(geom));
  }, [executeCommands, machine]);

  const anchorOnPreviewOpen = useCallback(() => {
    const scrollEl = scrollRefBox.current.current;
    if (!scrollEl) return;
    const recent = lastTimelinePointerTargetRef.current;
    const pointerTarget =
      recent && performance.now() - recent.at < 800 && recent.element.isConnected
        ? recent.element
        : null;
    const activeTarget =
      document.activeElement instanceof HTMLElement && scrollEl.contains(document.activeElement)
        ? document.activeElement
        : null;
    const target = pointerTarget && scrollEl.contains(pointerTarget) ? pointerTarget : activeTarget;
    if (!target) return;

    if (machine.state.mode === "user_reading") {
      readingAnchorRef.current = captureReadingAnchor(scrollEl, target);
      return;
    }

    if (machine.state.mode === "following_bottom") {
      const containerRect = scrollEl.getBoundingClientRect();
      const targetRect = target.getBoundingClientRect();
      const overflows = scrollEl.scrollHeight > scrollEl.clientHeight + 40;
      const inUpperPortion = targetRect.top - containerRect.top < containerRect.height * 0.65;
      // When idle or clicking a citation/tool card in the upper portion of a tall view,
      // anchor on that clicked block so opening the side preview never pushes it out of view.
      if (overflows && (!latestRef.current.isActiveRun || inUpperPortion)) {
        const geom = readScrollGeometry(scrollEl, timelineInnerRef.current);
        const cmds = machine.detachToReading(geom);
        // Replace generic capture_anchor with the explicit interacted target anchor.
        executeCommands(cmds.filter((c) => c.type !== "capture_anchor"));
        readingAnchorRef.current = captureReadingAnchor(scrollEl, target);
      }
    }
  }, [executeCommands, machine]);

  const handleAboveViewportChunkShift = useCallback(
    (deltaPx: number) => {
      const scrollEl = scrollRefBox.current.current;
      if (!scrollEl || deltaPx === 0) return;
      const geom = readScrollGeometry(scrollEl, timelineInnerRef.current);
      executeCommands(machine.onAboveViewportChunkShift(deltaPx, geom));
    },
    [executeCommands, machine],
  );

  const recordPreLoadOlderHeight = useCallback(() => {
    const scrollEl = scrollRefBox.current.current;
    if (scrollEl) {
      machine.recordPreLoadOlderHeight(scrollEl.scrollHeight);
    }
  }, [machine]);

  const notifyNewContentAppended = useCallback(() => {
    const scrollEl = scrollRefBox.current.current;
    const geom = scrollEl ? readScrollGeometry(scrollEl, timelineInnerRef.current) : null;
    machine.onNewContentAppended(geom);
    syncUiState();
  }, [machine, syncUiState]);

  const scrollDomItemIntoView = useCallback(
    (itemKey: string, highlightId: string): boolean => {
      const scrollEl = scrollRefBox.current.current;
      if (!scrollEl) return false;
      const candidates = scrollEl.querySelectorAll<HTMLElement>("[data-timeline-item-key]");
      let targetEl: HTMLElement | null = null;
      for (const el of candidates) {
        if (el.dataset.timelineItemKey === itemKey) {
          targetEl = el;
          break;
        }
      }
      if (!targetEl) return false;

      const beforeGeom = readScrollGeometry(scrollEl, timelineInnerRef.current);
      executeCommands(machine.detachToReading(beforeGeom));
      targetEl.scrollIntoView({ behavior: "auto", block: "start" });
      machine.recordAppliedScrollTop(scrollEl.scrollTop, {
        scrollHeight: scrollEl.scrollHeight,
        clientHeight: scrollEl.clientHeight,
      });

      const actualOffset = Math.max(
        0,
        targetEl.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top,
      );
      readingAnchorRef.current = createElementTopAnchor(targetEl, itemKey, actualOffset);

      const afterGeom = readScrollGeometry(scrollEl, timelineInnerRef.current);
      machine.state.showScrollToBottom =
        Math.max(0, afterGeom.scrollHeight - (afterGeom.scrollTop + afterGeom.clientHeight)) > 120;
      syncUiState();
      latestRef.current.onSyncVisibleRuns();
      latestRef.current.onHighlightRun(highlightId);
      return true;
    },
    [executeCommands, machine, syncUiState],
  );

  // Pre-paint layout invariant for hydration, head prepend, and new turn commits.
  // biome-ignore lint/correctness/useExhaustiveDependencies: layoutCommitToken triggers pre-paint layout sync on timeline item updates
  useLayoutEffect(() => {
    const scrollEl = scrollRefBox.current.current;
    if (!detailLoaded) {
      executeCommands(machine.onDetailUnloaded());
      return;
    }
    if (!scrollEl) return;

    const geom = readScrollGeometry(scrollEl, timelineInnerRef.current);
    const cmds = machine.onCommitLayout(geom, {
      now: performance.now(),
      isPrependRender,
      hasPendingDeepLink,
    });
    executeCommands(cmds, true);
  }, [
    detailLoaded,
    layoutCommitToken,
    isPrependRender,
    hasPendingDeepLink,
    executeCommands,
    machine,
  ]);

  // Explicit user-intent listeners (wheel, touch, scrollbar pointer drag, keyboard nav, <details> toggle)
  useEffect(() => {
    const scrollEl = scrollRefBox.current.current;
    if (!scrollEl) return;

    let touchStartY: number | null = null;
    let dismissedKeyboardThisTouch = false;

    const onWheel = (e: WheelEvent) => {
      const geom = readScrollGeometry(scrollEl, timelineInnerRef.current);
      executeCommands(machine.onWheel(e.deltaY, performance.now(), geom));
    };

    const onTouchStart = (e: TouchEvent) => {
      touchStartY = e.touches[0]?.clientY ?? null;
      dismissedKeyboardThisTouch = false;
      machine.onTouchStart(performance.now());
    };

    const onTouchMove = (e: TouchEvent) => {
      if (touchStartY === null) return;
      const currentY = e.touches[0]?.clientY ?? touchStartY;
      const deltaY = currentY - touchStartY;
      const geom = readScrollGeometry(scrollEl, timelineInnerRef.current);
      executeCommands(machine.onTouchMove(deltaY, performance.now(), geom));
      if (!dismissedKeyboardThisTouch && Math.abs(deltaY) > 12 && isVirtualKeyboardOpen()) {
        dismissedKeyboardThisTouch = true;
        dismissVirtualKeyboard();
      }
    };

    const onTouchEnd = () => {
      touchStartY = null;
      dismissedKeyboardThisTouch = false;
      machine.onTouchEnd(performance.now());
    };

    const onPointerDown = (e: PointerEvent) => {
      const isTouch = e.pointerType === "touch";
      const rect = scrollEl.getBoundingClientRect();
      const scrollbarWidth = scrollEl.offsetWidth - scrollEl.clientWidth;
      const inScrollbarGutter =
        !isTouch && scrollbarWidth > 0 && e.clientX >= rect.right - scrollbarWidth - 2;
      const isScrollbarTarget = !isTouch && (e.target === scrollEl || inScrollbarGutter);

      machine.onPointerDown(performance.now(), { isScrollbarTarget, isTouch });

      if (e.target instanceof HTMLElement) {
        lastTimelinePointerTargetRef.current = {
          element: e.target,
          at: performance.now(),
        };
      }
    };

    const onWindowPointerUp = () => {
      machine.onPointerRelease(performance.now());
    };

    const onWindowPointerMove = (e: PointerEvent) => {
      // Native desktop scrollbar drags sometimes swallow pointerup in browser chrome;
      // clear the held flag as soon as pointer moves with no mouse button pressed.
      if (machine.state.isScrollbarPointerHeld && e.buttons === 0) {
        machine.onPointerRelease(performance.now());
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      const geom = readScrollGeometry(scrollEl, timelineInnerRef.current);
      executeCommands(machine.onKeyDown(e.key, performance.now(), geom));
    };

    const onDetailsToggleCapture = (e: Event) => {
      const target = e.target;
      if (!(target instanceof HTMLDetailsElement)) return;
      const anchor = target.closest<HTMLElement>("[data-timeline-run-id]");
      const anchors = scrollEl.querySelectorAll<HTMLElement>("[data-timeline-run-id]");
      const lastAnchor = anchors.length > 0 ? anchors[anchors.length - 1] : null;
      // If user expands/collapses a historical Reasoning/Tool block (or when idle), do not yank them to bottom
      const shouldSuppressFollow = Boolean(
        !latestRef.current.isActiveRun || (anchor && lastAnchor && anchor !== lastAnchor),
      );
      machine.onDetailsToggle(performance.now(), shouldSuppressFollow);
    };

    scrollEl.addEventListener("wheel", onWheel, { passive: true });
    scrollEl.addEventListener("touchstart", onTouchStart, { passive: true });
    scrollEl.addEventListener("touchmove", onTouchMove, { passive: true });
    scrollEl.addEventListener("touchend", onTouchEnd, { passive: true });
    scrollEl.addEventListener("touchcancel", onTouchEnd, { passive: true });
    scrollEl.addEventListener("pointerdown", onPointerDown, { capture: true, passive: true });
    window.addEventListener("pointerup", onWindowPointerUp, { passive: true });
    window.addEventListener("pointercancel", onWindowPointerUp, { passive: true });
    window.addEventListener("pointermove", onWindowPointerMove, { passive: true });
    scrollEl.addEventListener("keydown", onKeyDown);
    scrollEl.addEventListener("toggle", onDetailsToggleCapture, true);

    return () => {
      scrollEl.removeEventListener("wheel", onWheel);
      scrollEl.removeEventListener("touchstart", onTouchStart);
      scrollEl.removeEventListener("touchmove", onTouchMove);
      scrollEl.removeEventListener("touchend", onTouchEnd);
      scrollEl.removeEventListener("touchcancel", onTouchEnd);
      scrollEl.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("pointerup", onWindowPointerUp);
      window.removeEventListener("pointercancel", onWindowPointerUp);
      window.removeEventListener("pointermove", onWindowPointerMove);
      scrollEl.removeEventListener("keydown", onKeyDown);
      scrollEl.removeEventListener("toggle", onDetailsToggleCapture, true);
    };
  }, [executeCommands, machine]);

  // Persistent ResizeObserver + mobile virtual-keyboard viewport sync
  useEffect(() => {
    const scrollEl = scrollRefBox.current.current;
    const innerEl = timelineInnerRef.current;
    if (!scrollEl || !innerEl || typeof ResizeObserver === "undefined") return;

    machine.initializeGeometry(readScrollGeometry(scrollEl, innerEl));

    const handleResize = () => {
      const geom = readScrollGeometry(scrollEl, innerEl);
      const cmds = machine.onLayoutResize(geom, {
        now: performance.now(),
        isActiveRun: latestRef.current.isActiveRun,
        prefersReducedMotion: prefersReducedMotion(),
      });
      executeCommands(cmds);
    };

    const ro = new ResizeObserver(handleResize);
    let viewportSyncRaf: number | null = null;
    const onViewportSync = () => {
      if (viewportSyncRaf !== null) window.cancelAnimationFrame(viewportSyncRaf);
      viewportSyncRaf = window.requestAnimationFrame(() => {
        viewportSyncRaf = null;
        handleResize();
      });
    };

    ro.observe(innerEl);
    ro.observe(scrollEl);
    window.addEventListener(VIEWPORT_SYNC_EVENT, onViewportSync);
    return () => {
      ro.disconnect();
      window.removeEventListener(VIEWPORT_SYNC_EVENT, onViewportSync);
      if (viewportSyncRaf !== null) {
        window.cancelAnimationFrame(viewportSyncRaf);
      }
    };
  }, [executeCommands, machine]);

  const handleTimelineScroll = useCallback(() => {
    const scrollEl = scrollRefBox.current.current;
    if (!scrollEl) return;
    const geom = readScrollGeometry(scrollEl, timelineInnerRef.current);
    const cmds = machine.onScroll(geom, {
      now: performance.now(),
      canLoadOlder: latestRef.current.canLoadOlder,
    });
    executeCommands(cmds);
  }, [executeCommands, machine]);

  return {
    timelineScrollRef: resolvedScrollRef,
    timelineInnerRef,
    bottomRef,
    showScrollToBottom,
    hasUnreadBelow,
    handleTimelineScroll,
    followBottom,
    setPendingTargetRun,
    detachToReading,
    anchorOnPreviewOpen,
    handleAboveViewportChunkShift,
    recordPreLoadOlderHeight,
    scrollDomItemIntoView,
    notifyNewContentAppended,
  };
}
