import { describe, expect, it } from "vitest";
import { formatCompactElapsedDuration, formatCompactRelativeTime } from "./sidebar-time.js";

describe("formatCompactRelativeTime", () => {
  const now = 1_750_000_000_000;

  it("formats recent and future timestamps as now", () => {
    expect(formatCompactRelativeTime(now, now)).toBe("now");
    expect(formatCompactRelativeTime(now - 30_000, now)).toBe("now");
    expect(formatCompactRelativeTime(now + 10_000, now)).toBe("now");
  });

  it("formats minutes, hours, days, weeks, months, and years compactly", () => {
    expect(formatCompactRelativeTime(now - 45_000, now)).toBe("1m");
    expect(formatCompactRelativeTime(now - 5 * 60_000, now)).toBe("5m");
    expect(formatCompactRelativeTime(now - 3 * 3600_000, now)).toBe("3h");
    expect(formatCompactRelativeTime(now - 4 * 86_400_000, now)).toBe("4d");
    expect(formatCompactRelativeTime(now - 21 * 86_400_000, now)).toBe("3w");
    expect(formatCompactRelativeTime(now - 90 * 86_400_000, now)).toBe("3mo");
    expect(formatCompactRelativeTime(now - 400 * 86_400_000, now)).toBe("1y");
  });

  it("handles invalid timestamps safely", () => {
    expect(formatCompactRelativeTime(0, now)).toBe("");
    expect(formatCompactRelativeTime(Number.NaN, now)).toBe("");
  });
});

describe("formatCompactElapsedDuration", () => {
  const now = 1_750_000_000_000;

  it("formats live durations with tabular seconds, minutes, and hours", () => {
    expect(formatCompactElapsedDuration(now, now)).toBe("0s");
    expect(formatCompactElapsedDuration(now - 14_000, now)).toBe("14s");
    expect(formatCompactElapsedDuration(now - 128_000, now)).toBe("2m 08s");
    expect(formatCompactElapsedDuration(now - (3600 + 5 * 60) * 1000, now)).toBe("1h 05m");
  });

  it("clamps future timestamps to 0s and handles invalid inputs", () => {
    expect(formatCompactElapsedDuration(now + 5_000, now)).toBe("0s");
    expect(formatCompactElapsedDuration(0, now)).toBe("");
    expect(formatCompactElapsedDuration(Number.NaN, now)).toBe("");
  });
});
