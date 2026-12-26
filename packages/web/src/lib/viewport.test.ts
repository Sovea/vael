import { afterEach, describe, expect, it } from "vitest";
import { evaluateMobileKeyboardState } from "./pwa.js";
import {
  classifyViewport,
  DESKTOP_COMPACT_SIDEBAR_MAX_PX,
  getViewportSnapshot,
  LAYOUT_COMPACT_MAX_PX,
  LAYOUT_NARROW_MAX_PX,
  LAYOUT_SHORT_MAX_PX,
  resetViewportCacheForTests,
  syncDocumentViewportAttributes,
} from "./viewport.js";

const originalWindow = globalThis.window;
const originalDocument = globalThis.document;

function stubViewportEnv({
  width,
  height = 800,
  coarse = false,
  keyboardOpen = false,
}: {
  width: number;
  height?: number;
  coarse?: boolean;
  keyboardOpen?: boolean;
}) {
  const dataset: Record<string, string> = keyboardOpen ? { keyboardOpen: "true" } : {};
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    writable: true,
    value: {
      innerWidth: width,
      innerHeight: height,
      matchMedia: (query: string) => ({
        matches:
          query === `(max-width: ${LAYOUT_COMPACT_MAX_PX}px)`
            ? width <= LAYOUT_COMPACT_MAX_PX
            : query === `(max-width: ${LAYOUT_NARROW_MAX_PX}px)`
              ? width <= LAYOUT_NARROW_MAX_PX
              : query === `(max-height: ${LAYOUT_SHORT_MAX_PX}px)`
                ? height <= LAYOUT_SHORT_MAX_PX
                : query === "(pointer: coarse)"
                  ? coarse
                  : false,
        addEventListener: () => {},
        removeEventListener: () => {},
      }),
      addEventListener: () => {},
      removeEventListener: () => {},
    },
  });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    writable: true,
    value: {
      documentElement: { dataset },
    },
  });
  return dataset;
}

afterEach(() => {
  resetViewportCacheForTests();
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    writable: true,
    value: originalWindow,
  });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    writable: true,
    value: originalDocument,
  });
});

describe("viewport contract", () => {
  it("classifies fold cover, dual-fold inner, wide landscape, tri-fold touch, and desktop viewports", () => {
    const foldCover = classifyViewport({
      width: 344,
      height: 882,
      isCoarsePointer: true,
      isKeyboardOpen: false,
    });
    expect(foldCover.layout).toBe("compact");
    expect(foldCover.widthTier).toBe("compact");
    expect(foldCover.isNarrow).toBe(true);
    expect(foldCover.isShort).toBe(false);

    const dualFoldInner = classifyViewport({
      width: 820,
      height: 880,
      isCoarsePointer: true,
      isKeyboardOpen: false,
    });
    expect(dualFoldInner.layout).toBe("compact");
    expect(dualFoldInner.widthTier).toBe("medium");
    expect(dualFoldInner.isMedium).toBe(true);
    expect(dualFoldInner.isNarrow).toBe(false);
    expect(dualFoldInner.isShort).toBe(false);

    const widePhoneLandscape = classifyViewport({
      width: 780,
      height: 460,
      isCoarsePointer: true,
      isKeyboardOpen: false,
    });
    expect(widePhoneLandscape.widthTier).toBe("medium");
    expect(widePhoneLandscape.isShort).toBe(true);

    const triFoldUnfolded = classifyViewport({
      width: 1024,
      height: 768,
      isCoarsePointer: true,
      isKeyboardOpen: false,
    });
    expect(triFoldUnfolded.layout).toBe("expanded");
    expect(triFoldUnfolded.widthTier).toBe("expanded");
    expect(triFoldUnfolded.inputModality).toBe("coarse");

    const desktop = classifyViewport({
      width: 1440,
      height: 900,
      isCoarsePointer: false,
      isKeyboardOpen: false,
    });
    expect(desktop.layout).toBe("expanded");
    expect(desktop.inputModality).toBe("fine");
    expect(DESKTOP_COMPACT_SIDEBAR_MAX_PX).toBe(1280);
  });

  it("syncs canonical 3D data attributes onto documentElement", () => {
    const dataset = stubViewportEnv({
      width: 780,
      height: 460,
      coarse: true,
      keyboardOpen: false,
    });
    const snap = getViewportSnapshot();

    expect(snap.widthTier).toBe("medium");
    expect(snap.isShort).toBe(true);
    expect(dataset.layout).toBe("compact");
    expect(dataset.widthTier).toBe("medium");
    expect(dataset.narrow).toBeUndefined();
    expect(dataset.shortViewport).toBe("true");
    expect(dataset.input).toBe("coarse");

    const desktopSnap = classifyViewport({
      width: 1280,
      height: 800,
      isCoarsePointer: false,
      isKeyboardOpen: false,
    });
    syncDocumentViewportAttributes(desktopSnap);
    expect(dataset.layout).toBe("expanded");
    expect(dataset.widthTier).toBe("expanded");
    expect(dataset.shortViewport).toBeUndefined();
    expect(dataset.input).toBe("fine");
  });
});

describe("mobile virtual keyboard detection across foldables and split-screen", () => {
  it("detects iOS overlay keyboard when visualViewport shrinks below innerHeight", () => {
    const res = evaluateMobileKeyboardState({
      innerHeight: 852,
      visualHeight: 512,
      visualWidth: 393,
      visualScale: 1,
      lastWidth: 393,
      baselineHeight: 852,
      hasEditableFocus: true,
    });
    expect(res.isKeyboardOpen).toBe(true);
    expect(res.nextBaselineHeight).toBe(852);
  });

  it("detects Android resizes-content keyboard when an editable field has focus", () => {
    const res = evaluateMobileKeyboardState({
      innerHeight: 500,
      visualHeight: 500,
      visualWidth: 412,
      visualScale: 1,
      lastWidth: 412,
      baselineHeight: 880,
      hasEditableFocus: true,
    });
    expect(res.isKeyboardOpen).toBe(true);
    expect(res.nextBaselineHeight).toBe(880);
  });

  it("does NOT falsely report keyboard open when entering foldable top/bottom split-screen", () => {
    const res = evaluateMobileKeyboardState({
      innerHeight: 440,
      visualHeight: 440,
      visualWidth: 820,
      visualScale: 1,
      lastWidth: 820,
      baselineHeight: 880,
      hasEditableFocus: false,
    });
    expect(res.isKeyboardOpen).toBe(false);
    expect(res.nextBaselineHeight).toBe(440);
  });

  it("resets baseline when folding or unfolding changes width significantly", () => {
    const res = evaluateMobileKeyboardState({
      innerHeight: 740,
      visualHeight: 740,
      visualWidth: 840,
      visualScale: 1,
      lastWidth: 344,
      baselineHeight: 882,
      hasEditableFocus: false,
    });
    expect(res.isKeyboardOpen).toBe(false);
    expect(res.nextLastWidth).toBe(840);
    expect(res.nextBaselineHeight).toBe(740);
  });
});
