import type { NodeRecord, RepoWithLocations, TaskDetail } from "@vael/shared";
import { describe, expect, it } from "vitest";
import {
  classifyRepoForMachine,
  getMachineBeaconState,
  getMachineTopologyLabel,
  getNodeLocalRepoCount,
  getTaskPrimaryNodeId,
  resolveDefaultOnlineNodeId,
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
});
