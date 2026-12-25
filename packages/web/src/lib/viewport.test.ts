import { afterEach, describe, expect, it } from "vitest";
import {
  classifyViewport,
  DESKTOP_COMPACT_SIDEBAR_MAX_PX,
  getViewportSnapshot,
  LAYOUT_COMPACT_MAX_PX,
  LAYOUT_NARROW_MAX_PX,
  resetViewportCacheForTests,
  syncDocumentViewportAttributes,
} from "./viewport.js";

const originalWindow = globalThis.window;
const originalDocument = globalThis.document;

function stubViewportEnv({
  width,
  coarse = false,
  keyboardOpen = false,
}: {
  width: number;
  coarse?: boolean;
  keyboardOpen?: boolean;
}) {
  const dataset: Record<string, string> = keyboardOpen ? { keyboardOpen: "true" } : {};
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    writable: true,
    value: {
      innerWidth: width,
      matchMedia: (query: string) => ({
        matches:
          query === `(max-width: ${LAYOUT_COMPACT_MAX_PX}px)`
            ? width <= LAYOUT_COMPACT_MAX_PX
            : query === `(max-width: ${LAYOUT_NARROW_MAX_PX}px)`
              ? width <= LAYOUT_NARROW_MAX_PX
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
  it("classifies phone, tablet, and desktop widths into canonical tiers", () => {
    const phone = classifyViewport({
      width: 390,
      isCoarsePointer: true,
      isKeyboardOpen: false,
    });
    expect(phone.layout).toBe("compact");
    expect(phone.isCompact).toBe(true);
    expect(phone.isNarrow).toBe(true);
    expect(phone.inputModality).toBe("coarse");

    const tablet = classifyViewport({
      width: 820,
      isCoarsePointer: true,
      isKeyboardOpen: false,
    });
    expect(tablet.layout).toBe("compact");
    expect(tablet.isCompact).toBe(true);
    expect(tablet.isNarrow).toBe(false);

    const desktop = classifyViewport({
      width: 1440,
      isCoarsePointer: false,
      isKeyboardOpen: false,
    });
    expect(desktop.layout).toBe("expanded");
    expect(desktop.isCompact).toBe(false);
    expect(desktop.isNarrow).toBe(false);
    expect(desktop.inputModality).toBe("fine");
    expect(DESKTOP_COMPACT_SIDEBAR_MAX_PX).toBe(1280);
  });

  it("syncs canonical data attributes onto documentElement", () => {
    const dataset = stubViewportEnv({ width: 390, coarse: true, keyboardOpen: true });
    const snap = getViewportSnapshot();

    expect(snap.layout).toBe("compact");
    expect(snap.isNarrow).toBe(true);
    expect(snap.isKeyboardOpen).toBe(true);
    expect(dataset.layout).toBe("compact");
    expect(dataset.narrow).toBe("true");
    expect(dataset.input).toBe("coarse");

    const desktopSnap = classifyViewport({
      width: 1280,
      isCoarsePointer: false,
      isKeyboardOpen: false,
    });
    syncDocumentViewportAttributes(desktopSnap);
    expect(dataset.layout).toBe("expanded");
    expect(dataset.narrow).toBeUndefined();
    expect(dataset.input).toBe("fine");
  });
});
