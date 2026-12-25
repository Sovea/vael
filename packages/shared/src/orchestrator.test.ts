import { describe, expect, it } from "vitest";
import { evaluatePresetSchedulability, formatPresetRuntimeParts } from "./orchestrator.js";

describe("evaluatePresetSchedulability", () => {
  const readyAgents = [
    {
      nodeId: "node_mac",
      nodeName: "mac-studio",
      nodeTags: ["mac"],
      agentId: "claude-code",
    },
    {
      nodeId: "node_gpu",
      nodeName: "gpu-box",
      nodeTags: ["gpu", "linux"],
      agentId: "codex",
    },
    {
      nodeId: "node_gpu",
      nodeName: "gpu-box",
      nodeTags: ["gpu", "linux"],
      agentId: "claude-code",
    },
  ];

  it("marks disabled presets as unschedulable", () => {
    const res = evaluatePresetSchedulability(
      { id: "p1", name: "Codex RO", enabled: false, agentId: "codex", nodeTags: [] },
      readyAgents,
    );
    expect(res.schedulable).toBe(false);
    expect(res.reason).toMatch(/disabled/i);
  });

  it("matches online nodes with ready provider and required tags case-insensitively", () => {
    const res = evaluatePresetSchedulability(
      { id: "p2", name: "GPU Claude", enabled: true, agentId: "claude-code", nodeTags: ["GPU"] },
      readyAgents,
    );
    expect(res.schedulable).toBe(true);
    expect(res.matchingNodeIds).toEqual(["node_gpu"]);
    expect(res.matchingNodeNames).toEqual(["gpu-box"]);
    expect(res.reason).toBeNull();
  });

  it("returns clear tag mismatch reason when provider is ready elsewhere", () => {
    const res = evaluatePresetSchedulability(
      {
        id: "p3",
        name: "Internal Claude",
        enabled: true,
        agentId: "claude-code",
        nodeTags: ["internal-docs"],
      },
      readyAgents,
      { providerName: "Claude Code" },
    );
    expect(res.schedulable).toBe(false);
    expect(res.reason).toContain("Claude Code");
    expect(res.reason).toContain("internal-docs");
  });

  it("returns provider-not-ready reason when agent is missing from online fleet", () => {
    const res = evaluatePresetSchedulability(
      { id: "p4", name: "Gemini", enabled: true, agentId: "antigravity-acp", nodeTags: [] },
      readyAgents,
      { providerName: "Google Antigravity" },
    );
    expect(res.schedulable).toBe(false);
    expect(res.reason).toContain("Google Antigravity");
  });

  it("supports mock runtime schedulability via online node descriptors when enabled", () => {
    const ok = evaluatePresetSchedulability(
      { id: "m1", name: "Mock GPU", enabled: true, agentId: "mock", nodeTags: ["gpu"] },
      [],
      {
        allowMockAgent: true,
        onlineNodes: [{ id: "node_local", name: "local", tags: ["gpu"], agents: ["mock", "acp"] }],
      },
    );
    expect(ok.schedulable).toBe(true);

    const miss = evaluatePresetSchedulability(
      { id: "m2", name: "Mock ARM", enabled: true, agentId: "mock", nodeTags: ["arm64"] },
      [],
      {
        allowMockAgent: true,
        onlineNodes: [{ id: "node_local", name: "local", tags: ["gpu"], agents: ["mock", "acp"] }],
      },
    );
    expect(miss.schedulable).toBe(false);
    expect(miss.reason).toContain("arm64");
  });
});

describe("formatPresetRuntimeParts", () => {
  it("formats agent/model, sorted options, read-only, and tags cleanly", () => {
    expect(
      formatPresetRuntimeParts({
        agentId: "codex",
        model: "gpt-5.4",
        providerOptions: { reasoning_effort: "xhigh" },
        readOnly: true,
        permissionMode: "ask",
        nodeTags: ["gpu", "linux"],
      }),
    ).toEqual(["codex/gpt-5.4", "xhigh", "read-only", "tags: gpu,linux"]);
  });
});
