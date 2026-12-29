import { describe, expect, it } from "vitest";
import {
  GlobalSettingsPatchSchema,
  GlobalSettingsSchema,
  mergeGlobalSettingsForStorage,
  parseGlobalSettingsLenient,
} from "./index.js";

describe("GlobalSettings lenient parsing & forward-compatible storage merge", () => {
  it("falls back only invalid fields while preserving all valid fields and future unknown keys", () => {
    const raw = {
      defaultLeadAgentId: "claude-code",
      defaultLeadModel: "claude-opus-4-6",
      defaultMountMode: "worktree",
      defaultBaseStrategy: "remote_default",
      fetchRemoteOnMount: false,
      autoResumeInterruptedRuns: true,
      counselEnabled: true,
      maxAttachmentSizeMb: 250,
      maxAttachmentsPerTurn: 999999, // invalid (exceeds max)
      delegationPolicy: "legacy_removed_policy", // invalid enum value
      utilityModel: {
        mode: "custom",
        nodeId: "node_1",
        agentId: "codex",
        model: 12345, // invalid nested subfield
      },
      uiPreferences: {
        locale: "zh-CN",
        theme: "invalid_theme", // invalid nested subfield
        palette: {
          id: "jade",
          custom: { hue: 162, harmony: "analogous", chroma: "balanced", tint: "subtle" },
        },
        sendShortcut: "enter",
        futureUiToggle: true, // unknown future uiPreferences key
      },
      futureGlobalFlag: { enabled: true, version: 2 }, // unknown future top-level key
    };

    const parsed = parseGlobalSettingsLenient(raw);

    // Valid fields are preserved verbatim
    expect(parsed.settings.defaultLeadAgentId).toBe("claude-code");
    expect(parsed.settings.defaultLeadModel).toBe("claude-opus-4-6");
    expect(parsed.settings.defaultMountMode).toBe("worktree");
    expect(parsed.settings.defaultBaseStrategy).toBe("remote_default");
    expect(parsed.settings.fetchRemoteOnMount).toBe(false);
    expect(parsed.settings.autoResumeInterruptedRuns).toBe(true);
    expect(parsed.settings.counselEnabled).toBe(true);
    expect(parsed.settings.maxAttachmentSizeMb).toBe(250);

    // Only invalid fields fall back to schema defaults
    const defaults = GlobalSettingsSchema.parse({});
    expect(parsed.settings.maxAttachmentsPerTurn).toBe(defaults.maxAttachmentsPerTurn);
    expect(parsed.settings.delegationPolicy).toBe(defaults.delegationPolicy);

    // Nested utilityModel preserves valid subfields and resets only invalid model
    expect(parsed.settings.utilityModel).toEqual({
      mode: "custom",
      nodeId: "node_1",
      agentId: "codex",
      model: null,
    });

    // Nested uiPreferences preserves valid subfields and drops only invalid theme
    expect(parsed.settings.uiPreferences).toEqual({
      locale: "zh-CN",
      palette: {
        id: "jade",
        custom: { hue: 162, harmony: "analogous", chroma: "balanced", tint: "subtle" },
      },
      sendShortcut: "enter",
    });

    expect(parsed.invalidFields).toEqual(
      expect.arrayContaining([
        "maxAttachmentsPerTurn",
        "delegationPolicy",
        "utilityModel.model",
        "uiPreferences.theme",
      ]),
    );
    expect(parsed.unknownFields).toEqual({
      futureGlobalFlag: { enabled: true, version: 2 },
    });
    expect(parsed.unknownUiPreferencesFields).toEqual({
      futureUiToggle: true,
    });
  });

  it("handles non-object / corrupt root gracefully", () => {
    const parsed = parseGlobalSettingsLenient("corrupted");
    expect(parsed.settings).toEqual(GlobalSettingsSchema.parse({}));
    expect(parsed.invalidFields).toEqual(["<root>"]);
  });

  it("deep-merges utilityModel and uiPreferences while preserving unknown keys on write", () => {
    const existingRaw = {
      defaultMountMode: "worktree",
      utilityModel: {
        mode: "custom",
        nodeId: "node_mac",
        agentId: "claude-code",
        model: "claude-haiku-4-5",
      },
      uiPreferences: {
        locale: "zh-CN",
        theme: "dark",
        futureUiKey: "keep-me",
      },
      futureTopLevelKey: 42,
    };

    // Partial patch switches utilityModel.mode to "off" and updates only uiPreferences.sendShortcut
    const patch = GlobalSettingsPatchSchema.parse({
      utilityModel: { mode: "off" },
      uiPreferences: { sendShortcut: "enter" },
    });

    const result = mergeGlobalSettingsForStorage(existingRaw, patch);

    expect(result.settings.defaultMountMode).toBe("worktree");
    expect(result.settings.utilityModel).toEqual({
      mode: "off",
      nodeId: "node_mac",
      agentId: "claude-code",
      model: "claude-haiku-4-5",
    });
    expect(result.settings.uiPreferences).toEqual({
      locale: "zh-CN",
      theme: "dark",
      sendShortcut: "enter",
    });

    // Storage payload retains unknown forward-compat keys at both top level and uiPreferences
    expect(result.storagePayload.futureTopLevelKey).toBe(42);
    expect((result.storagePayload.uiPreferences as Record<string, unknown>).futureUiKey).toBe(
      "keep-me",
    );
  });
});
