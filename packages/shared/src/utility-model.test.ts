import { describe, expect, it } from "vitest";
import type { AgentConfigOption, OrchestratorReadyAgent } from "./domain.js";
import {
  pickLowestReasoningOptions,
  rankUtilityModelCandidates,
  selectUtilityModelCandidate,
  utilityModelSpeedTier,
} from "./utility-model.js";

function makeReadyAgent(overrides: Partial<OrchestratorReadyAgent>): OrchestratorReadyAgent {
  return {
    nodeId: "node_local",
    nodeName: "local",
    nodeTags: ["linux", "local"],
    agentId: "claude-acp",
    name: "Claude",
    defaultModel: "claude-sonnet-4-6",
    models: ["claude-opus-4-6", "claude-sonnet-4-6"],
    permissionMode: "auto_edits",
    status: "ready",
    configOptions: [],
    ...overrides,
  };
}

describe("utilityModelSpeedTier", () => {
  it("ranks ultra-fast, fast, balanced, and heavy models in expected tiers", () => {
    expect(utilityModelSpeedTier("gemini-2.5-flash-lite")).toBe(0);
    expect(utilityModelSpeedTier("claude-haiku-4-5")).toBe(0);
    expect(utilityModelSpeedTier("gpt-5-nano")).toBe(0);
    expect(utilityModelSpeedTier("gpt-4.1-mini")).toBe(1);
    expect(utilityModelSpeedTier("gemini-2.5-flash")).toBe(1);
    expect(utilityModelSpeedTier("gemini-2.5-pro")).toBe(2);
    expect(utilityModelSpeedTier("gemini-4-neon")).toBe(2);
    expect(utilityModelSpeedTier("claude-sonnet-4-6")).toBe(2);
    expect(utilityModelSpeedTier("default")).toBe(2);
    expect(utilityModelSpeedTier("claude-opus-4-6")).toBe(3);
    expect(utilityModelSpeedTier("gpt-5.3-codex")).toBe(3);
  });
});

describe("selectUtilityModelCandidate", () => {
  it("returns null when mode is off", () => {
    const res = selectUtilityModelCandidate([makeReadyAgent({})], {
      mode: "off",
      nodeId: null,
      agentId: null,
      model: null,
    });
    expect(res).toBeNull();
  });

  it("picks the fastest ready model across all online nodes in auto mode", () => {
    const agents: OrchestratorReadyAgent[] = [
      makeReadyAgent({
        nodeId: "node_local",
        agentId: "claude-acp",
        defaultModel: "claude-opus-4-6",
        models: ["claude-opus-4-6", "claude-sonnet-4-6"],
      }),
      makeReadyAgent({
        nodeId: "node_remote",
        nodeName: "remote",
        agentId: "gemini",
        name: "Gemini",
        defaultModel: "gemini-2.5-pro",
        models: ["gemini-2.5-pro", "gemini-2.5-flash-lite"],
      }),
    ];

    const res = selectUtilityModelCandidate(
      agents,
      { mode: "auto", nodeId: null, agentId: null, model: null },
      "node_local",
    );
    expect(res).toMatchObject({
      nodeId: "node_remote",
      agentId: "gemini",
      model: "gemini-2.5-flash-lite",
    });
  });

  it("prefers preferredNodeId when equal speed tiers exist across nodes", () => {
    const agents: OrchestratorReadyAgent[] = [
      makeReadyAgent({
        nodeId: "node_a",
        agentId: "claude-acp",
        models: ["claude-haiku-4-5"],
      }),
      makeReadyAgent({
        nodeId: "node_b",
        agentId: "claude-acp",
        models: ["claude-haiku-4-5"],
      }),
    ];

    const res = selectUtilityModelCandidate(
      agents,
      { mode: "auto", nodeId: null, agentId: null, model: null },
      "node_b",
    );
    expect(res?.nodeId).toBe("node_b");
  });

  it("skips unhealthy agents and honors custom node/agent/model configuration", () => {
    const agents: OrchestratorReadyAgent[] = [
      makeReadyAgent({
        nodeId: "node_local",
        agentId: "broken-agent",
        models: ["gemini-2.5-flash-lite"],
        status: "error",
      }),
      makeReadyAgent({
        nodeId: "node_local",
        agentId: "codex-acp",
        defaultModel: "gpt-5.3-codex",
        models: ["gpt-5.3-codex", "gpt-5-mini"],
        status: "ready",
      }),
    ];

    const autoRes = selectUtilityModelCandidate(agents, {
      mode: "auto",
      nodeId: null,
      agentId: null,
      model: null,
    });
    expect(autoRes?.agentId).toBe("codex-acp");
    expect(autoRes?.model).toBe("gpt-5-mini");

    const customRes = selectUtilityModelCandidate(agents, {
      mode: "custom",
      nodeId: "node_local",
      agentId: "codex-acp",
      model: "gpt-5.3-codex",
    });
    expect(customRes).toMatchObject({
      nodeId: "node_local",
      agentId: "codex-acp",
      model: "gpt-5.3-codex",
    });
  });

  it("ranks one fastest model per provider and recognizes fast model descriptions from ACP options", () => {
    const agents: OrchestratorReadyAgent[] = [
      makeReadyAgent({
        nodeId: "node_local",
        agentId: "claude-acp",
        defaultModel: "opus",
        models: ["opus", "claude-haiku-4-5", "haiku"],
      }),
      makeReadyAgent({
        nodeId: "node_local",
        agentId: "codex-acp",
        defaultModel: "gpt-6.3-astra",
        models: ["gpt-6.3-astra", "gpt-6-luna"],
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            currentValue: "gpt-6.3-astra",
            options: [
              {
                value: "gpt-6.3-astra",
                name: "6.3 Astra",
                description: "Most capable model for complex coding.",
              },
              {
                value: "gpt-6-luna",
                name: "6 Luna",
                description: "Fast and affordable model for easier tasks.",
              },
            ],
          },
        ],
      }),
      makeReadyAgent({
        nodeId: "node_local",
        agentId: "antigravity-acp",
        defaultModel: "gemini-4-neon",
        models: ["gemini-4-neon"],
      }),
    ];

    const ranked = rankUtilityModelCandidates(
      agents,
      { mode: "auto", nodeId: null, agentId: null, model: null },
      "node_local",
    );
    expect(ranked.map((c) => `${c.agentId}:${c.model}`)).toEqual([
      "claude-acp:claude-haiku-4-5",
      "codex-acp:gpt-6-luna",
      "antigravity-acp:gemini-4-neon",
    ]);

    // When preferredAgentId is specified and has a non-heavy model, prefer reusing that provider
    // family over cold-spawning an unrelated agent CLI, while preserving failover order.
    const rankedWithAffinity = rankUtilityModelCandidates(
      agents,
      { mode: "auto", nodeId: null, agentId: null, model: null },
      "node_local",
      "antigravity-acp",
    );
    expect(rankedWithAffinity.map((c) => `${c.agentId}:${c.model}`)).toEqual([
      "antigravity-acp:gemini-4-neon",
      "claude-acp:claude-haiku-4-5",
      "codex-acp:gpt-6-luna",
    ]);
  });
});

describe("pickLowestReasoningOptions", () => {
  it("selects the lowest reasoning choice for thinking/effort options only", () => {
    const options: AgentConfigOption[] = [
      {
        id: "mode",
        name: "Mode",
        category: "mode",
        currentValue: "default",
        options: [
          { value: "default", name: "Default" },
          { value: "plan", name: "Plan" },
        ],
      },
      {
        id: "thought_level",
        name: "Reasoning",
        category: "thought_level",
        currentValue: "high",
        options: [
          { value: "high", name: "High" },
          { value: "medium", name: "Medium" },
          { value: "low", name: "Low" },
        ],
      },
      {
        id: "reasoning_effort",
        name: "Effort",
        category: "reasoning_effort",
        currentValue: "high",
        options: [
          { value: "minimal", name: "Minimal" },
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
        ],
      },
    ];

    expect(pickLowestReasoningOptions(options)).toEqual({
      thought_level: "low",
      reasoning_effort: "minimal",
    });
  });
});
