import { LOCALE_STORAGE_KEY, PSEUDO_LOCALE } from "@vael/i18n";
import { describe, expect, it } from "vitest";
import { PALETTE_STORAGE_KEY } from "./palette.js";
import { THEME_STORAGE_KEY } from "./theme.js";
import {
  extractSyncedUiPreferencePatch,
  readExplicitLocalSyncedPreferences,
  reconcileHubUiPreferences,
  UI_PREFS_STORAGE_KEY,
} from "./ui-preferences-sync.js";

function createMemoryStorage(initial: Record<string, string> = {}): Storage {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

describe("ui-preferences-sync", () => {
  it("reads only explicitly stored synced preferences and excludes device-local viewport keys", () => {
    const empty = readExplicitLocalSyncedPreferences(createMemoryStorage());
    expect(empty).toEqual({});

    const storage = createMemoryStorage({
      [LOCALE_STORAGE_KEY]: "zh-CN",
      [THEME_STORAGE_KEY]: "dark",
      [PALETTE_STORAGE_KEY]: JSON.stringify({
        id: "jade",
        custom: { hue: 162, harmony: "analogous", chroma: "balanced", tint: "subtle" },
      }),
      [UI_PREFS_STORAGE_KEY]: JSON.stringify({
        sendShortcut: "enter",
        diffDefaultExpand: "expanded",
        diffDefaultStyle: "split",
        sidebarGroupBy: "repo",
        terminalDock: "bottom",
        // Strictly device-local viewport fields must be excluded
        sidebarCollapsed: true,
        sidebarWidth: 320,
        inspectorWidth: 520,
        terminalBottomHeight: 300,
      }),
    });

    const explicit = readExplicitLocalSyncedPreferences(storage);
    expect(explicit).toEqual({
      locale: "zh-CN",
      theme: "dark",
      palette: {
        id: "jade",
        custom: { hue: 162, harmony: "analogous", chroma: "balanced", tint: "subtle" },
      },
      sendShortcut: "enter",
      diffDefaultExpand: "expanded",
      diffDefaultStyle: "split",
      sidebarGroupBy: "repo",
      terminalDock: "bottom",
    });
    expect("sidebarWidth" in explicit).toBe(false);
    expect("sidebarCollapsed" in explicit).toBe(false);
  });

  it("ignores PSEUDO_LOCALE when reading explicit localStorage preferences", () => {
    const storage = createMemoryStorage({
      [LOCALE_STORAGE_KEY]: PSEUDO_LOCALE,
    });
    expect(readExplicitLocalSyncedPreferences(storage)).toEqual({});
  });

  it("backfills existing localStorage preferences to Hub on first upgrade without wiping them", () => {
    const localExplicit = {
      locale: "zh-CN",
      theme: "dark" as const,
      sendShortcut: "enter" as const,
    };

    const reconciled = reconcileHubUiPreferences({}, localExplicit);
    expect(reconciled.toApply).toEqual({});
    expect(reconciled.backfillPatch).toEqual({
      locale: "zh-CN",
      theme: "dark",
      sendShortcut: "enter",
    });
  });

  it("applies Hub preferences on a fresh browser or after origin/cache clear", () => {
    const hubPrefs = {
      locale: "zh-CN",
      theme: "light" as const,
      palette: {
        id: "atelier" as const,
        custom: {
          hue: 268,
          harmony: "warm-gold" as const,
          chroma: "balanced" as const,
          tint: "subtle" as const,
        },
      },
      sendShortcut: "enter" as const,
      diffDefaultExpand: "collapsed" as const,
      diffDefaultStyle: "split" as const,
      sidebarGroupBy: "machine" as const,
      terminalDock: "bottom" as const,
    };

    const reconciled = reconcileHubUiPreferences(hubPrefs, {});
    expect(reconciled.backfillPatch).toBeNull();
    expect(reconciled.toApply).toEqual({
      locale: "zh-CN",
      theme: "light",
      palette: hubPrefs.palette,
      uiPatch: {
        sendShortcut: "enter",
        diffDefaultExpand: "collapsed",
        diffDefaultStyle: "split",
        sidebarGroupBy: "machine",
        terminalDock: "bottom",
      },
    });
  });

  it("reconciles per-key: Hub wins where defined, local backfills only keys missing on Hub, and respects URL/pending overrides", () => {
    const reconciled = reconcileHubUiPreferences(
      { locale: "en", theme: "dark" },
      { locale: "zh-CN", theme: "light", sendShortcut: "enter" },
      {
        hasUrlLocaleOverride: true,
        pendingKeys: new Set(["theme"]),
      },
    );

    // locale skipped due to URL override, theme skipped due to pending local write, sendShortcut backfilled
    expect(reconciled.toApply).toEqual({});
    expect(reconciled.backfillPatch).toEqual({ sendShortcut: "enter" });
  });

  it("extracts only synced keys from UiPreferences patches and returns null for viewport-only changes", () => {
    expect(
      extractSyncedUiPreferencePatch({
        sidebarWidth: 300,
        sidebarCollapsed: true,
        inspectorWidth: 480,
        terminalBottomHeight: 280,
      }),
    ).toBeNull();

    expect(
      extractSyncedUiPreferencePatch({
        sidebarWidth: 300,
        sendShortcut: "enter",
        diffDefaultStyle: "split",
      }),
    ).toEqual({
      sendShortcut: "enter",
      diffDefaultStyle: "split",
    });
  });
});
