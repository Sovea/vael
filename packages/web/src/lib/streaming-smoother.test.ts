import { describe, expect, it } from "vitest";
import { computeNextRevealLength } from "./streaming-smoother.js";

describe("computeNextRevealLength", () => {
  it("returns targetLen immediately when already caught up", () => {
    expect(computeNextRevealLength(20, 20, 16, "a".repeat(20))).toBe(20);
    expect(computeNextRevealLength(25, 20, 16, "a".repeat(20))).toBe(20);
  });

  it("advances smoothly at low backlog and accelerates at high backlog", () => {
    const lowTarget = "a".repeat(30);
    const highTarget = "a".repeat(300);
    const lowStep = computeNextRevealLength(0, lowTarget.length, 16, lowTarget);
    const highStep = computeNextRevealLength(0, highTarget.length, 16, highTarget);
    expect(lowStep).toBeGreaterThanOrEqual(1);
    expect(lowStep).toBeLessThan(lowTarget.length);
    expect(highStep).toBeGreaterThan(lowStep);
  });

  it("snaps immediately on very large backlogs (e.g. background tab wakeup)", () => {
    const huge = "a".repeat(1500);
    expect(computeNextRevealLength(0, huge.length, 16, huge)).toBe(1500);
  });

  it("never splits UTF-16 surrogate pairs (emoji)", () => {
    // "Hi 🚀 ok": emoji starts at index 3 (high surrogate at 3, low surrogate at 4)
    const text = "Hi 🚀 ok";
    const next = computeNextRevealLength(2, text.length, 16, text);
    expect(next).not.toBe(4);
    expect(text.slice(0, next)).not.toMatch(/[\uD800-\uDBFF]$/);
  });
});
