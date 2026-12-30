import { describe, expect, it } from "vitest";
import { isCliDirectEntry } from "../src/bin.js";

describe("isCliDirectEntry", () => {
  it("matches Windows backslash paths for global npm/pnpm installs and direct bundles", () => {
    expect(
      isCliDirectEntry(
        "C:\\Users\\alice\\AppData\\Local\\pnpm\\global\\5\\node_modules\\@scope\\auren\\bin\\auren.js",
        "auren",
        null,
      ),
    ).toBe(true);
    expect(
      isCliDirectEntry(
        "C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\@sovea\\vael\\bin\\vael.js",
        "vael",
        null,
      ),
    ).toBe(true);
    expect(isCliDirectEntry("C:\\repo\\packages\\cli\\dist\\bin.js", "vael", null)).toBe(true);
    expect(isCliDirectEntry("C:\\repo\\packages\\cli\\src\\bin.ts", "vael", null)).toBe(true);
    expect(isCliDirectEntry("C:\\repo\\dist-pkg\\dist\\cli.js", "vael", null)).toBe(true);
    expect(isCliDirectEntry("bin\\auren.js", "auren", null)).toBe(true);
    expect(isCliDirectEntry("C:\\USERS\\ALICE\\BIN\\AUREN.JS", "auren", null)).toBe(true);
  });

  it("matches POSIX global symlinks, pnpm shims, and relative entrypoints", () => {
    expect(isCliDirectEntry("/usr/local/bin/vael", "vael", null)).toBe(true);
    expect(isCliDirectEntry("/opt/homebrew/bin/auren", "auren", null)).toBe(true);
    expect(isCliDirectEntry("/home/user/.local/share/pnpm/vael", "vael", null)).toBe(true);
    expect(isCliDirectEntry("/repo/packages/cli/src/bin.ts", "vael", null)).toBe(true);
    expect(isCliDirectEntry("/repo/packages/cli/dist/bin.js", "vael", null)).toBe(true);
    expect(isCliDirectEntry("/repo/dist-pkg/dist/cli.js", "vael", null)).toBe(true);
    expect(isCliDirectEntry("bin/auren.js", "auren", null)).toBe(true);
    expect(isCliDirectEntry("cli.js", "vael", null)).toBe(true);
  });

  it("resolves renamed symlinks via realpath fallback", () => {
    expect(
      isCliDirectEntry(
        "/usr/local/bin/custom-alias",
        "auren",
        () => "/usr/local/lib/node_modules/@scope/auren/bin/auren.js",
      ),
    ).toBe(true);
    expect(
      isCliDirectEntry(
        "C:\\tools\\custom-alias.js",
        "auren",
        () =>
          "C:\\Users\\alice\\AppData\\Local\\pnpm\\global\\5\\node_modules\\@scope\\auren\\bin\\auren.js",
      ),
    ).toBe(true);
  });

  it("rejects test runners, non-CLI scripts, and sibling binaries", () => {
    expect(isCliDirectEntry(undefined, "vael", null)).toBe(false);
    expect(isCliDirectEntry("", "vael", null)).toBe(false);
    expect(isCliDirectEntry("/repo/node_modules/vitest/dist/workers/forks.js", "vael", null)).toBe(
      false,
    );
    expect(
      isCliDirectEntry("C:\\repo\\node_modules\\vitest\\dist\\workers\\forks.js", "vael", null),
    ).toBe(false);
    expect(isCliDirectEntry("/repo/packages/cli/test/cli-i18n.test.ts", "vael", null)).toBe(false);
    expect(isCliDirectEntry("/home/user/vael/scripts/other.js", "vael", null)).toBe(false);
    expect(isCliDirectEntry("/usr/local/bin/vael-node", "vael", null)).toBe(false);
    expect(isCliDirectEntry("C:\\Users\\alice\\bin\\auren-node.js", "auren", null)).toBe(false);
  });
});
