import type { NodeRecord, RepoWithLocations, TaskDetail } from "@vael/shared";
import { describe, expect, it } from "vitest";
import {
  classifyRepoForMachine,
  formatDraftRepoTriggerLabel,
  formatDraftRepoTriggerTitle,
  getMachineBeaconState,
  getMachineTopologyLabel,
  getNodeLocalRepoCount,
  getTaskPrimaryNodeId,
  groupReposForMachine,
  pruneRepoBaseOverridesForNode,
  resolveDefaultOnlineNodeId,
  resolvePreferredNodeIdForRepos,
  summarizeReposForMachine,
} from "./machines.js";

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
    capabilities: ["mcp.ws_tunnel.v1", "terminal.pty.v1"],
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
    connectionMode: "hub_outbound",
    endpointUrl: "http://10.0.0.2:7421",
    lastError: null,
    sshHost: null,
    lastHeartbeatAt: now,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeRepo(
  overrides: Partial<RepoWithLocations> & { id: string; slug: string },
): RepoWithLocations {
  return {
    name: overrides.slug,
    remoteUrl: null,
    defaultBranch: "main",
    stack: [],
    summary: "",
    envCopyPatterns: [],
    createdAt: 1,
    updatedAt: 1,
    locations: [],
    ...overrides,
  };
}

describe("machines web helpers", () => {
  it("resolves default online node preferring local host over remote hosts", () => {
    const remote = makeNode({ id: "node_gpu", name: "gpu-box", status: "online" });
    const local = makeNode({
      id: "node_local",
      name: "local-host",
      status: "online",
      transport: "in_process",
      connectionMode: "in_process",
      endpointUrl: null,
    });
    expect(resolveDefaultOnlineNodeId([remote, local])).toBe("node_local");
    expect(resolveDefaultOnlineNodeId([remote, { ...local, status: "offline" }])).toBe("node_gpu");
    expect(resolveDefaultOnlineNodeId([{ ...remote, status: "offline" }])).toBeNull();
  });

  it("maps beacon states and topology labels cleanly", () => {
    expect(getMachineBeaconState(makeNode({ id: "n1", name: "a", status: "online" }))).toBe(
      "online",
    );
    expect(getMachineBeaconState(makeNode({ id: "n2", name: "b", status: "draining" }))).toBe(
      "draining",
    );
    expect(
      getMachineBeaconState(
        makeNode({ id: "n3", name: "c", status: "offline", lastError: "ECONNREFUSED" }),
      ),
    ).toBe("error");
    expect(
      getMachineBeaconState(makeNode({ id: "n4", name: "d", status: "offline", lastError: null })),
    ).toBe("offline");
    expect(getMachineBeaconState(null)).toBe("offline");

    expect(
      getMachineTopologyLabel(
        makeNode({ id: "l", name: "local", transport: "in_process", connectionMode: "in_process" }),
      ),
    ).toBe("Local host");
    expect(
      getMachineTopologyLabel(makeNode({ id: "d", name: "gpu", connectionMode: "hub_outbound" })),
    ).toBe("Direct link");
    expect(
      getMachineTopologyLabel(makeNode({ id: "n", name: "mac", connectionMode: "node_outbound" })),
    ).toBe("NAT tunnel");
  });

  it("classifies repositories per target machine without silent drift", () => {
    const local = makeNode({ id: "node_local", name: "local-host", connectionMode: "in_process" });
    const gpu = makeNode({ id: "node_gpu", name: "gpu-box", connectionMode: "hub_outbound" });
    const nodes = [local, gpu];

    const onGpu = makeRepo({
      id: "r1",
      slug: "ml-worker",
      remoteUrl: "git@github.com:org/ml-worker.git",
      locations: [
        {
          id: "nr1",
          nodeId: "node_gpu",
          repoId: "r1",
          sourceMode: "local",
          localPath: "/srv/ml-worker",
          barePath: null,
          lastIndexedAt: 1,
        },
      ],
    });
    const onLocalWithRemote = makeRepo({
      id: "r2",
      slug: "api-server",
      remoteUrl: "git@github.com:org/api-server.git",
      locations: [
        {
          id: "nr2",
          nodeId: "node_local",
          repoId: "r2",
          sourceMode: "local",
          localPath: "/home/dev/api-server",
          barePath: null,
          lastIndexedAt: 1,
        },
      ],
    });
    const localOnlyOnLocal = makeRepo({
      id: "r3",
      slug: "ios-client",
      remoteUrl: null,
      locations: [
        {
          id: "nr3",
          nodeId: "node_local",
          repoId: "r3",
          sourceMode: "local",
          localPath: "/home/dev/ios-client",
          barePath: null,
          lastIndexedAt: 1,
        },
      ],
    });

    expect(classifyRepoForMachine(onGpu, "node_gpu", nodes).availability).toBe("local");
    expect(classifyRepoForMachine(onLocalWithRemote, "node_gpu", nodes).availability).toBe(
      "remote_clone",
    );
    const other = classifyRepoForMachine(localOnlyOnLocal, "node_gpu", nodes);
    expect(other.availability).toBe("other_local_only");
    expect(other.localNodes.map((n) => n.id)).toEqual(["node_local"]);

    expect(getNodeLocalRepoCount("node_local", [onGpu, onLocalWithRemote, localOnlyOnLocal])).toBe(
      2,
    );
    expect(getNodeLocalRepoCount("node_gpu", [onGpu, onLocalWithRemote, localOnlyOnLocal])).toBe(1);
  });

  it("derives primary task node from preferredNodeId, active mount, or last run", () => {
    const baseTask = {
      id: "tsk_1",
      title: "Test",
      specMd: "",
      status: "active",
      preferredNodeId: null,
      defaultAgentId: null,
      defaultModel: null,
      createdAt: 1,
      updatedAt: 1,
      closedAt: null,
      mounts: [],
      runs: [],
      decisions: [],
      reviews: [],
      counsels: [],
      rewinds: [],
      artifacts: [],
      portLeases: [],
    } as unknown as TaskDetail;

    expect(getTaskPrimaryNodeId({ ...baseTask, preferredNodeId: "node_gpu" })).toBe("node_gpu");
    expect(
      getTaskPrimaryNodeId({
        ...baseTask,
        mounts: [{ id: "m1", nodeId: "node_mac", status: "mounted" }] as TaskDetail["mounts"],
      }),
    ).toBe("node_mac");
    expect(
      getTaskPrimaryNodeId({
        ...baseTask,
        runs: [{ id: "r1", nodeId: "node_local" }] as TaskDetail["runs"],
      }),
    ).toBe("node_local");
  });

  it("summarizes and formats draft repo trigger labels consistently per machine", () => {
    const local = makeNode({ id: "node_local", name: "linux-hub", connectionMode: "in_process" });
    const mac = makeNode({ id: "node_mac", name: "mac-studio", connectionMode: "node_outbound" });
    const nodes = [local, mac];

    const localOnlyOnHub = makeRepo({
      id: "r1",
      slug: "private-local",
      remoteUrl: null,
      locations: [
        {
          id: "nr1",
          nodeId: "node_local",
          repoId: "r1",
          sourceMode: "local",
          localPath: "/home/dev/private-local",
          barePath: null,
          lastIndexedAt: 1,
        },
      ],
    });
    const remoteRepoOnHub = makeRepo({
      id: "r2",
      slug: "shared-app",
      remoteUrl: "git@github.com:org/shared-app.git",
      locations: [
        {
          id: "nr2",
          nodeId: "node_local",
          repoId: "r2",
          sourceMode: "local",
          localPath: "/home/dev/shared-app",
          barePath: null,
          lastIndexedAt: 1,
        },
      ],
    });
    const macLocal = makeRepo({
      id: "r3",
      slug: "ios-app",
      remoteUrl: null,
      locations: [
        {
          id: "nr3",
          nodeId: "node_mac",
          repoId: "r3",
          sourceMode: "local",
          localPath: "/Users/dev/ios-app",
          barePath: null,
          lastIndexedAt: 1,
        },
      ],
    });

    // Only a local-only repo on linux-hub -> mac has 0 local and 0 remote
    const onlyOtherSummary = summarizeReposForMachine([localOnlyOnHub], "node_mac", nodes);
    expect(onlyOtherSummary).toEqual({
      localCount: 0,
      remoteCloneCount: 0,
      otherLocalOnlyCount: 1,
      availableCount: 0,
      totalCount: 1,
    });
    expect(formatDraftRepoTriggerLabel(onlyOtherSummary, 0, true)).toBe("Add repo");
    expect(formatDraftRepoTriggerTitle(onlyOtherSummary, "mac-studio", 0, true)).toContain(
      "1 on other machines",
    );

    // 1 remote-cloneable repo -> mac shows "Auto · 1 cloneable"
    const remoteOnlySummary = summarizeReposForMachine([remoteRepoOnHub], "node_mac", nodes);
    expect(formatDraftRepoTriggerLabel(remoteOnlySummary, 0, true)).toBe("Auto · 1 cloneable");

    // 1 local + 1 remote + 1 other -> mac shows "Auto · 2 available"
    const mixedSummary = summarizeReposForMachine(
      [localOnlyOnHub, remoteRepoOnHub, macLocal],
      "node_mac",
      nodes,
    );
    expect(formatDraftRepoTriggerLabel(mixedSummary, 0, true)).toBe("Auto · 2 available");
    expect(formatDraftRepoTriggerTitle(mixedSummary, "mac-studio", 0, true)).toBe(
      "Repositories for mac-studio: 1 local, 1 cloneable, 1 on other machines",
    );
    expect(formatDraftRepoTriggerLabel(mixedSummary, 2, true)).toBe("2 repos");

    // Local-only on target machine
    const localOnlySummary = summarizeReposForMachine([macLocal], "node_mac", nodes);
    expect(formatDraftRepoTriggerLabel(localOnlySummary, 0, true)).toBe("Auto · 1 local");

    // Single-machine mode keeps classic global label
    expect(formatDraftRepoTriggerLabel(mixedSummary, 0, false)).toBe("Auto · 3 repos");

    const grouped = groupReposForMachine(
      [localOnlyOnHub, remoteRepoOnHub, macLocal],
      "node_mac",
      nodes,
    );
    expect(grouped.local.map((r) => r.slug)).toEqual(["ios-app"]);
    expect(grouped.remoteClone.map((r) => r.slug)).toEqual(["shared-app"]);
    expect(grouped.otherLocalOnly.map((o) => o.repo.slug)).toEqual(["private-local"]);
  });

  it("resolves preferred node for seeded repos and prunes stale overrides on machine switch", () => {
    const local = makeNode({
      id: "node_local",
      name: "linux-hub",
      connectionMode: "in_process",
      capabilities: ["mounts.direct.v1"],
    });
    const mac = makeNode({
      id: "node_mac",
      name: "mac-studio",
      connectionMode: "node_outbound",
      capabilities: ["mounts.direct.v1"],
    });
    const nodes = [local, mac];

    const macRepo = makeRepo({
      id: "r1",
      slug: "mac-only",
      remoteUrl: null,
      locations: [
        {
          id: "nr1",
          nodeId: "node_mac",
          repoId: "r1",
          sourceMode: "local",
          localPath: "/Users/dev/mac-only",
          barePath: null,
          lastIndexedAt: 1,
        },
      ],
    });
    const sharedRepo = makeRepo({
      id: "r2",
      slug: "shared",
      remoteUrl: "git@github.com:org/shared.git",
      locations: [
        {
          id: "nr2",
          nodeId: "node_local",
          repoId: "r2",
          sourceMode: "local",
          localPath: "/home/dev/shared",
          barePath: null,
          lastIndexedAt: 1,
        },
      ],
    });

    expect(resolvePreferredNodeIdForRepos(["mac-only"], [macRepo, sharedRepo], nodes)).toBe(
      "node_mac",
    );
    expect(resolvePreferredNodeIdForRepos(["shared"], [macRepo, sharedRepo], nodes)).toBe(
      "node_local",
    );

    const pruned = pruneRepoBaseOverridesForNode(
      {
        shared: { mountMode: "direct", baseRef: "feat/local-branch", fetchRemote: true },
        "mac-only": { mountMode: "direct", baseRef: "main" },
      },
      "node_mac",
      [macRepo, sharedRepo],
      nodes,
    );
    // `shared` is remote_clone on mac -> direct & baseRef stripped, fetchRemote kept
    expect(pruned.shared).toEqual({ fetchRemote: true });
    // `mac-only` is local on mac -> direct kept, previous machine baseRef stripped
    expect(pruned["mac-only"]).toEqual({ mountMode: "direct" });
  });

  it("derives primary task node from the latest top-level Lead run before falling back to preferredNodeId", () => {
    const task = {
      id: "tsk_1",
      preferredNodeId: "node_a",
      mounts: [],
      runs: [
        { id: "r1", parentRunId: null, triggerKind: "user", nodeId: "node_a" },
        { id: "r2", parentRunId: null, triggerKind: "user", nodeId: "node_b" },
        { id: "r3", parentRunId: "r2", triggerKind: "delegation", nodeId: "node_c" },
        { id: "r4", parentRunId: null, triggerKind: "review", nodeId: "node_a" },
      ],
    } as unknown as TaskDetail;
    expect(getTaskPrimaryNodeId(task)).toBe("node_b");

    const noRunsTask = {
      id: "tsk_2",
      preferredNodeId: "node_a",
      mounts: [],
      runs: [],
    } as unknown as TaskDetail;
    expect(getTaskPrimaryNodeId(noRunsTask)).toBe("node_a");
  });
});
