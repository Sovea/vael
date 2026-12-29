import {
  computeClientHeightScrollCompensation,
  computeDampedFollowScrollTop,
  isLayoutClampScrollEvent,
  shouldReattachToBottom,
} from "./timeline-scroll-anchor.js";

/**
 * Pure, DOM-free state machine for conversation timeline auto-scroll, reading
 * position preservation, and user-intent attribution.
 *
 * Design invariants:
 * 1. **Expected-scroll watermark (`expectedScrollTop`) instead of blind timers**:
 *    Every controller-driven scroll write updates `expectedScrollTop`, and every
 *    observed layout shrink clamps `expectedScrollTop` to `[0, maxScrollTop]`.
 *    Async browser clamp `scroll` events (from `Thinking` -> `Reasoning note`
 *    collapses, `CollapsibleMotion` step folds, or mobile virtual keyboard
 *    dismissal) reconcile deterministically against this watermark regardless of
 *    whether `ResizeObserver` or `scroll` fires first.
 * 2. **Explicit cause attribution for leaving `following_bottom`**:
 *    Passive `scroll` events only transition `following_bottom` -> `user_reading`
 *    when backed by an active/recent user scroll interaction (wheel, touch,
 *    scrollbar drag, keyboard navigation) or an unmistakable OS-level jump
 *    (such as iOS status-bar tap-to-top or Find-in-Page jumping far away from
 *    the bottom without a layout shrink). Zero-input layout jitter can never
 *    detach bottom-following.
 * 3. **Deterministic command output**:
 *    Transitions mutate only the machine's own state and return explicit
 *    `TimelineScrollCommand` descriptors for the thin React/DOM adapter to run,
 *    making full multi-frame race scenarios 100% unit-testable in Node.
 */

export type TimelineScrollMode = "following_bottom" | "user_reading" | "pending_target_run";

export interface ScrollGeometry {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  innerWidth: number;
  innerHeight: number;
}

export interface TimelineScrollThresholds {
  reattachBottomPx: number;
  showJumpBottomPx: number;
  upwardDetachIgnoreBottomPx: number;
  downwardGestureReattachWindowMs: number;
  userScrollInputWindowMs: number;
  osJumpDetachDeltaPx: number;
  detailsToggleSuppressMs: number;
  dampedInstantJumpPx: number;
  loadOlderTopPx: number;
}

export const DEFAULT_TIMELINE_SCROLL_THRESHOLDS: Readonly<TimelineScrollThresholds> = Object.freeze(
  {
    reattachBottomPx: 28,
    showJumpBottomPx: 120,
    upwardDetachIgnoreBottomPx: 20,
    downwardGestureReattachWindowMs: 400,
    userScrollInputWindowMs: 450,
    osJumpDetachDeltaPx: 120,
    detailsToggleSuppressMs: 260,
    dampedInstantJumpPx: 240,
    loadOlderTopPx: 48,
  },
);

export type TimelineScrollCommand =
  | { type: "snap_to_bottom" }
  | { type: "schedule_damped_follow" }
  | { type: "cancel_follow" }
  | { type: "set_scroll_top"; top: number }
  | { type: "capture_anchor" }
  | { type: "restore_anchor"; captureIfMissing: boolean }
  | { type: "clear_anchor" }
  | { type: "sync_visible_runs" }
  | { type: "load_older" };

export interface TimelineScrollState {
  mode: TimelineScrollMode;
  expectedScrollTop: number;
  lastScrollTop: number;
  lastScrollHeight: number;
  lastClientHeight: number;
  lastInnerWidth: number;
  lastInnerHeight: number;
  lastDownwardGestureAt: number;
  lastUserScrollInputAt: number;
  isTouchActive: boolean;
  isScrollbarPointerHeld: boolean;
  detailsToggleSuppressedUntil: number;
  suppressUnreadOnNextResize: boolean;
  dampedFollowActive: boolean;
  showScrollToBottom: boolean;
  hasUnreadBelow: boolean;
}

export interface TimelineScrollUiState {
  showScrollToBottom: boolean;
  hasUnreadBelow: boolean;
}

const EPSILON_PX = 0.5;
const SCROLL_DELTA_EPSILON_PX = 1;
const DAMPED_WRITE_EPSILON_PX = 0.25;
const OS_TOP_JUMP_PX = 2;
const TOUCH_INTENT_DELTA_PX = 6;

function computeMaxScrollTop(geom: Pick<ScrollGeometry, "scrollHeight" | "clientHeight">): number {
  return Math.max(0, geom.scrollHeight - geom.clientHeight);
}

function clampScrollTop(
  top: number,
  geom: Pick<ScrollGeometry, "scrollHeight" | "clientHeight">,
): number {
  return Math.max(0, Math.min(computeMaxScrollTop(geom), top));
}

function computeDistanceFromBottom(
  geom: Pick<ScrollGeometry, "scrollTop" | "scrollHeight" | "clientHeight">,
): number {
  return Math.max(0, geom.scrollHeight - (geom.scrollTop + geom.clientHeight));
}

export function createTimelineScrollState(initialMode: TimelineScrollMode): TimelineScrollState {
  return {
    mode: initialMode,
    expectedScrollTop: 0,
    lastScrollTop: 0,
    lastScrollHeight: 0,
    lastClientHeight: 0,
    lastInnerWidth: 0,
    lastInnerHeight: 0,
    lastDownwardGestureAt: 0,
    lastUserScrollInputAt: -Infinity,
    isTouchActive: false,
    isScrollbarPointerHeld: false,
    detailsToggleSuppressedUntil: 0,
    suppressUnreadOnNextResize: false,
    dampedFollowActive: false,
    showScrollToBottom: false,
    hasUnreadBelow: false,
  };
}

export class TimelineScrollMachine {
  readonly state: TimelineScrollState;
  private readonly cfg: TimelineScrollThresholds;

  constructor(initialMode: TimelineScrollMode, thresholds?: Partial<TimelineScrollThresholds>) {
    this.state = createTimelineScrollState(initialMode);
    this.cfg = { ...DEFAULT_TIMELINE_SCROLL_THRESHOLDS, ...thresholds };
  }

  getUiState(): TimelineScrollUiState {
    return {
      showScrollToBottom: this.state.showScrollToBottom,
      hasUnreadBelow: this.state.hasUnreadBelow,
    };
  }

  /**
   * Synchronizes the machine's baseline metrics when the scroll container mounts
   * or attaches its `ResizeObserver`.
   */
  initializeGeometry(geom: ScrollGeometry): void {
    const clampedTop = clampScrollTop(geom.scrollTop, geom);
    this.state.expectedScrollTop = clampedTop;
    this.state.lastScrollTop = clampedTop;
    this.state.lastScrollHeight = geom.scrollHeight;
    this.state.lastClientHeight = geom.clientHeight;
    this.state.lastInnerWidth = geom.innerWidth;
    this.state.lastInnerHeight = geom.innerHeight;
  }

  /**
   * Records an actual DOM `scrollTop` written by the adapter (e.g. after
   * `snap_to_bottom`, `restore_anchor`, or `scrollIntoView`).
   */
  recordAppliedScrollTop(
    actualScrollTop: number,
    geom?: Pick<ScrollGeometry, "scrollHeight" | "clientHeight">,
  ): void {
    const normalized = geom ? clampScrollTop(actualScrollTop, geom) : Math.max(0, actualScrollTop);
    this.state.expectedScrollTop = normalized;
    this.state.lastScrollTop = normalized;
    if (geom) {
      this.state.lastScrollHeight = geom.scrollHeight;
      this.state.lastClientHeight = geom.clientHeight;
    }
  }

  /** Records `scrollHeight` right before fetching older turns for head prepend. */
  recordPreLoadOlderHeight(scrollHeight: number): void {
    this.state.lastScrollHeight = scrollHeight;
  }

  /** Resets geometry tracking while the task detail is unloaded / showing skeleton. */
  onDetailUnloaded(): TimelineScrollCommand[] {
    this.state.lastScrollHeight = 0;
    this.state.lastClientHeight = 0;
    this.state.lastInnerWidth = 0;
    this.state.lastInnerHeight = 0;
    this.state.expectedScrollTop = 0;
    this.state.lastScrollTop = 0;
    this.state.dampedFollowActive = false;
    return [{ type: "cancel_follow" }];
  }

  /** Enters `following_bottom` (send, retry, steer, resume queue, jump-to-live). */
  followBottom(geom?: ScrollGeometry | null): TimelineScrollCommand[] {
    this.state.mode = "following_bottom";
    this.state.showScrollToBottom = false;
    this.state.hasUnreadBelow = false;
    this.state.dampedFollowActive = false;

    const commands: TimelineScrollCommand[] = [{ type: "cancel_follow" }, { type: "clear_anchor" }];
    if (geom) {
      const maxTop = computeMaxScrollTop(geom);
      this.state.expectedScrollTop = maxTop;
      this.state.lastScrollTop = maxTop;
      this.state.lastScrollHeight = geom.scrollHeight;
      this.state.lastClientHeight = geom.clientHeight;
      this.state.lastInnerWidth = geom.innerWidth;
      this.state.lastInnerHeight = geom.innerHeight;
      commands.push({ type: "snap_to_bottom" }, { type: "sync_visible_runs" });
    }
    return commands;
  }

  /** Marks that a deep-link or external focus target jump is pending resolution. */
  setPendingTargetRun(): TimelineScrollCommand[] {
    this.state.mode = "pending_target_run";
    this.state.dampedFollowActive = false;
    return [{ type: "cancel_follow" }];
  }

  /** Explicitly detaches into `user_reading` (turn jump, preview open anchor, etc.). */
  detachToReading(geom?: ScrollGeometry | null): TimelineScrollCommand[] {
    this.state.mode = "user_reading";
    this.state.dampedFollowActive = false;
    const commands: TimelineScrollCommand[] = [{ type: "cancel_follow" }];
    if (geom) {
      const clampedTop = clampScrollTop(geom.scrollTop, geom);
      this.state.expectedScrollTop = clampedTop;
      this.state.lastScrollTop = clampedTop;
      this.state.showScrollToBottom = computeDistanceFromBottom(geom) > this.cfg.showJumpBottomPx;
      commands.push({ type: "capture_anchor" });
    }
    return commands;
  }

  /** Handles mouse wheel / trackpad scroll intent on the timeline scroll root. */
  onWheel(deltaY: number, now: number, geom: ScrollGeometry): TimelineScrollCommand[] {
    this.state.lastUserScrollInputAt = now;
    if (deltaY < 0) {
      return this.detachFromExplicitUserGesture(geom);
    }
    if (deltaY > 0) {
      this.state.lastDownwardGestureAt = now;
    }
    return [];
  }

  onTouchStart(now: number): void {
    this.state.isTouchActive = true;
    this.state.lastUserScrollInputAt = now;
  }

  /**
   * Handles touch movement. `deltaY = currentY - touchStartY`, so `deltaY > 0`
   * means the finger drags down, scrolling the viewport upward toward earlier turns.
   */
  onTouchMove(deltaY: number, now: number, geom: ScrollGeometry): TimelineScrollCommand[] {
    this.state.lastUserScrollInputAt = now;
    if (deltaY > TOUCH_INTENT_DELTA_PX) {
      return this.detachFromExplicitUserGesture(geom);
    }
    if (-deltaY > TOUCH_INTENT_DELTA_PX) {
      this.state.lastDownwardGestureAt = now;
    }
    return [];
  }

  onTouchEnd(now: number): void {
    this.state.isTouchActive = false;
    this.state.lastUserScrollInputAt = now;
  }

  /**
   * Handles `pointerdown` on the scroll container.
   * Covers desktop native scrollbar thumb/track dragging (`pointerType !== "touch"`
   * targeting the scroll container itself) as well as downward re-attach gestures.
   */
  onPointerDown(now: number, options: { isScrollbarTarget: boolean; isTouch: boolean }): void {
    this.state.lastDownwardGestureAt = now;
    if (!options.isTouch) {
      this.state.lastUserScrollInputAt = now;
      if (options.isScrollbarTarget) {
        this.state.isScrollbarPointerHeld = true;
      }
    }
  }

  onPointerRelease(now?: number): void {
    if (this.state.isScrollbarPointerHeld && now !== undefined) {
      this.state.lastUserScrollInputAt = now;
    }
    this.state.isScrollbarPointerHeld = false;
  }

  onKeyDown(key: string, now: number, geom: ScrollGeometry): TimelineScrollCommand[] {
    if (key === "PageUp" || key === "Home" || key === "ArrowUp") {
      this.state.lastUserScrollInputAt = now;
      return this.detachFromExplicitUserGesture(geom);
    }
    if (key === "PageDown" || key === "End" || key === "ArrowDown" || key === " ") {
      this.state.lastDownwardGestureAt = now;
      this.state.lastUserScrollInputAt = now;
    } else if (key === "Tab") {
      // Focus-triggered browser scroll (e.g. Shift+Tab to an earlier turn control)
      this.state.lastUserScrollInputAt = now;
    }
    return [];
  }

  onDetailsToggle(now: number, shouldSuppressFollow: boolean): void {
    if (shouldSuppressFollow) {
      this.state.detailsToggleSuppressedUntil = now + this.cfg.detailsToggleSuppressMs;
    }
  }

  /**
   * Pre-paint layout commit handler (called from `useLayoutEffect` when timeline
   * items or hydration state changes).
   */
  onCommitLayout(
    geom: ScrollGeometry,
    ctx: { now: number; isPrependRender: boolean; hasPendingDeepLink: boolean },
  ): TimelineScrollCommand[] {
    const commands: TimelineScrollCommand[] = [];

    if (ctx.isPrependRender) {
      const delta = geom.scrollHeight - this.state.lastScrollHeight;
      if (delta > 0) {
        const nextTop = clampScrollTop(geom.scrollTop + delta, geom);
        this.state.suppressUnreadOnNextResize = true;
        this.state.expectedScrollTop = nextTop;
        this.state.lastScrollTop = nextTop;
        commands.push({ type: "set_scroll_top", top: nextTop });
      }
      this.state.lastScrollHeight = geom.scrollHeight;
      this.state.lastClientHeight = geom.clientHeight;
      commands.push({ type: "sync_visible_runs" });
      return commands;
    }

    if (
      !ctx.hasPendingDeepLink &&
      this.state.mode === "following_bottom" &&
      ctx.now >= this.state.detailsToggleSuppressedUntil
    ) {
      const maxTop = computeMaxScrollTop(geom);
      this.state.dampedFollowActive = false;
      this.state.expectedScrollTop = maxTop;
      this.state.lastScrollTop = maxTop;
      this.state.lastScrollHeight = geom.scrollHeight;
      this.state.lastClientHeight = geom.clientHeight;
      commands.push({ type: "cancel_follow" }, { type: "snap_to_bottom" });
    } else {
      const maxTop = computeMaxScrollTop(geom);
      if (this.state.expectedScrollTop > maxTop) {
        this.state.expectedScrollTop = maxTop;
      }
      this.state.lastScrollHeight = geom.scrollHeight;
      this.state.lastClientHeight = geom.clientHeight;
    }

    commands.push({ type: "sync_visible_runs" });
    return commands;
  }

  /**
   * Compensates pre-paint `scrollTop` when a previously collapsed offscreen
   * `ChunkedTimeline` chunk remounts strictly above the viewport at a new width.
   */
  onAboveViewportChunkShift(deltaPx: number, geom: ScrollGeometry): TimelineScrollCommand[] {
    if (deltaPx === 0) return [];
    const nextTop = clampScrollTop(geom.scrollTop + deltaPx, geom);
    this.state.expectedScrollTop = nextTop;
    this.state.lastScrollTop = nextTop;
    this.state.lastScrollHeight = geom.scrollHeight;
    this.state.lastClientHeight = geom.clientHeight;
    return [{ type: "set_scroll_top", top: nextTop }];
  }

  /**
   * Called from `ResizeObserver` (observing both `scrollEl` and `innerEl`) and
   * `VIEWPORT_SYNC_EVENT` (mobile virtual keyboard open/close).
   */
  onLayoutResize(
    geom: ScrollGeometry,
    ctx: { now: number; isActiveRun: boolean; prefersReducedMotion: boolean },
  ): TimelineScrollCommand[] {
    const commands: TimelineScrollCommand[] = [];
    const prevInnerWidth = this.state.lastInnerWidth;
    const prevInnerHeight = this.state.lastInnerHeight;
    const prevClientHeight = this.state.lastClientHeight;
    const maxTop = computeMaxScrollTop(geom);
    const clampedCurrentTop = clampScrollTop(geom.scrollTop, geom);

    const widthChanged =
      prevInnerWidth > 0 && Math.abs(geom.innerWidth - prevInnerWidth) > EPSILON_PX;
    const clientHeightChanged =
      !widthChanged &&
      prevClientHeight > 0 &&
      Math.abs(geom.clientHeight - prevClientHeight) > EPSILON_PX;
    const contentHeightChanged =
      prevInnerHeight > 0 && Math.abs(geom.innerHeight - prevInnerHeight) > EPSILON_PX;
    const contentGrew = prevInnerHeight > 0 && geom.innerHeight > prevInnerHeight + 1;
    const contentShrank = prevInnerHeight > 0 && geom.innerHeight < prevInnerHeight - 1;

    this.state.lastInnerWidth = geom.innerWidth;
    this.state.lastInnerHeight = geom.innerHeight;
    this.state.lastClientHeight = geom.clientHeight;
    this.state.lastScrollHeight = geom.scrollHeight;

    // Invariant 1: Whenever layout shrinks `maxScrollTop` (e.g. `Thinking` ->
    // `Reasoning note` collapse, `CollapsibleMotion` step fold, or mobile keyboard
    // close expanding `clientHeight`), immediately tighten the expected watermark
    // so any queued browser clamp `scroll` event can never appear as an upward scroll.
    // Note: only tighten to `clampedCurrentTop` on actual shrink / clientHeight change
    // so an in-flight OS status-bar scroll-to-top during content growth isn't masked.
    const maxTopShrank = this.state.expectedScrollTop > maxTop;
    if (maxTopShrank) {
      this.state.expectedScrollTop = maxTop;
    }
    if (
      this.state.mode === "following_bottom" &&
      (maxTopShrank || contentShrank || clientHeightChanged)
    ) {
      if (clampedCurrentTop < this.state.expectedScrollTop) {
        this.state.expectedScrollTop = clampedCurrentTop;
      }
      if (clampedCurrentTop < this.state.lastScrollTop) {
        this.state.lastScrollTop = clampedCurrentTop;
      }
    }

    // 1. Container `clientHeight` changed without width change (virtual keyboard)
    if (clientHeightChanged) {
      if (this.state.mode === "following_bottom") {
        this.state.dampedFollowActive = false;
        this.state.expectedScrollTop = maxTop;
        this.state.lastScrollTop = maxTop;
        commands.push(
          { type: "cancel_follow" },
          { type: "snap_to_bottom" },
          { type: "sync_visible_runs" },
        );
        return commands;
      }

      const compensated = computeClientHeightScrollCompensation({
        prevClientHeight,
        nextClientHeight: geom.clientHeight,
        scrollTop: clampedCurrentTop,
        scrollHeight: geom.scrollHeight,
        mode: this.state.mode,
      });
      const effectiveTop = compensated ?? clampedCurrentTop;
      if (compensated !== null) {
        this.state.expectedScrollTop = compensated;
        this.state.lastScrollTop = compensated;
        commands.push({ type: "set_scroll_top", top: compensated });
        if (this.state.mode === "user_reading") {
          commands.push({ type: "capture_anchor" });
        }
      }
      const distAfter = Math.max(0, maxTop - effectiveTop);
      this.state.showScrollToBottom = distAfter > this.cfg.showJumpBottomPx;
      commands.push({ type: "sync_visible_runs" });
      return commands;
    }

    if (!widthChanged && ctx.now < this.state.detailsToggleSuppressedUntil) {
      return commands;
    }

    if (this.state.suppressUnreadOnNextResize) {
      this.state.suppressUnreadOnNextResize = false;
      const dist = Math.max(0, maxTop - clampedCurrentTop);
      this.state.showScrollToBottom =
        this.state.mode !== "following_bottom" && dist > this.cfg.showJumpBottomPx;
      return commands;
    }

    if (this.state.mode === "following_bottom") {
      const dist = Math.max(0, maxTop - clampedCurrentTop);
      if (dist > 1) {
        if (
          !widthChanged &&
          contentGrew &&
          ctx.isActiveRun &&
          !ctx.prefersReducedMotion &&
          dist <= this.cfg.dampedInstantJumpPx
        ) {
          this.state.dampedFollowActive = true;
          commands.push({ type: "schedule_damped_follow" });
        } else {
          this.state.dampedFollowActive = false;
          this.state.expectedScrollTop = maxTop;
          this.state.lastScrollTop = maxTop;
          commands.push({ type: "cancel_follow" }, { type: "snap_to_bottom" });
        }
      } else if (contentShrank && this.state.dampedFollowActive) {
        this.state.dampedFollowActive = false;
        commands.push({ type: "cancel_follow" });
      }
      if (widthChanged) {
        commands.push({ type: "sync_visible_runs" });
      }
      return commands;
    }

    // `user_reading` or `pending_target_run`
    if (widthChanged) {
      commands.push(
        { type: "restore_anchor", captureIfMissing: true },
        { type: "sync_visible_runs" },
      );
    } else if (contentHeightChanged) {
      commands.push({ type: "restore_anchor", captureIfMissing: false });
    }

    const dist = Math.max(0, maxTop - clampedCurrentTop);
    this.state.showScrollToBottom = dist > this.cfg.showJumpBottomPx;
    if (!widthChanged && contentGrew && ctx.isActiveRun) {
      this.state.hasUnreadBelow = true;
    }
    return commands;
  }

  /** Executes one frame of frame-rate-independent exponentially damped follow scrolling. */
  onDampedFrame(geom: ScrollGeometry, dtMs: number): TimelineScrollCommand[] {
    if (this.state.mode !== "following_bottom") {
      this.state.dampedFollowActive = false;
      return [];
    }

    const targetTop = computeMaxScrollTop(geom);
    const clampedCurrentTop = clampScrollTop(geom.scrollTop, geom);
    this.state.lastScrollHeight = geom.scrollHeight;
    this.state.lastClientHeight = geom.clientHeight;

    const { nextScrollTop, settled } = computeDampedFollowScrollTop({
      currentScrollTop: clampedCurrentTop,
      targetScrollTop: targetTop,
      dtMs,
      instantJumpThresholdPx: this.cfg.dampedInstantJumpPx,
    });

    const commands: TimelineScrollCommand[] = [];
    if (Math.abs(nextScrollTop - clampedCurrentTop) > DAMPED_WRITE_EPSILON_PX) {
      this.state.expectedScrollTop = nextScrollTop;
      this.state.lastScrollTop = nextScrollTop;
      commands.push({ type: "set_scroll_top", top: nextScrollTop });
    } else {
      // Even when browser already clamped `scrollTop === targetTop` on a shrink,
      // keep watermark & `lastScrollTop` synchronized so no stale high watermark lingers.
      if (this.state.expectedScrollTop > targetTop) {
        this.state.expectedScrollTop = targetTop;
      }
      this.state.lastScrollTop = clampedCurrentTop;
    }

    if (!settled && this.state.mode === "following_bottom") {
      this.state.dampedFollowActive = true;
      commands.push({ type: "schedule_damped_follow" });
    } else {
      this.state.dampedFollowActive = false;
    }
    return commands;
  }

  /**
   * Handles native browser `scroll` events.
   * Reconciles against the expected watermark and explicit user scroll input
   * rather than relying on a fragile programmatic-scroll timeout.
   */
  onScroll(
    geom: ScrollGeometry,
    ctx: { now: number; canLoadOlder: boolean },
  ): TimelineScrollCommand[] {
    const commands: TimelineScrollCommand[] = [];
    const maxTop = computeMaxScrollTop(geom);
    // Clamp negative / overscroll-beyond-bottom iOS bounce values into [0, maxTop]
    // so rubber-band spring-back at the bottom never looks like scrolling upward.
    const currentTop = clampScrollTop(geom.scrollTop, geom);
    const dist = Math.max(0, maxTop - currentTop);

    const clampedExpected = Math.min(this.state.expectedScrollTop, maxTop);
    const movedUpFromExpected = currentTop < clampedExpected - SCROLL_DELTA_EPSILON_PX;
    const wasScrollingUp = currentTop < this.state.lastScrollTop - SCROLL_DELTA_EPSILON_PX;
    const wasScrollingDown = currentTop > this.state.lastScrollTop + SCROLL_DELTA_EPSILON_PX;

    const widthPendingReflow =
      this.state.lastInnerWidth > 0 &&
      Math.abs(geom.innerWidth - this.state.lastInnerWidth) > EPSILON_PX;
    const layoutClampPending = isLayoutClampScrollEvent({
      prevClientHeight: this.state.lastClientHeight,
      nextClientHeight: geom.clientHeight,
      prevScrollHeight: this.state.lastScrollHeight,
      nextScrollHeight: geom.scrollHeight,
      currentScrollTop: currentTop,
    });
    const reflowPending = widthPendingReflow || layoutClampPending;

    this.state.lastScrollTop = currentTop;

    if (this.state.mode === "following_bottom") {
      if (reflowPending) {
        this.state.expectedScrollTop = clampedExpected;
      } else if (movedUpFromExpected && dist > this.cfg.upwardDetachIgnoreBottomPx) {
        const hasRecentUserInput =
          this.state.isTouchActive ||
          this.state.isScrollbarPointerHeld ||
          ctx.now - this.state.lastUserScrollInputAt < this.cfg.userScrollInputWindowMs;
        const isOsNonGestureJump =
          currentTop <= OS_TOP_JUMP_PX ||
          (clampedExpected - currentTop > this.cfg.osJumpDetachDeltaPx &&
            dist > this.cfg.showJumpBottomPx);

        if (hasRecentUserInput || isOsNonGestureJump) {
          this.state.mode = "user_reading";
          this.state.dampedFollowActive = false;
          this.state.expectedScrollTop = currentTop;
          commands.push({ type: "cancel_follow" }, { type: "capture_anchor" });
        }
        // Otherwise: zero-input layout jitter (e.g. shrink+grow within the same
        // tick before ResizeObserver ran, or delayed WebKit compositor settle).
        // Keep `following_bottom` intact without fighting an in-flight OS animation;
        // the next ResizeObserver tick will converge back to bottom smoothly.
      } else {
        this.state.expectedScrollTop = Math.max(clampedExpected, currentTop);
      }
    } else if (this.state.mode === "user_reading") {
      this.state.expectedScrollTop = currentTop;
      if (!reflowPending) {
        if (
          shouldReattachToBottom({
            wasScrollingUp,
            wasScrollingDown,
            distanceFromBottom: dist,
            reattachThresholdPx: this.cfg.reattachBottomPx,
            msSinceDownwardGesture: ctx.now - this.state.lastDownwardGestureAt,
            gestureWindowMs: this.cfg.downwardGestureReattachWindowMs,
          })
        ) {
          this.state.mode = "following_bottom";
          this.state.hasUnreadBelow = false;
          this.state.expectedScrollTop = maxTop;
          commands.push({ type: "clear_anchor" });
        } else {
          commands.push({ type: "capture_anchor" });
        }
      }
    } else {
      this.state.expectedScrollTop = currentTop;
    }

    this.state.showScrollToBottom =
      this.state.mode !== "following_bottom" && dist > this.cfg.showJumpBottomPx;
    commands.push({ type: "sync_visible_runs" });

    if (
      currentTop <= this.cfg.loadOlderTopPx &&
      wasScrollingUp &&
      this.state.mode !== "following_bottom" &&
      !reflowPending &&
      ctx.canLoadOlder
    ) {
      commands.push({ type: "load_older" });
    }

    return commands;
  }

  /** Marks unread-below when new runs or decisions append while reading earlier turns. */
  onNewContentAppended(geom?: ScrollGeometry | null): void {
    if (this.state.mode === "following_bottom") return;
    this.state.hasUnreadBelow = true;
    if (geom) {
      this.state.showScrollToBottom = computeDistanceFromBottom(geom) > this.cfg.showJumpBottomPx;
    }
  }

  private detachFromExplicitUserGesture(geom: ScrollGeometry): TimelineScrollCommand[] {
    const clampedTop = clampScrollTop(geom.scrollTop, geom);
    this.state.mode = "user_reading";
    this.state.dampedFollowActive = false;
    this.state.expectedScrollTop = clampedTop;
    this.state.lastScrollTop = clampedTop;
    this.state.showScrollToBottom = computeDistanceFromBottom(geom) > this.cfg.showJumpBottomPx;
    return [{ type: "cancel_follow" }, { type: "capture_anchor" }];
  }
}
