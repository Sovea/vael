import { describe, expect, it } from "vitest";
import {
  clampInspectorWidth,
  clampSidebarWidth,
  computeInspectorBounds,
  DETAIL_MIN_WIDTH,
  INSPECTOR_MIN_WIDTH,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  sanitizeStoredInspectorWidth,
  sanitizeStoredSidebarWidth,
} from "./pane-sizing.js";

describe("pane-sizing", () => {
  it("clamps sidebar width within [min, max] and respects viewport detail floor", () => {
    expect(clampSidebarWidth(120)).toBe(SIDEBAR_MIN_WIDTH);
    expect(clampSidebarWidth(600)).toBe(SIDEBAR_MAX_WIDTH);
    expect(clampSidebarWidth(312.6)).toBe(313);
    expect(clampSidebarWidth(Number.NaN)).toBe(SIDEBAR_DEFAULT_WIDTH);
    // On a 640px viewport, sidebar cannot exceed 640 - DETAIL_MIN_WIDTH = 280px
    expect(clampSidebarWidth(400, 640)).toBe(640 - DETAIL_MIN_WIDTH);
    // Never goes below SIDEBAR_MIN_WIDTH even on very narrow viewports
    expect(clampSidebarWidth(400, 500)).toBe(SIDEBAR_MIN_WIDTH);
  });

  it("computes inspector bounds preserving center detail floor and 72% cap", () => {
    const wide = computeInspectorBounds(1400);
    expect(wide.min).toBe(INSPECTOR_MIN_WIDTH);
    expect(wide.max).toBe(Math.floor(1400 * 0.72)); // 1008 < 1400 - 360 = 1040
    expect(wide.fallback).toBe(Math.round(1400 * 0.46));

    const medium = computeInspectorBounds(900);
    expect(medium.min).toBe(INSPECTOR_MIN_WIDTH);
    expect(medium.max).toBe(900 - DETAIL_MIN_WIDTH); // 540 < 900 * 0.72 = 648
    expect(clampInspectorWidth(700, 900)).toBe(540);
    expect(clampInspectorWidth(200, 900)).toBe(INSPECTOR_MIN_WIDTH);
    expect(clampInspectorWidth(null, 900)).toBe(medium.fallback);
  });

  it("sanitizes stored preferences safely", () => {
    expect(sanitizeStoredSidebarWidth(undefined)).toBe(SIDEBAR_DEFAULT_WIDTH);
    expect(sanitizeStoredSidebarWidth("bad")).toBe(SIDEBAR_DEFAULT_WIDTH);
    expect(sanitizeStoredSidebarWidth(999)).toBe(SIDEBAR_MAX_WIDTH);
    expect(sanitizeStoredSidebarWidth(100)).toBe(SIDEBAR_MIN_WIDTH);

    expect(sanitizeStoredInspectorWidth(null)).toBeNull();
    expect(sanitizeStoredInspectorWidth(undefined)).toBeNull();
    expect(sanitizeStoredInspectorWidth("bad")).toBeNull();
    expect(sanitizeStoredInspectorWidth(150)).toBe(INSPECTOR_MIN_WIDTH);
    expect(sanitizeStoredInspectorWidth(540.4)).toBe(540);
  });
});
