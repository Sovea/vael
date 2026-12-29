import { describe, expect, it } from "vitest";
import {
  type AnchorElementLike,
  captureReadingAnchor,
  computeAboveViewportChunkShift,
  computeClientHeightScrollCompensation,
  computeDampedFollowScrollTop,
  createElementTopAnchor,
  isLayoutClampScrollEvent,
  restoreReadingAnchor,
  type ScrollContainerLike,
  shouldReattachToBottom,
} from "./timeline-scroll-anchor.js";

interface FakeNodeOptions {
  itemKey?: string;
  isBlock?: boolean;
  top: number;
  height: number;
  isConnected?: boolean;
  children?: FakeNode[];
}

class FakeNode implements AnchorElementLike {
  isConnected: boolean;
  top: number;
  height: number;
  readonly itemKey: string | null;
  readonly isBlock: boolean;
  readonly children: FakeNode[];
  parent: FakeNode | null = null;

  constructor(opts: FakeNodeOptions) {
    this.isConnected = opts.isConnected ?? true;
    this.top = opts.top;
    this.height = opts.height;
    this.itemKey = opts.itemKey ?? null;
    this.isBlock = opts.isBlock ?? false;
    this.children = opts.children ?? [];
    for (const child of this.children) {
      child.parent = this;
    }
  }

  getAttribute(name: string): string | null {
    if (name === "data-timeline-item-key") return this.itemKey;
    return null;
  }

  getBoundingClientRect() {
    return {
      top: this.top,
      bottom: this.top + this.height,
      height: this.height,
    };
  }

  contains(other: unknown): boolean {
    let curr = other instanceof FakeNode ? other : null;
    while (curr) {
      if (curr === this) return true;
      curr = curr.parent;
    }
    return false;
  }

  closest(selector: string): AnchorElementLike | null {
    let curr: FakeNode | null = this;
    while (curr) {
      if (selector === "[data-timeline-item-key]" && curr.itemKey !== null) {
        return curr;
      }
      if (selector !== "[data-timeline-item-key]" && curr.isBlock) {
        return curr;
      }
      curr = curr.parent;
    }
    return null;
  }

  querySelectorAll(selector: string): AnchorElementLike[] {
    const out: AnchorElementLike[] = [];
    const visit = (node: FakeNode) => {
      for (const child of node.children) {
        if (selector === "[data-timeline-item-key]") {
          if (child.itemKey !== null) out.push(child);
        } else if (child.isBlock) {
          out.push(child);
        }
        visit(child);
      }
    };
    visit(this);
    return out;
  }
}

function makeScrollContainer(opts: {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  viewportTop?: number;
  items: FakeNode[];
}): ScrollContainerLike {
  const viewportTop = opts.viewportTop ?? 0;
  return {
    scrollTop: opts.scrollTop,
    scrollHeight: opts.scrollHeight,
    clientHeight: opts.clientHeight,
    getBoundingClientRect() {
      return {
        top: viewportTop,
        bottom: viewportTop + opts.clientHeight,
        height: opts.clientHeight,
      };
    },
    querySelectorAll() {
      return opts.items;
    },
  };
}

describe("timeline-scroll-anchor", () => {
  it("keeps scrollTop pinned at 0 when anchored at top of timeline", () => {
    const item = new FakeNode({ itemKey: "run:1", top: 24, height: 300 });
    const scrollEl = makeScrollContainer({
      scrollTop: 0,
      scrollHeight: 2000,
      clientHeight: 600,
      items: [item],
    });

    const anchor = captureReadingAnchor(scrollEl);
    expect(anchor?.atTop).toBe(true);

    scrollEl.scrollTop = 18;
    expect(restoreReadingAnchor(scrollEl, anchor)).toBe(true);
    expect(scrollEl.scrollTop).toBe(0);
  });

  it("pins a visible top-aligned block across width squeeze reflow", () => {
    const p1 = new FakeNode({ isBlock: true, top: -220, height: 200 });
    const p2 = new FakeNode({ isBlock: true, top: 36, height: 140 });
    const turn = new FakeNode({ itemKey: "run:2", top: -240, height: 500, children: [p1, p2] });

    const scrollEl = makeScrollContainer({
      scrollTop: 1200,
      scrollHeight: 4000,
      clientHeight: 600,
      items: [turn],
    });

    const anchor = captureReadingAnchor(scrollEl);
    expect(anchor?.node).toBe(p2);
    expect(anchor?.mode).toBe("top");
    expect(anchor?.offsetPx).toBe(36);

    // Narrowing pushes p2 down by +420px because turns above grew taller.
    p2.top = 36 + 420;
    scrollEl.scrollHeight = 4600;

    expect(restoreReadingAnchor(scrollEl, anchor)).toBe(true);
    expect(scrollEl.scrollTop).toBe(1620);
  });

  it("preserves proportional progress inside a partially scrolled tall paragraph", () => {
    // 400px tall paragraph, scrolled halfway past viewport top (top = -200 => progress = 0.5).
    const tallParagraph = new FakeNode({ isBlock: true, top: -200, height: 400 });
    const turn = new FakeNode({
      itemKey: "run:3",
      top: -240,
      height: 800,
      children: [tallParagraph],
    });
    const scrollEl = makeScrollContainer({
      scrollTop: 1500,
      scrollHeight: 5000,
      clientHeight: 600,
      items: [turn],
    });

    const anchor = captureReadingAnchor(scrollEl);
    expect(anchor?.node).toBe(tallParagraph);
    expect(anchor?.mode).toBe("progress");
    expect(anchor?.progress).toBeCloseTo(0.5, 4);

    // Narrowing pushes earlier turns down by +300px AND wraps this paragraph from 400px -> 560px.
    // Its top shifts from -200 to +100. Target top for 50% progress is -280 => delta = +380.
    tallParagraph.top = 100;
    tallParagraph.height = 560;
    scrollEl.scrollHeight = 5600;

    expect(restoreReadingAnchor(scrollEl, anchor)).toBe(true);
    expect(scrollEl.scrollTop).toBe(1880);
  });

  it("chooses leaf-most visible block inside nested containers like open <details>", () => {
    const innerParagraph = new FakeNode({ isBlock: true, top: 20, height: 100 });
    const outerDetails = new FakeNode({
      isBlock: true,
      top: -300,
      height: 900,
      children: [innerParagraph],
    });
    const turn = new FakeNode({
      itemKey: "run:4",
      top: -320,
      height: 1000,
      children: [outerDetails],
    });
    const scrollEl = makeScrollContainer({
      scrollTop: 900,
      scrollHeight: 3000,
      clientHeight: 600,
      items: [turn],
    });

    const anchor = captureReadingAnchor(scrollEl);
    expect(anchor?.node).toBe(innerParagraph);
    expect(anchor?.mode).toBe("top");
    expect(anchor?.offsetPx).toBe(20);
  });

  it("prefers the clicked target block when user opens side preview from inside a turn", () => {
    const topBlock = new FakeNode({ isBlock: true, top: 10, height: 100 });
    const clickedLink = new FakeNode({ isBlock: false, top: 280, height: 18 });
    const clickedBlock = new FakeNode({
      isBlock: true,
      top: 260,
      height: 80,
      children: [clickedLink],
    });
    const turn = new FakeNode({
      itemKey: "run:5",
      top: 0,
      height: 600,
      children: [topBlock, clickedBlock],
    });
    const scrollEl = makeScrollContainer({
      scrollTop: 800,
      scrollHeight: 3000,
      clientHeight: 600,
      items: [turn],
    });

    const anchor = captureReadingAnchor(scrollEl, clickedLink);
    expect(anchor?.node).toBe(clickedBlock);
    expect(anchor?.mode).toBe("top");
    expect(anchor?.offsetPx).toBe(260);

    // After inspector narrows, clickedBlock shifts down to 510px -> scrollTop adjusts by +250px.
    clickedBlock.top = 510;
    scrollEl.scrollHeight = 3600;
    expect(restoreReadingAnchor(scrollEl, anchor)).toBe(true);
    expect(scrollEl.scrollTop).toBe(1050);
  });

  it("falls back to itemKey when the captured inner block detaches from DOM", () => {
    const inner = new FakeNode({ isBlock: true, top: 40, height: 100 });
    const turn = new FakeNode({ itemKey: "run:6", top: -100, height: 400, children: [inner] });
    const scrollEl = makeScrollContainer({
      scrollTop: 1000,
      scrollHeight: 3000,
      clientHeight: 600,
      items: [turn],
    });

    const anchor = captureReadingAnchor(scrollEl);
    expect(anchor?.node).toBe(inner);
    expect(anchor?.itemKey).toBe("run:6");
    expect(anchor?.itemProgress).toBeCloseTo(0.25, 4);

    // Inner block is replaced during re-render; turn grows from 400 -> 600 and shifts top to +150.
    inner.isConnected = false;
    turn.top = 150;
    turn.height = 600;
    scrollEl.scrollHeight = 3600;

    // Desired turn top at 25% progress of 600px = -150 => delta = 150 - (-150) = +300.
    expect(restoreReadingAnchor(scrollEl, anchor)).toBe(true);
    expect(scrollEl.scrollTop).toBe(1300);
  });

  it("pins explicit jump targets via createElementTopAnchor", () => {
    const target = new FakeNode({ itemKey: "run:7", top: 20, height: 300 });
    const scrollEl = makeScrollContainer({
      scrollTop: 2000,
      scrollHeight: 5000,
      clientHeight: 600,
      items: [target],
    });

    const anchor = createElementTopAnchor(target, "run:7", 20);
    target.top = 370;
    scrollEl.scrollHeight = 5600;

    expect(restoreReadingAnchor(scrollEl, anchor)).toBe(true);
    expect(scrollEl.scrollTop).toBe(2350);
  });

  it("computes above-viewport chunk expansion shift only across width changes", () => {
    // Same width -> 0 (preserves zero-mutation invariant during normal scrolling).
    expect(
      computeAboveViewportChunkShift({
        prevHeight: 1000,
        prevWidth: 740,
        nextHeight: 1000,
        nextWidth: 740,
        chunkTop: -1500,
        viewportTop: 44,
      }),
    ).toBe(0);

    // Narrowed width and strictly above viewport -> exact height delta.
    expect(
      computeAboveViewportChunkShift({
        prevHeight: 1000,
        prevWidth: 740,
        nextHeight: 1420,
        nextWidth: 520,
        chunkTop: -1500,
        viewportTop: 44,
      }),
    ).toBe(420);

    // Chunk below viewport -> 0 (never shifts viewport for content below).
    expect(
      computeAboveViewportChunkShift({
        prevHeight: 1000,
        prevWidth: 740,
        nextHeight: 1420,
        nextWidth: 520,
        chunkTop: 800,
        viewportTop: 44,
      }),
    ).toBe(0);

    // Chunk straddling viewport top before expansion -> 0 (handled by reading anchor instead).
    expect(
      computeAboveViewportChunkShift({
        prevHeight: 1000,
        prevWidth: 740,
        nextHeight: 1420,
        nextWidth: 520,
        chunkTop: -400,
        viewportTop: 44,
      }),
    ).toBe(0);
  });

  it("compensates scrollTop symmetrically across mobile keyboard height shrink and restore", () => {
    // Keyboard opens in user_reading mode: clientHeight shrinks 620 -> 300 (+320px scrollTop).
    const openedTop = computeClientHeightScrollCompensation({
      prevClientHeight: 620,
      nextClientHeight: 300,
      scrollTop: 540,
      scrollHeight: 2000,
      mode: "user_reading",
    });
    expect(openedTop).toBe(860);

    // Keyboard closes: clientHeight grows 300 -> 620 (-320px scrollTop) back to exact origin.
    const closedTop = computeClientHeightScrollCompensation({
      prevClientHeight: 300,
      nextClientHeight: 620,
      scrollTop: 860,
      scrollHeight: 2000,
      mode: "user_reading",
    });
    expect(closedTop).toBe(540);

    // Short thread clamps cleanly to maxScrollTop and returns to 0 on close.
    expect(
      computeClientHeightScrollCompensation({
        prevClientHeight: 620,
        nextClientHeight: 300,
        scrollTop: 0,
        scrollHeight: 420,
        mode: "user_reading",
      }),
    ).toBe(120);

    // following_bottom snaps straight to the new bottom.
    expect(
      computeClientHeightScrollCompensation({
        prevClientHeight: 620,
        nextClientHeight: 300,
        scrollTop: 1380,
        scrollHeight: 2000,
        mode: "following_bottom",
      }),
    ).toBe(1700);

    // pending_target_run never mutates scrollTop.
    expect(
      computeClientHeightScrollCompensation({
        prevClientHeight: 620,
        nextClientHeight: 300,
        scrollTop: 400,
        scrollHeight: 2000,
        mode: "pending_target_run",
      }),
    ).toBeNull();
  });

  it("re-attaches to bottom on long mobile momentum scrolls while ignoring passive growth", () => {
    // Long momentum scroll finishes 1.2s after touchend with positive downward advance -> reattach!
    expect(
      shouldReattachToBottom({
        wasScrollingUp: false,
        wasScrollingDown: true,
        distanceFromBottom: 6,
        reattachThresholdPx: 28,
        msSinceDownwardGesture: 1200,
        gestureWindowMs: 400,
      }),
    ).toBe(true);

    // Passive layout/streaming event without downward scrollTop advance after window -> ignore.
    expect(
      shouldReattachToBottom({
        wasScrollingUp: false,
        wasScrollingDown: false,
        distanceFromBottom: 12,
        reattachThresholdPx: 28,
        msSinceDownwardGesture: 1200,
        gestureWindowMs: 400,
      }),
    ).toBe(false);

    // Short gesture within window still reattaches even if final delta is sub-pixel.
    expect(
      shouldReattachToBottom({
        wasScrollingUp: false,
        wasScrollingDown: false,
        distanceFromBottom: 12,
        reattachThresholdPx: 28,
        msSinceDownwardGesture: 120,
        gestureWindowMs: 400,
      }),
    ).toBe(true);

    // Upward scroll never reattaches.
    expect(
      shouldReattachToBottom({
        wasScrollingUp: true,
        wasScrollingDown: false,
        distanceFromBottom: 4,
        reattachThresholdPx: 28,
        msSinceDownwardGesture: 50,
        gestureWindowMs: 400,
      }),
    ).toBe(false);
  });

  it("detects layout clamp scroll events from keyboard resize or above-viewport collapse", () => {
    // Container height changed (keyboard close expanding clientHeight 300 -> 620).
    expect(
      isLayoutClampScrollEvent({
        prevClientHeight: 300,
        nextClientHeight: 620,
        prevScrollHeight: 2000,
        nextScrollHeight: 2000,
        currentScrollTop: 1380,
      }),
    ).toBe(true);

    // Content collapsed (LiveWorkSpine settled) shrinking scrollHeight 1600 -> 1300 and clamping to bottom.
    expect(
      isLayoutClampScrollEvent({
        prevClientHeight: 600,
        nextClientHeight: 600,
        prevScrollHeight: 1600,
        nextScrollHeight: 1300,
        currentScrollTop: 700,
      }),
    ).toBe(true);

    // Normal user upward scroll with unchanged geometry is NOT a layout clamp.
    expect(
      isLayoutClampScrollEvent({
        prevClientHeight: 600,
        nextClientHeight: 600,
        prevScrollHeight: 2000,
        nextScrollHeight: 2000,
        currentScrollTop: 1100,
      }),
    ).toBe(false);
  });

  it("keeps reading anchor pinned during same-width collapse above the anchored block", () => {
    const replyParagraph = new FakeNode({ isBlock: true, top: 180, height: 120 });
    const turn = new FakeNode({
      itemKey: "run:live",
      top: -120,
      height: 500,
      children: [replyParagraph],
    });
    const scrollEl = makeScrollContainer({
      scrollTop: 900,
      scrollHeight: 2200,
      clientHeight: 600,
      items: [turn],
    });

    const anchor = captureReadingAnchor(scrollEl);
    expect(anchor?.node).toBe(replyParagraph);
    expect(anchor?.offsetPx).toBe(180);

    // LiveWorkSpine collapses 140px above replyParagraph -> replyParagraph shifts up from 180 -> 40.
    replyParagraph.top = 40;
    scrollEl.scrollHeight = 2060;
    expect(restoreReadingAnchor(scrollEl, anchor)).toBe(true);
    expect(scrollEl.scrollTop).toBe(760);

    // Streaming appends below replyParagraph -> replyParagraph.top stays 180 => no-op.
    replyParagraph.top = 180;
    scrollEl.scrollHeight = 2240;
    expect(restoreReadingAnchor(scrollEl, anchor)).toBe(false);
    expect(scrollEl.scrollTop).toBe(760);
  });

  it("glides smoothly toward bottom during streaming and stays frame-rate independent", () => {
    // 60Hz single frame (16.67ms)
    const step60 = computeDampedFollowScrollTop({
      currentScrollTop: 1000,
      targetScrollTop: 1046,
      dtMs: 16.6667,
    });
    expect(step60.settled).toBe(false);
    expect(step60.nextScrollTop).toBeGreaterThan(1000);
    expect(step60.nextScrollTop).toBeLessThan(1046);

    // 120Hz two frames (2 x 8.3333ms) should match 60Hz single frame to sub-pixel precision
    const step120a = computeDampedFollowScrollTop({
      currentScrollTop: 1000,
      targetScrollTop: 1046,
      dtMs: 8.33335,
    });
    const step120b = computeDampedFollowScrollTop({
      currentScrollTop: step120a.nextScrollTop,
      targetScrollTop: 1046,
      dtMs: 8.33335,
    });
    expect(Math.abs(step120b.nextScrollTop - step60.nextScrollTop)).toBeLessThan(0.01);

    // Converges and settles within ~250ms
    let pos = 1000;
    let settled = false;
    for (let i = 0; i < 25; i += 1) {
      const next = computeDampedFollowScrollTop({
        currentScrollTop: pos,
        targetScrollTop: 1046,
        dtMs: 16,
      });
      pos = next.nextScrollTop;
      if (next.settled) {
        settled = true;
        break;
      }
    }
    expect(settled).toBe(true);
    expect(pos).toBe(1046);

    // Large jump (> 240px) or shrinking content snaps immediately
    const bigJump = computeDampedFollowScrollTop({
      currentScrollTop: 500,
      targetScrollTop: 1000,
      dtMs: 16,
    });
    expect(bigJump).toEqual({ nextScrollTop: 1000, settled: true });

    const shrink = computeDampedFollowScrollTop({
      currentScrollTop: 1000,
      targetScrollTop: 940,
      dtMs: 16,
    });
    expect(shrink).toEqual({ nextScrollTop: 940, settled: true });
  });
});
