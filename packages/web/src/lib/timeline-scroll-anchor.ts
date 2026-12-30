/**
 * Pure geometry helpers for cross-browser scroll position anchoring in the
 * conversation timeline.
 *
 * Because `.timelineScroll` disables native CSS scroll anchoring
 * (`overflow-anchor: none`, which Safari/WebKit lacks anyway and which conflicts
 * with manual head-prepends and streaming bottom-follow), this module provides
 * a deterministic, frame-accurate reading anchor that keeps the user's exact
 * reading position pinned across width changes (inspector open/close, SplitSash
 * drag, sidebar collapse, window resize, device rotation) and stale offscreen
 * chunk expansions.
 */

export interface RectLike {
  top: number;
  bottom: number;
  height: number;
}

export interface AnchorElementLike {
  readonly isConnected: boolean;
  getAttribute(name: string): string | null;
  getBoundingClientRect(): RectLike;
  querySelectorAll?(selector: string): ArrayLike<AnchorElementLike>;
  closest?(selector: string): AnchorElementLike | null;
  contains?(other: Node | null): boolean;
}

export interface ScrollContainerLike {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  getBoundingClientRect(): RectLike;
  querySelectorAll(selector: string): ArrayLike<AnchorElementLike>;
}

export interface TimelineScrollAnchor {
  /** Whether the user is anchored at the very top of the scroll container. */
  atTop: boolean;
  /** Primary semantic block element to pin across reflows. */
  node: AnchorElementLike | null;
  /** Enclosing `[data-timeline-item-key]` value for fallback if `node` is replaced. */
  itemKey: string | null;
  /**
   * - `"top"`: block starts inside the viewport; preserve `blockRect.top - viewportTop`.
   * - `"progress"`: block is partially scrolled past the top edge; preserve fractional
   *   scroll progress `(viewportTop - blockRect.top) / height` so wrapped lines stay aligned.
   */
  mode: "top" | "progress";
  offsetPx: number;
  progress: number;
  /** Fallback geometry for the enclosing timeline item when `node` detaches. */
  itemMode: "top" | "progress";
  itemOffsetPx: number;
  itemProgress: number;
}

export const TIMELINE_ITEM_SELECTOR = "[data-timeline-item-key]";

/**
 * Leaf-capable semantic reading blocks inside a timeline item.
 * Covers @pierre/words Markdown blocks, collapsible `<details>`, and explicit
 * turn blocks marked with `data-scroll-anchor-block`.
 */
export const TIMELINE_ANCHOR_BLOCK_SELECTOR = [
  '[data-markdown="p"]',
  '[data-markdown="h1"]',
  '[data-markdown="h2"]',
  '[data-markdown="h3"]',
  '[data-markdown="h4"]',
  '[data-markdown="h5"]',
  '[data-markdown="h6"]',
  '[data-markdown="li"]',
  '[data-markdown="blockquote"]',
  '[data-markdown="code-block"]',
  '[data-markdown="table"]',
  '[data-markdown="hr"]',
  "details",
  "[data-scroll-anchor-block]",
].join(", ");

const TOP_ANCHOR_THRESHOLD_PX = 2;
const ITEM_VISIBILITY_MARGIN_PX = 4;
const BLOCK_PROBE_MARGIN_PX = 8;
const RESTORE_EPSILON_PX = 0.5;
const CHUNK_WIDTH_EPSILON_PX = 2;

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function measureAnchorPosition(
  rect: RectLike,
  viewportTop: number,
): { mode: "top" | "progress"; offsetPx: number; progress: number } {
  if (rect.top >= viewportTop) {
    return {
      mode: "top",
      offsetPx: rect.top - viewportTop,
      progress: 0,
    };
  }
  return {
    mode: "progress",
    offsetPx: rect.top - viewportTop,
    progress: clamp01((viewportTop - rect.top) / Math.max(1, rect.height)),
  };
}

/**
 * Filters pre-order visible candidates to leaf-most blocks in O(N).
 * In document pre-order, a node has a visible descendant in the list iff the
 * immediately following entry in the list is contained within it.
 */
function filterLeafVisibleBlocks(
  visible: Array<{ el: AnchorElementLike; rect: RectLike }>,
): Array<{ el: AnchorElementLike; rect: RectLike }> {
  const leaves: Array<{ el: AnchorElementLike; rect: RectLike }> = [];
  for (let i = 0; i < visible.length; i += 1) {
    const current = visible[i];
    if (!current) continue;
    const next = visible[i + 1];
    if (next && current.el.contains?.(next.el as unknown as Node)) {
      continue;
    }
    leaves.push(current);
  }
  return leaves;
}

/**
 * Builds an explicit top-aligned anchor for a known element (e.g. immediately
 * after `scrollDomItemIntoView` jumps to a turn).
 */
export function createElementTopAnchor(
  node: AnchorElementLike,
  itemKey: string | null,
  offsetPx: number,
): TimelineScrollAnchor {
  return {
    atTop: false,
    node,
    itemKey,
    mode: "top",
    offsetPx,
    progress: 0,
    itemMode: "top",
    itemOffsetPx: offsetPx,
    itemProgress: 0,
  };
}

/**
 * Captures the current reading anchor inside `scrollEl`.
 *
 * When `preferredTarget` is supplied (e.g. a file citation or tool output the
 * user just clicked to open the right inspector), it is anchored directly as
 * long as it currently intersects the viewport.
 */
export function captureReadingAnchor(
  scrollEl: ScrollContainerLike,
  preferredTarget?: AnchorElementLike | null,
): TimelineScrollAnchor | null {
  const containerRect = scrollEl.getBoundingClientRect();
  const viewportTop = containerRect.top;
  const viewportBottom = containerRect.bottom;

  // Prefer the exact interacted block if it is still visible in the viewport.
  if (preferredTarget?.isConnected) {
    const itemEl = preferredTarget.closest?.(TIMELINE_ITEM_SELECTOR) ?? null;
    const blockEl = preferredTarget.closest?.(TIMELINE_ANCHOR_BLOCK_SELECTOR) ?? preferredTarget;
    const blockRect = blockEl.getBoundingClientRect();
    if (blockRect.height > 0 && blockRect.bottom > viewportTop && blockRect.top < viewportBottom) {
      const primary = measureAnchorPosition(blockRect, viewportTop);
      const itemRect = itemEl ? itemEl.getBoundingClientRect() : blockRect;
      const fallback = measureAnchorPosition(itemRect, viewportTop);
      return {
        atTop: false,
        node: blockEl,
        itemKey: itemEl?.getAttribute("data-timeline-item-key") ?? null,
        mode: primary.mode,
        offsetPx: primary.offsetPx,
        progress: primary.progress,
        itemMode: fallback.mode,
        itemOffsetPx: fallback.offsetPx,
        itemProgress: fallback.progress,
      };
    }
  }

  if (scrollEl.scrollTop <= TOP_ANCHOR_THRESHOLD_PX) {
    return {
      atTop: true,
      node: null,
      itemKey: null,
      mode: "top",
      offsetPx: 0,
      progress: 0,
      itemMode: "top",
      itemOffsetPx: 0,
      itemProgress: 0,
    };
  }

  const items = scrollEl.querySelectorAll(TIMELINE_ITEM_SELECTOR);
  let firstVisibleItem: AnchorElementLike | null = null;
  let firstVisibleItemRect: RectLike | null = null;

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (!item) continue;
    const rect = item.getBoundingClientRect();
    if (rect.height <= 0) continue;
    if (rect.bottom > viewportTop + ITEM_VISIBILITY_MARGIN_PX) {
      firstVisibleItem = item;
      firstVisibleItemRect = rect;
      break;
    }
  }

  if (!firstVisibleItem || !firstVisibleItemRect) {
    return null;
  }

  const itemKey = firstVisibleItem.getAttribute("data-timeline-item-key");
  const itemGeom = measureAnchorPosition(firstVisibleItemRect, viewportTop);

  const rawBlocks = firstVisibleItem.querySelectorAll?.(TIMELINE_ANCHOR_BLOCK_SELECTOR);
  if (rawBlocks && rawBlocks.length > 0) {
    const visibleBlocks: Array<{ el: AnchorElementLike; rect: RectLike }> = [];
    for (let i = 0; i < rawBlocks.length; i += 1) {
      const el = rawBlocks[i];
      if (!el) continue;
      const rect = el.getBoundingClientRect();
      if (rect.height <= 0) continue;
      if (rect.bottom > viewportTop + 2 && rect.top < viewportBottom) {
        visibleBlocks.push({ el, rect });
      }
    }

    const leaves = filterLeafVisibleBlocks(visibleBlocks);
    const chosen =
      leaves.find((entry) => entry.rect.bottom > viewportTop + BLOCK_PROBE_MARGIN_PX) ??
      leaves[0] ??
      null;

    if (chosen) {
      const blockGeom = measureAnchorPosition(chosen.rect, viewportTop);
      return {
        atTop: false,
        node: chosen.el,
        itemKey,
        mode: blockGeom.mode,
        offsetPx: blockGeom.offsetPx,
        progress: blockGeom.progress,
        itemMode: itemGeom.mode,
        itemOffsetPx: itemGeom.offsetPx,
        itemProgress: itemGeom.progress,
      };
    }
  }

  return {
    atTop: false,
    node: firstVisibleItem,
    itemKey,
    mode: itemGeom.mode,
    offsetPx: itemGeom.offsetPx,
    progress: itemGeom.progress,
    itemMode: itemGeom.mode,
    itemOffsetPx: itemGeom.offsetPx,
    itemProgress: itemGeom.progress,
  };
}

/**
 * Restores `scrollEl.scrollTop` so `anchor` stays at its captured visual
 * position after layout reflow. Returns `true` if `scrollTop` was mutated.
 */
export function restoreReadingAnchor(
  scrollEl: ScrollContainerLike,
  anchor: TimelineScrollAnchor | null,
): boolean {
  if (!anchor) return false;

  if (anchor.atTop) {
    if (scrollEl.scrollTop > RESTORE_EPSILON_PX) {
      scrollEl.scrollTop = 0;
      return true;
    }
    return false;
  }

  const viewportTop = scrollEl.getBoundingClientRect().top;

  let targetRect: RectLike | null = null;
  let mode: "top" | "progress" = anchor.mode;
  let offsetPx = anchor.offsetPx;
  let progress = anchor.progress;

  if (anchor.node?.isConnected) {
    const rect = anchor.node.getBoundingClientRect();
    if (rect.height > 0) {
      targetRect = rect;
    }
  }

  if (!targetRect && anchor.itemKey) {
    const items = scrollEl.querySelectorAll(TIMELINE_ITEM_SELECTOR);
    for (let i = 0; i < items.length; i += 1) {
      const candidate = items[i];
      if (!candidate) continue;
      if (candidate.getAttribute("data-timeline-item-key") === anchor.itemKey) {
        const rect = candidate.getBoundingClientRect();
        if (rect.height > 0) {
          targetRect = rect;
          mode = anchor.itemMode;
          offsetPx = anchor.itemOffsetPx;
          progress = anchor.itemProgress;
        }
        break;
      }
    }
  }

  if (!targetRect) return false;

  const desiredTop =
    mode === "top" ? viewportTop + offsetPx : viewportTop - progress * targetRect.height;
  const delta = targetRect.top - desiredTop;
  if (Math.abs(delta) <= RESTORE_EPSILON_PX) return false;

  const maxScrollTop = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
  const nextScrollTop = Math.max(0, Math.min(maxScrollTop, scrollEl.scrollTop + delta));
  if (Math.abs(nextScrollTop - scrollEl.scrollTop) <= RESTORE_EPSILON_PX) return false;

  scrollEl.scrollTop = nextScrollTop;
  return true;
}

/**
 * Computes the pre-paint `scrollTop` delta required when a previously collapsed
 * offscreen timeline chunk remounts at a different width strictly above the
 * scroll viewport. Returns `0` during same-width scrolling or when the chunk
 * is at/below the viewport.
 */
export function computeAboveViewportChunkShift(params: {
  prevHeight: number;
  prevWidth: number;
  nextHeight: number;
  nextWidth: number;
  chunkTop: number;
  viewportTop: number;
}): number {
  const { prevHeight, prevWidth, nextHeight, nextWidth, chunkTop, viewportTop } = params;
  if (Math.abs(nextWidth - prevWidth) <= CHUNK_WIDTH_EPSILON_PX) {
    return 0;
  }
  const delta = nextHeight - prevHeight;
  if (Math.abs(delta) <= RESTORE_EPSILON_PX) {
    return 0;
  }
  // Only compensate chunks whose entire pre-expansion box lay above the viewport top.
  const prevBottom = chunkTop + prevHeight;
  if (prevBottom > viewportTop + 1) {
    return 0;
  }
  return delta;
}

/**
 * Computes the target `scrollTop` when the scroll container's `clientHeight`
 * changes without a width change (primarily mobile virtual keyboard open/close).
 *
 * - In `following_bottom`, keeps the viewport pinned to the new bottom.
 * - In `user_reading`, anchors the bottom edge of the visible area (`scrollTop +=
 *   prevClientHeight - nextClientHeight`, clamped to `[0, maxScrollTop]`) so the
 *   lines immediately above the composer stay visible when the keyboard rises and
 *   return symmetrically when it closes.
 * - Returns `null` when no `scrollTop` adjustment is needed.
 */
export function computeClientHeightScrollCompensation(params: {
  prevClientHeight: number;
  nextClientHeight: number;
  scrollTop: number;
  scrollHeight: number;
  mode: "following_bottom" | "user_reading" | "pending_target_run";
}): number | null {
  const { prevClientHeight, nextClientHeight, scrollTop, scrollHeight, mode } = params;
  if (prevClientHeight <= 0 || nextClientHeight <= 0) return null;
  if (mode === "pending_target_run") return null;

  const heightDelta = prevClientHeight - nextClientHeight;
  if (Math.abs(heightDelta) <= RESTORE_EPSILON_PX) return null;

  const maxScrollTop = Math.max(0, scrollHeight - nextClientHeight);
  const nextTop =
    mode === "following_bottom"
      ? maxScrollTop
      : Math.max(0, Math.min(maxScrollTop, scrollTop + heightDelta));

  if (Math.abs(nextTop - scrollTop) <= RESTORE_EPSILON_PX) return null;
  return nextTop;
}

/**
 * Decides whether a non-programmatic scroll event reaching the bottom threshold
 * should re-attach `following_bottom`.
 *
 * Allows re-attaching either within the recent downward gesture window OR on any
 * actual downward `scrollTop` advance (`wasScrollingDown`), so long mobile
 * momentum-scroll glides (> 400ms after finger lift) reliably re-attach without
 * letting passive streaming content growth falsely pull a reader back to bottom.
 */
export function shouldReattachToBottom(params: {
  wasScrollingUp: boolean;
  wasScrollingDown: boolean;
  distanceFromBottom: number;
  reattachThresholdPx: number;
  msSinceDownwardGesture: number;
  gestureWindowMs: number;
}): boolean {
  const {
    wasScrollingUp,
    wasScrollingDown,
    distanceFromBottom,
    reattachThresholdPx,
    msSinceDownwardGesture,
    gestureWindowMs,
  } = params;
  if (wasScrollingUp) return false;
  if (distanceFromBottom > reattachThresholdPx) return false;
  return wasScrollingDown || msSinceDownwardGesture < gestureWindowMs;
}

/**
 * Detects native browser `scroll` events caused by layout geometry changes
 * (container `clientHeight` change from soft keyboard, or `scrollHeight` shrink
 * from collapsing execution steps clamping `scrollTop` to the new maximum) so
 * they are never misclassified as an intentional upward user scroll.
 */
export function isLayoutClampScrollEvent(params: {
  prevClientHeight: number;
  nextClientHeight: number;
  prevScrollHeight: number;
  nextScrollHeight: number;
  currentScrollTop: number;
}): boolean {
  const {
    prevClientHeight,
    nextClientHeight,
    prevScrollHeight,
    nextScrollHeight,
    currentScrollTop,
  } = params;
  if (
    prevClientHeight > 0 &&
    nextClientHeight > 0 &&
    Math.abs(nextClientHeight - prevClientHeight) > RESTORE_EPSILON_PX
  ) {
    return true;
  }
  if (prevScrollHeight > 0 && nextScrollHeight < prevScrollHeight - 1) {
    const maxScrollTop = Math.max(0, nextScrollHeight - nextClientHeight);
    if (currentScrollTop >= maxScrollTop - 2) {
      return true;
    }
  }
  return false;
}

const DEFAULT_DAMPED_FOLLOW_LAMBDA = 16;
const DEFAULT_DAMPED_SNAP_THRESHOLD_PX = 0.75;
const DEFAULT_DAMPED_INSTANT_JUMP_PX = 240;
const DAMPED_MAX_DT_MS = 48;

/**
 * Computes one frame of frame-rate-independent exponentially damped follow scrolling
 * (`scrollTop += gap * (1 - exp(-lambda * dt))`) for smooth bottom-tracking while
 * streaming prose grows line by line.
 *
 * - Small/moderate streaming growth (`<= instantJumpThresholdPx`): glides smoothly over ~80–110ms
 *   at 60Hz, 90Hz, and 120Hz with identical physical response.
 * - Large jumps (`> instantJumpThresholdPx`) or shrinking content (`gap <= 0`): snaps immediately
 *   so fast bursts or step collapses never lag behind.
 */
export function computeDampedFollowScrollTop(params: {
  currentScrollTop: number;
  targetScrollTop: number;
  dtMs: number;
  lambda?: number;
  snapThresholdPx?: number;
  instantJumpThresholdPx?: number;
}): { nextScrollTop: number; settled: boolean } {
  const {
    currentScrollTop,
    targetScrollTop,
    dtMs,
    lambda = DEFAULT_DAMPED_FOLLOW_LAMBDA,
    snapThresholdPx = DEFAULT_DAMPED_SNAP_THRESHOLD_PX,
    instantJumpThresholdPx = DEFAULT_DAMPED_INSTANT_JUMP_PX,
  } = params;

  const gap = targetScrollTop - currentScrollTop;
  if (gap <= snapThresholdPx || gap > instantJumpThresholdPx) {
    return { nextScrollTop: targetScrollTop, settled: true };
  }

  const clampedDtSec = Math.min(DAMPED_MAX_DT_MS, Math.max(4, dtMs)) / 1000;
  const alpha = 1 - Math.exp(-lambda * clampedDtSec);
  const nextScrollTop = currentScrollTop + gap * alpha;
  if (targetScrollTop - nextScrollTop <= snapThresholdPx) {
    return { nextScrollTop: targetScrollTop, settled: true };
  }
  return { nextScrollTop, settled: false };
}
