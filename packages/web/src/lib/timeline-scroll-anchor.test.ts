import { describe, expect, it } from "vitest";
import {
  type AnchorElementLike,
  captureReadingAnchor,
  computeAboveViewportChunkShift,
  createElementTopAnchor,
  restoreReadingAnchor,
  type ScrollContainerLike,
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
});
