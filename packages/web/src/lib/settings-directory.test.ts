import { createSyncTranslator } from "@vael/i18n/sync";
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

  it("supports bilingual search when localized to zh-CN", () => {
    const { t } = createSyncTranslator("zh-CN");

    expect(searchSettings("钉钉", t)[0]?.entry.tab).toBe("bots");
    expect(searchSettings("DingTalk", t)[0]?.entry.title).toBe("机器人与聊天渠道");

    const zhLanguage = searchSettings("语言", t);
    expect(zhLanguage[0]?.entry.id).toBe("appearance-language");
    expect(zhLanguage[0]?.entry.title).toBe("界面语言");

    // Canonical English keywords still match in zh-CN mode
    const enLanguage = searchSettings("language", t);
    expect(enLanguage[0]?.entry.id).toBe("appearance-language");
    expect(enLanguage[0]?.entry.title).toBe("界面语言");

    const zhProxy = searchSettings("代理", t);
    expect(zhProxy.some((m) => m.entry.id === "fleet-nodes")).toBe(true);

    const enTls = searchSettings("tls", t);
    expect(enTls[0]?.entry.id).toBe("system-tls");

    const zhDownload = searchSettings("下载", t);
    expect(zhDownload.some((m) => m.entry.id === "workspace-file-download-size")).toBe(true);

    const enDownload = searchSettings("download", t);
    expect(enDownload.some((m) => m.entry.id === "workspace-file-download-size")).toBe(true);
  });
});
