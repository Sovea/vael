import { describe, expect, it } from "vitest";
import { formatCompactRelativeTime } from "./sidebar-time.js";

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
