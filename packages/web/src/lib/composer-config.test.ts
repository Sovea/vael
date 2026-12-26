import type { AgentCatalogEntry } from "@vael/shared";
import { describe, expect, it } from "vitest";
import {
  loadStickySelection,
  resolveComposerConfig,
  STICKY_PROVIDER_KEY,
  saveStickySelection,
} from "./composer-config.js";
import { EMPTY_COMPOSER_CONFIG_OVERRIDE } from "./composer-drafts.js";

function makeProvider(overrides: Partial<AgentCatalogEntry> = {}): AgentCatalogEntry {
  return {
    id: "antigravity-acp",
    name: "Google Antigravity",
    version: "1.0.0",
    source: "builtin",
    description: "",
    distributionKinds: ["npx"],
    installed: true,
    configured: true,
    enabled: true,
    permissionMode: "full_auto",
    defaultModel: "gemini-4-neon",
    models: ["gemini-4-neon", "gemini-4-carbon"],
    customModels: [],
    configOptions: [
      {
        id: "thought_level",
        name: "Thinking Level",
        category: "thought_level",
        description: null,
        currentValue: "high",
        options: [
          { value: "low", name: "Low", description: null, group: null },
          { value: "high", name: "High", description: null, group: null },
          { value: "xhigh", name: "Extra", description: null, group: null },
        ],
      },
      {
        id: "mode",
        name: "Mode",
        category: "mode",
        description: null,
        currentValue: "default",
        options: [
          { value: "default", name: "Default", description: null, group: null },
          { value: "accept-edits", name: "Accept edits", description: null, group: null },
          { value: "plan", name: "Plan", description: null, group: null },
        ],
      },
    ],
    commands: [],
    defaultOptions: { thought_level: "high" },
    authMethods: [],
    supportsLogout: false,
    lastProbeStatus: "ready",
    lastProbeError: null,
    lastProbedAt: null,
    commandOverride: null,
    argsOverride: null,
    envKeys: [],
    ...overrides,
  };
}

function makeMemoryStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    map,
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

describe("composer-config", () => {
  it("strips legacy permissionMode from localStorage on load and never writes it back", () => {
    const storage = makeMemoryStorage({
      [STICKY_PROVIDER_KEY]: JSON.stringify({
        agentId: "antigravity-acp",
        model: "gemini-4-neon",
        permissionMode: "ask",
        options: { thought_level: "high" },
      }),
    });

    const loaded = loadStickySelection(storage);
    expect(loaded).toEqual({
      agentId: "antigravity-acp",
      model: "gemini-4-neon",
      options: { thought_level: "high" },
    });

    const rewritten = JSON.parse(storage.getItem(STICKY_PROVIDER_KEY) ?? "{}");
    expect("permissionMode" in rewritten).toBe(false);

    saveStickySelection(
      { agentId: "antigravity-acp", model: "gemini-4-carbon", options: { thought_level: "xhigh" } },
      storage,
    );
    const saved = JSON.parse(storage.getItem(STICKY_PROVIDER_KEY) ?? "{}");
    expect("permissionMode" in saved).toBe(false);
    expect(saved.model).toBe("gemini-4-carbon");
  });

  it("uses Provider Settings permissionMode directly for new tasks without localStorage override", () => {
    const provider = makeProvider({ permissionMode: "full_auto" });
    const sticky = {
      agentId: "antigravity-acp",
      model: "gemini-4-neon",
      options: { thought_level: "high" },
    };

    const draftFullAuto = resolveComposerConfig({
      enabledProviders: [provider],
      defaultLeadAgentId: "antigravity-acp",
      sticky,
      override: EMPTY_COMPOSER_CONFIG_OVERRIDE,
    });
    expect(draftFullAuto.permissionMode).toBe("full_auto");

    // Updating provider default in Settings immediately updates new task drafts.
    const updatedProvider = makeProvider({ permissionMode: "auto_edits" });
    const draftAutoEdits = resolveComposerConfig({
      enabledProviders: [updatedProvider],
      defaultLeadAgentId: "antigravity-acp",
      sticky,
      override: EMPTY_COMPOSER_CONFIG_OVERRIDE,
    });
    expect(draftAutoEdits.permissionMode).toBe("auto_edits");
  });

  it("preserves explicit per-task overrides across background snapshot and provider refreshes", () => {
    const provider1 = makeProvider({ permissionMode: "full_auto" });
    const override = {
      permissionMode: "full_auto" as const,
      providerOptions: { thought_level: "xhigh", mode: "accept-edits" },
    };

    const beforeRefresh = resolveComposerConfig({
      enabledProviders: [provider1],
      defaultLeadAgentId: "antigravity-acp",
      sticky: null,
      initialAgentId: "antigravity-acp",
      initialModel: "gemini-4-neon",
      initialPermissionMode: "ask",
      initialProviderOptions: { thought_level: "high", mode: "default" },
      override,
    });
    expect(beforeRefresh.permissionMode).toBe("full_auto");
    expect(beforeRefresh.optionValues).toEqual({
      thought_level: "xhigh",
      mode: "accept-edits",
    });

    // Simulate WS task snapshot + agent refresh producing brand-new object/array identities.
    const provider2 = makeProvider({ permissionMode: "full_auto" });
    const afterRefresh = resolveComposerConfig({
      enabledProviders: [provider2],
      defaultLeadAgentId: "antigravity-acp",
      sticky: null,
      initialAgentId: "antigravity-acp",
      initialModel: "gemini-4-neon",
      initialPermissionMode: "ask",
      initialProviderOptions: { thought_level: "high", mode: "default" },
      override,
    });
    expect(afterRefresh.permissionMode).toBe("full_auto");
    expect(afterRefresh.optionValues).toEqual({
      thought_level: "xhigh",
      mode: "accept-edits",
    });
  });

  it("keeps readOnly orthogonal to permissionMode so exiting Read-only restores provider default", () => {
    const provider = makeProvider({ permissionMode: "full_auto" });

    // Prior turn was read-only (stored in DB as readOnly=true, permissionMode="ask").
    const continuingRo = resolveComposerConfig({
      enabledProviders: [provider],
      defaultLeadAgentId: "antigravity-acp",
      sticky: null,
      initialAgentId: "antigravity-acp",
      initialModel: "gemini-4-neon",
      initialPermissionMode: "ask",
      initialReadOnly: true,
      override: EMPTY_COMPOSER_CONFIG_OVERRIDE,
    });
    expect(continuingRo.readOnlyMode).toBe(true);
    expect(continuingRo.permissionMode).toBe("full_auto");

    // User toggles Read-only off: permissionMode cleanly returns to provider default, NOT "ask".
    const exitedRo = resolveComposerConfig({
      enabledProviders: [provider],
      defaultLeadAgentId: "antigravity-acp",
      sticky: null,
      initialAgentId: "antigravity-acp",
      initialModel: "gemini-4-neon",
      initialPermissionMode: "ask",
      initialReadOnly: true,
      override: { readOnly: false },
    });
    expect(exitedRo.readOnlyMode).toBe(false);
    expect(exitedRo.permissionMode).toBe("full_auto");
  });

  it("adopts the new provider default permissionMode when switching providers mid-session", () => {
    const ag = makeProvider({ id: "antigravity-acp", permissionMode: "ask" });
    const claude = makeProvider({
      id: "claude-acp",
      name: "Claude Agent",
      permissionMode: "full_auto",
      defaultModel: "opus",
      models: ["opus"],
    });

    const switched = resolveComposerConfig({
      enabledProviders: [ag, claude],
      defaultLeadAgentId: "antigravity-acp",
      sticky: null,
      initialAgentId: "antigravity-acp",
      initialModel: "gemini-4-neon",
      initialPermissionMode: "ask",
      override: { agentId: "claude-acp", model: "opus" },
    });

    expect(switched.selectedAgentId).toBe("claude-acp");
    expect(switched.permissionMode).toBe("full_auto");
  });
});
