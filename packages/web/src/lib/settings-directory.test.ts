import { describe, expect, it } from "vitest";
import {
  normalizeSettingsTab,
  SETTINGS_DIRECTORY,
  SETTINGS_NAV_BY_ID,
  SETTINGS_NAV_ITEMS,
  searchSettings,
} from "./settings-directory.js";

describe("settings-directory", () => {
  it("normalizes canonical and legacy settings tab values", () => {
    expect(normalizeSettingsTab("providers")).toBe("providers");
    expect(normalizeSettingsTab("appearance")).toBe("appearance");
    expect(normalizeSettingsTab("interface")).toBe("interface");
    expect(normalizeSettingsTab("workspace")).toBe("workspace");
    expect(normalizeSettingsTab("system")).toBe("system");
    expect(normalizeSettingsTab("backup")).toBe("backup");
    expect(normalizeSettingsTab("general")).toBe("system");
    expect(normalizeSettingsTab("preferences")).toBe("appearance");
    expect(normalizeSettingsTab("unknown")).toBeNull();
    expect(normalizeSettingsTab(null)).toBeNull();
  });

  it("maps every directory entry to a valid nav item and unique id", () => {
    const seen = new Set<string>();
    for (const entry of SETTINGS_DIRECTORY) {
      expect(seen.has(entry.id)).toBe(false);
      seen.add(entry.id);
      expect(SETTINGS_NAV_BY_ID[entry.tab]).toBeDefined();
    }
    expect(SETTINGS_NAV_ITEMS.length).toBe(10);
    expect(normalizeSettingsTab("bots")).toBe("bots");
    expect(searchSettings("DingTalk")[0]?.entry.tab).toBe("bots");
  });

  it("ranks exact and keyword matches cleanly", () => {
    const tlsMatches = searchSettings("tls");
    expect(tlsMatches[0]?.entry.id).toBe("system-tls");

    const diffMatches = searchSettings("diff");
    expect(diffMatches.map((m) => m.entry.id)).toEqual(
      expect.arrayContaining(["interface-diff-expand", "interface-diff-layout"]),
    );

    const worktreeMatches = searchSettings("worktree branch");
    expect(worktreeMatches.length).toBeGreaterThan(0);
    expect(worktreeMatches[0]?.entry.tab).toBe("workspace");

    expect(searchSettings("   ")).toEqual([]);
    expect(searchSettings("zzzz-nonexistent")).toEqual([]);
  });
});
