import type { AgentCatalogEntry, NodeRecord } from "@vael/shared";
import { describe, expect, it } from "vitest";
import {
  countConfiguredProvidersAcrossNodes,
  getAgentsForNode,
  isLocalMachine,
  resolveInitialProviderSelection,
  sortProviderNodes,
} from "./providers.js";

function makeNode(overrides: Partial<NodeRecord> & { id: string; name: string }): NodeRecord {
  const now = Date.now();
  return {
    os: "linux",
    arch: "x64",
    tags: [],
    agents: [],
    maxConcurrency: 4,
    status: "online",
    appVersion: "0.1.0",
    protocolVersion: 1,
    capabilities: [],
    updateStrategy: "manual",
    proxy: {
      mode: "system",
      url: null,
      hasCredentials: false,
      noProxy: null,
      applyToAgents: true,
    },
    detectedSystemProxy: null,
    transport: "ws",
    connectionMode: "node_outbound",
    endpointUrl: null,
    lastError: null,
    sshHost: null,
    lastHeartbeatAt: now,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeAgent(
  overrides: Partial<AgentCatalogEntry> & { id: string; name: string },
): AgentCatalogEntry {
  return {
    description: "",
    version: "1.0.0",
    source: "acp_registry",
    distributionKinds: ["binary"],
    installed: true,
    installPath: null,
    configured: false,
    enabled: true,
    defaultModel: null,
    defaultOptions: {},
    permissionMode: "auto_edits",
    customModels: [],
    models: [],
    commands: [],
    configOptions: [],
    authMethods: [],
    supportsLogout: false,
    envKeys: [],
    commandOverride: null,
    argsOverride: null,
    lastProbeStatus: "ready",
    lastProbeError: null,
    lastProbedAt: null,
    ...overrides,
  };
}

describe("providers multi-machine helpers", () => {
  it("sorts local online host first, then remote online, draining, and offline alphabetically", () => {
    const nodes = [
      makeNode({ id: "n_off_b", name: "zeta-win", status: "offline" }),
      makeNode({ id: "n_rem_b", name: "macbook-pro", status: "online" }),
      makeNode({ id: "n_drain", name: "gpu-drain", status: "draining" }),
      makeNode({ id: "n_off_a", name: "alpha-win", status: "offline" }),
      makeNode({ id: "n_rem_a", name: "build-box", status: "online" }),
      makeNode({
        id: "node_local",
        name: "ubuntu-dev",
        status: "online",
        transport: "in_process",
        connectionMode: "in_process",
      }),
    ];

    const sorted = sortProviderNodes(nodes);
    expect(sorted.map((n) => n.id)).toEqual([
      "node_local",
      "n_rem_a",
      "n_rem_b",
      "n_drain",
      "n_off_a",
      "n_off_b",
    ]);
    expect(isLocalMachine(sorted[0] as NodeRecord)).toBe(true);
    expect(isLocalMachine(sorted[1] as NodeRecord)).toBe(false);
  });

  it("counts enabled configured providers across all online nodes instead of only the active node", () => {
    const local = makeNode({
      id: "node_local",
      name: "ubuntu-dev",
      status: "online",
      transport: "in_process",
      connectionMode: "in_process",
    });
    const mac = makeNode({ id: "node_mac", name: "macbook", status: "online" });
    const winOffline = makeNode({ id: "node_win", name: "win-box", status: "offline" });

    const agentsByNode: Record<string, AgentCatalogEntry[]> = {
      node_local: [
        makeAgent({ id: "claude", name: "Claude Code", configured: true, enabled: true }),
        makeAgent({ id: "codex", name: "Codex", configured: true, enabled: false }),
      ],
      node_mac: [
        makeAgent({ id: "gemini", name: "Gemini CLI", configured: true, enabled: true }),
        makeAgent({ id: "cursor", name: "Cursor", configured: false, enabled: true }),
      ],
      node_win: [makeAgent({ id: "claude", name: "Claude Code", configured: true, enabled: true })],
    };

    // Active node is mac (1 enabled), local has 1 enabled, offline win is excluded -> total 2.
    expect(
      countConfiguredProvidersAcrossNodes([local, mac, winOffline], agentsByNode, [], "node_mac"),
    ).toBe(2);

    // Before agentsByNode is hydrated for the default node, falls back to global agents.
    expect(
      countConfiguredProvidersAcrossNodes([local, mac], {}, [
        makeAgent({ id: "claude", name: "Claude Code", configured: true, enabled: true }),
      ]),
    ).toBe(1);
  });

  it("selects an available configured provider across machines when no explicit node is pinned", () => {
    const local = makeNode({
      id: "node_local",
      name: "ubuntu-dev",
      status: "online",
      transport: "in_process",
      connectionMode: "in_process",
    });
    const mac = makeNode({ id: "node_mac", name: "macbook", status: "online" });
    const sortedNodes = sortProviderNodes([mac, local]);

    // Local has 0 configured, mac has Claude -> picks mac/claude when preferredNodeId is null.
    const agentsByNode: Record<string, AgentCatalogEntry[]> = {
      node_local: [makeAgent({ id: "claude", name: "Claude Code", configured: false })],
      node_mac: [makeAgent({ id: "claude", name: "Claude Code", configured: true })],
    };

    expect(
      resolveInitialProviderSelection({
        sortedNodes,
        agentsByNode,
        fallbackAgents: [],
        preferredNodeId: null,
      }),
    ).toEqual({ kind: "agent", nodeId: "node_mac", agentId: "claude" });

    // When preferredNodeId is explicitly set to the empty local node, stay on that node.
    expect(
      resolveInitialProviderSelection({
        sortedNodes,
        agentsByNode,
        fallbackAgents: [],
        preferredNodeId: "node_local",
      }),
    ).toEqual({ kind: "machine", nodeId: "node_local" });

    // When all online nodes are empty, land on the default online machine empty state.
    expect(
      resolveInitialProviderSelection({
        sortedNodes,
        agentsByNode: { node_local: [], node_mac: [] },
        fallbackAgents: [],
        preferredNodeId: null,
      }),
    ).toEqual({ kind: "machine", nodeId: "node_local" });
  });

  it("reads cached node agents cleanly with fallback only for the matching fallback node", () => {
    const claude = makeAgent({ id: "claude", name: "Claude Code", configured: true });
    expect(getAgentsForNode("node_local", {}, [claude], "node_local")).toEqual([claude]);
    expect(getAgentsForNode("node_mac", {}, [claude], "node_local")).toEqual([]);
  });
});
