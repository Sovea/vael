import { afterEach, describe, expect, it } from "vitest";
import { evaluateMobileKeyboardState } from "./pwa.js";
import {
  classifyViewport,
  DESKTOP_COMPACT_SIDEBAR_MAX_PX,
  getViewportSnapshot,
  HOVER_INPUT_MEDIA_QUERY,
  LAYOUT_COMPACT_MAX_PX,
  LAYOUT_NARROW_MAX_PX,
  LAYOUT_SHORT_MAX_PX,
  resetViewportCacheForTests,
  subscribeViewport,
  syncDocumentViewportAttributes,
} from "./viewport.js";

const originalWindow = globalThis.window;
const originalDocument = globalThis.document;

type WindowEventHandler = (event: unknown) => void;

function stubViewportEnv({
  width,
  height = 800,
  coarse = false,
  hover,
  keyboardOpen = false,
}: {
  width: number;
  height?: number;
  coarse?: boolean;
  hover?: boolean;
  keyboardOpen?: boolean;
}) {
  let currentCoarse = coarse;
  let currentHover = hover ?? !coarse;
  const dataset: Record<string, string> = keyboardOpen ? { keyboardOpen: "true" } : {};
  const windowListeners = new Map<string, Set<WindowEventHandler>>();
  const mediaListeners = new Map<string, Set<() => void>>();

  const emitWindowEvent = (type: string, event: unknown) => {
    for (const handler of windowListeners.get(type) ?? []) {
      handler(event);
    }
  };

  const setPointerCapabilities = (next: { coarse?: boolean; hover?: boolean }) => {
    if (next.coarse !== undefined) currentCoarse = next.coarse;
    if (next.hover !== undefined) currentHover = next.hover;
    for (const handler of mediaListeners.get(HOVER_INPUT_MEDIA_QUERY) ?? []) {
      handler();
    }
  };

  Object.defineProperty(globalThis, "window", {
    configurable: true,
    writable: true,
    value: {
      innerWidth: width,
      innerHeight: height,
      matchMedia: (query: string) => ({
        get matches() {
          if (query === `(max-width: ${LAYOUT_COMPACT_MAX_PX}px)`) {
            return width <= LAYOUT_COMPACT_MAX_PX;
          }
          if (query === `(max-width: ${LAYOUT_NARROW_MAX_PX}px)`) {
            return width <= LAYOUT_NARROW_MAX_PX;
          }
          if (query === `(max-height: ${LAYOUT_SHORT_MAX_PX}px)`) {
            return height <= LAYOUT_SHORT_MAX_PX;
          }
          if (query === "(pointer: coarse)") {
            return currentCoarse;
          }
          if (query === HOVER_INPUT_MEDIA_QUERY) {
            return currentHover;
          }
          return false;
        },
        addEventListener: (_type: string, handler: () => void) => {
          const set = mediaListeners.get(query) ?? new Set<() => void>();
          set.add(handler);
          mediaListeners.set(query, set);
        },
        removeEventListener: (_type: string, handler: () => void) => {
          mediaListeners.get(query)?.delete(handler);
        },
      }),
      addEventListener: (type: string, handler: WindowEventHandler) => {
        const set = windowListeners.get(type) ?? new Set<WindowEventHandler>();
        set.add(handler);
        windowListeners.set(type, set);
      },
      removeEventListener: (type: string, handler: WindowEventHandler) => {
        windowListeners.get(type)?.delete(handler);
      },
    },
  });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    writable: true,
    value: {
      documentElement: { dataset },
    },
  });
  return { dataset, emitWindowEvent, setPointerCapabilities };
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
    const { dataset } = stubViewportEnv({
      width: 780,
      height: 460,
      coarse: true,
      keyboardOpen: false,
    });
    const snap = getViewportSnapshot();

    expect(snap.widthTier).toBe("medium");
    expect(snap.isShort).toBe(true);
    expect(snap.canHover).toBe(false);
    expect(dataset.layout).toBe("compact");
    expect(dataset.widthTier).toBe("medium");
    expect(dataset.narrow).toBeUndefined();
    expect(dataset.shortViewport).toBe("true");
    expect(dataset.input).toBe("coarse");
    expect(dataset.hoverInput).toBe("false");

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
    expect(dataset.hoverInput).toBe("true");
  });

  it("tracks live pointer modality for hybrid touch + mouse devices and resets on media query change", () => {
    const { dataset, emitWindowEvent, setPointerCapabilities } = stubViewportEnv({
      width: 1024,
      height: 768,
      coarse: true,
      hover: false,
    });
    const notifications: boolean[] = [];
    const unsubscribe = subscribeViewport(() => {
      notifications.push(getViewportSnapshot().canHover);
    });

    // Starts in touch-first mode (e.g. iPadOS before moving an attached trackpad/mouse).
    expect(getViewportSnapshot().canHover).toBe(false);
    expect(dataset.hoverInput).toBe("false");

    // Moving a mouse/trackpad enables hover-capable input immediately.
    emitWindowEvent("pointermove", { pointerType: "mouse" });
    expect(dataset.hoverInput).toBe("true");
    expect(getViewportSnapshot().canHover).toBe(true);
    expect(notifications).toEqual([true]);

    // Redundant mouse moves are a no-op.
    emitWindowEvent("pointermove", { pointerType: "mouse" });
    expect(notifications).toEqual([true]);

    // Touching the screen disables hover synchronously on pointerdown before touchend/:hover.
    emitWindowEvent("pointerdown", { pointerType: "touch" });
    expect(dataset.hoverInput).toBe("false");
    expect(getViewportSnapshot().canHover).toBe(false);
    expect(notifications).toEqual([true, false]);

    // Mouse down re-enables hover; pen down keeps hover disabled.
    emitWindowEvent("pointerdown", { pointerType: "mouse" });
    expect(dataset.hoverInput).toBe("true");
    emitWindowEvent("pointerdown", { pointerType: "pen" });
    expect(dataset.hoverInput).toBe("false");

    // OS / DevTools media query change clears the runtime override and follows static capability.
    setPointerCapabilities({ coarse: false, hover: true });
    expect(dataset.hoverInput).toBe("true");
    expect(getViewportSnapshot().canHover).toBe(true);

    unsubscribe();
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
