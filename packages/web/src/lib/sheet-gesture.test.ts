import { describe, expect, it } from "vitest";
import {
  computeSheetTranslateY,
  computeVerticalVelocity,
  projectSheetOffset,
  rubberbandOvershoot,
  shouldDismissSheet,
} from "./sheet-gesture.js";

describe("sheet-gesture physics helpers", () => {
  it("tracks downward drags 1:1 and rubber-bands upward drags", () => {
    expect(computeSheetTranslateY(0, 400)).toBe(0);
    expect(computeSheetTranslateY(96, 400)).toBe(96);

    const upward = computeSheetTranslateY(-100, 400);
    expect(upward).toBeLessThan(0);
    expect(Math.abs(upward)).toBeLessThan(40);
    expect(rubberbandOvershoot(0, 400)).toBe(0);
  });

  it("computes vertical release velocity from recent pointer samples", () => {
    expect(computeVerticalVelocity([])).toBe(0);
    expect(computeVerticalVelocity([{ y: 100, t: 0 }])).toBe(0);

    const v = computeVerticalVelocity([
      { y: 100, t: 0 },
      { y: 120, t: 25 },
      { y: 160, t: 50 },
    ]);
    // 60px over 50ms = 1200 px/s
    expect(v).toBeCloseTo(1200, 1);
  });

  it("dismisses on fast downward flick or sufficient drag, and snaps back on upward reversal", () => {
    // Fast downward flick from modest drag
    expect(
      shouldDismissSheet({
        offsetY: 36,
        velocityPxPerSec: 900,
        sheetHeight: 420,
      }),
    ).toBe(true);

    // Slow drag past 34% threshold
    expect(
      shouldDismissSheet({
        offsetY: 160,
        velocityPxPerSec: 20,
        sheetHeight: 400,
      }),
    ).toBe(true);

    // Small gentle drag with zero velocity -> snap back
    expect(
      shouldDismissSheet({
        offsetY: 40,
        velocityPxPerSec: 0,
        sheetHeight: 400,
      }),
    ).toBe(false);

    // Dragged far down, then flicked back upward -> cancel dismiss
    expect(
      shouldDismissSheet({
        offsetY: 180,
        velocityPxPerSec: -420,
        sheetHeight: 400,
      }),
    ).toBe(false);

    expect(projectSheetOffset(40, 500)).toBeGreaterThan(40);
  });
});
