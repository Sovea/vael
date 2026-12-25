import { describe, expect, it } from "vitest";
import { applyWindowControlsOverlayMetrics, computeWindowControlsOverlayMetrics } from "./pwa.js";

function createFakeRoot() {
  const dataset: Record<string, string | undefined> = {};
  const properties = new Map<string, string>();
  return {
    dataset,
    properties,
    style: {
      setProperty(name: string, value: string) {
        properties.set(name, value);
      },
      removeProperty(name: string) {
        properties.delete(name);
      },
    },
  };
}

describe("Window Controls Overlay metrics", () => {
  it("computes both left traffic-light inset and right browser controls inset on macOS", () => {
    const metrics = computeWindowControlsOverlayMetrics(
      true,
      { x: 78, y: 0, width: 1272, height: 38 },
      1440,
    );

    expect(metrics).toEqual({
      active: true,
      leftInset: 78,
      rightInset: 90,
      height: 38,
    });
  });

  it("computes right-only window button inset on Windows", () => {
    const metrics = computeWindowControlsOverlayMetrics(
      true,
      { x: 0, y: 0, width: 1245, height: 33 },
      1440,
    );

    expect(metrics).toEqual({
      active: true,
      leftInset: 0,
      rightInset: 195,
      height: 33,
    });
  });

  it("returns inactive zero metrics when overlay is hidden or has zero height", () => {
    expect(
      computeWindowControlsOverlayMetrics(false, { x: 78, y: 0, width: 1200, height: 38 }, 1440),
    ).toEqual({
      active: false,
      leftInset: 0,
      rightInset: 0,
      height: 0,
    });

    expect(
      computeWindowControlsOverlayMetrics(true, { x: 0, y: 0, width: 1440, height: 0 }, 1440),
    ).toEqual({
      active: false,
      leftInset: 0,
      rightInset: 0,
      height: 0,
    });

    expect(computeWindowControlsOverlayMetrics(true, null, 1440)).toEqual({
      active: false,
      leftInset: 0,
      rightInset: 0,
      height: 0,
    });
  });

  it("clamps negative or overflowing rect geometry safely", () => {
    const metrics = computeWindowControlsOverlayMetrics(
      true,
      { x: -12, y: 0, width: 1600, height: 36.4 },
      1440,
    );

    expect(metrics).toEqual({
      active: true,
      leftInset: 0,
      rightInset: 0,
      height: 36,
    });
  });

  it("applies and clears root data attributes and CSS custom properties", () => {
    const root = createFakeRoot();

    applyWindowControlsOverlayMetrics(root, {
      active: true,
      leftInset: 76,
      rightInset: 84,
      height: 38,
    });

    expect(root.dataset.windowControlsOverlay).toBe("true");
    expect(root.dataset.wcoLeft).toBe("true");
    expect(root.dataset.wcoRight).toBe("true");
    expect(root.properties.get("--wco-left")).toBe("76px");
    expect(root.properties.get("--wco-right")).toBe("84px");
    expect(root.properties.get("--wco-height")).toBe("38px");

    applyWindowControlsOverlayMetrics(root, {
      active: true,
      leftInset: 0,
      rightInset: 185,
      height: 34,
    });

    expect(root.dataset.windowControlsOverlay).toBe("true");
    expect(root.dataset.wcoLeft).toBeUndefined();
    expect(root.dataset.wcoRight).toBe("true");
    expect(root.properties.get("--wco-left")).toBe("0px");
    expect(root.properties.get("--wco-right")).toBe("185px");
    expect(root.properties.get("--wco-height")).toBe("34px");

    applyWindowControlsOverlayMetrics(root, {
      active: false,
      leftInset: 0,
      rightInset: 0,
      height: 0,
    });

    expect(root.dataset.windowControlsOverlay).toBeUndefined();
    expect(root.dataset.wcoLeft).toBeUndefined();
    expect(root.dataset.wcoRight).toBeUndefined();
    expect(root.properties.get("--wco-left")).toBe("0px");
    expect(root.properties.get("--wco-right")).toBe("0px");
    expect(root.properties.get("--wco-height")).toBe("0px");
  });
});
