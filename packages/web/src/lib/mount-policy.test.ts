import type { NodeRecord, RepoWithLocations, TaskDetail } from "@vael/shared";
import { describe, expect, it } from "vitest";
import {
  classifyRepoPlacement,
  describeDirectDisabledReason,
  findOccupyingDirectMount,
  groupReposForMachineIsolation,
  resolveAutoFollowNodeForRepo,
  resolveRepoMountPolicy,
} from "./mount-policy.js";

function makeNode(overrides: Partial<NodeRecord> & { id: string; name: string }): NodeRecord {
  const now = Date.now();
  return {
    os: "linux",
    arch: "x64",
    tags: [],
    agents: [],
    maxConcurrency: 4,
    status: "online",
    appVersion: "0.2.0",
    protocolVersion: 1,
    capabilities: ["mcp.ws_tunnel.v1", "terminal.pty.v1", "mounts.direct.v1"],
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

function makeTaskWithDirectMount(opts: {
  taskId: string;
  title: string;
  repoId: string;
  nodeId: string;
  status?: TaskDetail["status"];
  running?: boolean;
}): TaskDetail {
  return {
    id: opts.taskId,
    title: opts.title,
    specMd: "",
    status: opts.status ?? "active",
    preferredNodeId: opts.nodeId,
    defaultAgentId: null,
    defaultModel: null,
    createdAt: 1,
    updatedAt: 1,
    closedAt: null,
    mounts: [
      {
        id: `mnt_${opts.taskId}`,
        taskId: opts.taskId,
        nodeId: opts.nodeId,
        repoId: opts.repoId,
        mountSlug: "app",
        mountMode: "direct",
        worktreePath: "/srv/app",
        branchName: "main",
        baseRef: "main",
        status: "mounted",
        discoveredInstructions: [],
        discoveredSkills: [],
        mountedAt: 1,
        unmountedAt: null,
      },
    ],
    runs: opts.running
      ? ([{ id: `run_${opts.taskId}`, status: "running" }] as TaskDetail["runs"])
      : [],
    decisions: [],
    reviews: [],
    counsels: [],
    rewinds: [],
    artifacts: [],
    portLeases: [],
  } as unknown as TaskDetail;
}

describe("mount-policy", () => {
  const localNode = makeNode({
    id: "node_local",
    name: "linux-hub",
    transport: "in_process",
    connectionMode: "in_process",
    endpointUrl: null,
  });
  const macNode = makeNode({
    id: "node_mac",
    name: "mac-studio",
    connectionMode: "node_outbound",
  });
  const legacyNode = makeNode({
    id: "node_legacy",
    name: "legacy-box",
    capabilities: ["mcp.ws_tunnel.v1"],
  });
  const nodes = [localNode, macNode, legacyNode];

  it("classifies local_checkout, bare_pool_cached, remote_unprovisioned, and other_machine_only accurately", () => {
    const repo = makeRepo({
      id: "r1",
      slug: "vael",
      remoteUrl: "git@github.com:org/vael.git",
      locations: [
        {
          id: "loc_mac",
          nodeId: "node_mac",
          repoId: "r1",
          sourceMode: "local",
          localPath: "/Users/dev/vael",
          barePath: null,
          lastIndexedAt: 1,
        },
        {
          id: "loc_legacy",
          nodeId: "node_legacy",
          repoId: "r1",
          sourceMode: "bare_pool",
          localPath: null,
          barePath: "/var/vael/repo-pool/r1.git",
          lastIndexedAt: 1,
        },
      ],
    });
    const localOnlyRepo = makeRepo({
      id: "r2",
      slug: "private-notes",
      remoteUrl: null,
      locations: [
        {
          id: "loc_mac_2",
          nodeId: "node_mac",
          repoId: "r2",
          sourceMode: "local",
          localPath: "/Users/dev/private-notes",
          barePath: null,
          lastIndexedAt: 1,
        },
      ],
    });

    expect(classifyRepoPlacement(repo, "node_mac", nodes).placement).toBe("local_checkout");
    expect(classifyRepoPlacement(repo, "node_legacy", nodes).placement).toBe("bare_pool_cached");
    expect(classifyRepoPlacement(repo, "node_local", nodes).placement).toBe("remote_unprovisioned");
    expect(classifyRepoPlacement(localOnlyRepo, "node_local", nodes).placement).toBe(
      "other_machine_only",
    );
  });

  it("resolves all direct-mode disabled reasons and explanations consistently", () => {
    const repoOnMac = makeRepo({
      id: "r1",
      slug: "vael",
      remoteUrl: "git@github.com:org/vael.git",
      locations: [
        {
          id: "loc_mac",
          nodeId: "node_mac",
          repoId: "r1",
          sourceMode: "local",
          localPath: "/Users/dev/vael",
          barePath: null,
          lastIndexedAt: 1,
        },
        {
          id: "loc_legacy",
          nodeId: "node_legacy",
          repoId: "r1",
          sourceMode: "local",
          localPath: "/srv/vael",
          barePath: null,
          lastIndexedAt: 1,
        },
      ],
    });

    // 1. No local checkout on linux-hub (remote_unprovisioned)
    const remotePolicy = resolveRepoMountPolicy({
      repo: repoOnMac,
      targetNode: localNode,
      targetNodeId: localNode.id,
      nodes,
      tasks: [],
      defaultMountMode: "direct",
    });
    expect(remotePolicy.canUseDirect).toBe(false);
    expect(remotePolicy.directDisabledReason).toBe("no_local_checkout");
    expect(remotePolicy.effectiveMountMode).toBe("worktree");
    expect(remotePolicy.isCrossMachineRemote).toBe(true);
    expect(describeDirectDisabledReason(remotePolicy, localNode.name)).toContain(
      "Not checked out on linux-hub",
    );

    // 2. Node lacks mounts.direct.v1 capability
    const unsupportedPolicy = resolveRepoMountPolicy({
      repo: repoOnMac,
      targetNode: legacyNode,
      targetNodeId: legacyNode.id,
      nodes,
      tasks: [],
      defaultMountMode: "direct",
    });
    expect(unsupportedPolicy.canUseDirect).toBe(false);
    expect(unsupportedPolicy.directDisabledReason).toBe("node_unsupported");
    expect(describeDirectDisabledReason(unsupportedPolicy, legacyNode.name)).toContain(
      "Update legacy-box to enable direct local folder mounts",
    );

    // 3. Occupied by another open task (and excluded when checking from that same task)
    const occupyingTask = makeTaskWithDirectMount({
      taskId: "tsk_busy",
      title: "Refactor auth",
      repoId: "r1",
      nodeId: "node_mac",
      running: true,
    });
    const occupiedPolicy = resolveRepoMountPolicy({
      repo: repoOnMac,
      targetNode: macNode,
      targetNodeId: macNode.id,
      nodes,
      tasks: [occupyingTask],
      defaultMountMode: "direct",
    });
    expect(occupiedPolicy.canEverUseDirect).toBe(true);
    expect(occupiedPolicy.canUseDirect).toBe(false);
    expect(occupiedPolicy.directDisabledReason).toBe("occupied_by_task");
    expect(occupiedPolicy.occupyingDirect?.isRunning).toBe(true);
    expect(describeDirectDisabledReason(occupiedPolicy, macNode.name)).toContain("Refactor auth");

    // Excluding the occupying task itself (e.g. inside TaskDetailView for that task) clears the lock
    expect(
      findOccupyingDirectMount({
        repoId: "r1",
        nodeId: "node_mac",
        tasks: [occupyingTask],
        excludeTaskId: "tsk_busy",
      }),
    ).toBeNull();

    // 4. Raw remote URL input
    const rawUrlPolicy = resolveRepoMountPolicy({
      repo: undefined,
      targetNode: macNode,
      targetNodeId: macNode.id,
      nodes,
      tasks: [],
      defaultMountMode: "direct",
      isRemoteUrlInput: true,
    });
    expect(rawUrlPolicy.canUseDirect).toBe(false);
    expect(rawUrlPolicy.directDisabledReason).toBe("remote_url_input");
  });

  it("auto-follows an online owner machine only when draft machine is unlocked and empty", () => {
    const repoOnMac = makeRepo({
      id: "r1",
      slug: "vael",
      remoteUrl: "git@github.com:org/vael.git",
      locations: [
        {
          id: "loc_mac",
          nodeId: "node_mac",
          repoId: "r1",
          sourceMode: "local",
          localPath: "/Users/dev/vael",
          barePath: null,
          lastIndexedAt: 1,
        },
      ],
    });

    // Unlocked default machine (linux-hub) + 0 staged repos -> auto-follows mac-studio
    expect(
      resolveAutoFollowNodeForRepo({
        selectedNodeId: "",
        effectiveNodeId: "node_local",
        selectedRepos: [],
        repo: repoOnMac,
        nodes,
      })?.id,
    ).toBe("node_mac");

    // Explicitly locked machine -> does NOT auto-switch
    expect(
      resolveAutoFollowNodeForRepo({
        selectedNodeId: "node_local",
        effectiveNodeId: "node_local",
        selectedRepos: [],
        repo: repoOnMac,
        nodes,
      }),
    ).toBeNull();

    // Already staging another repo -> does NOT auto-switch
    expect(
      resolveAutoFollowNodeForRepo({
        selectedNodeId: "",
        effectiveNodeId: "node_local",
        selectedRepos: ["other-repo"],
        repo: repoOnMac,
        nodes,
      }),
    ).toBeNull();
  });

  it("isolates machine-provisioned repos from other-machine repos in the picker", () => {
    const localOnHub = makeRepo({
      id: "r_hub",
      slug: "hub-app",
      locations: [
        {
          id: "l1",
          nodeId: "node_local",
          repoId: "r_hub",
          sourceMode: "local",
          localPath: "/srv/hub-app",
          barePath: null,
          lastIndexedAt: 1,
        },
      ],
    });
    const bareCachedOnHub = makeRepo({
      id: "r_cached",
      slug: "cached-sdk",
      remoteUrl: "git@github.com:org/cached-sdk.git",
      locations: [
        {
          id: "l2",
          nodeId: "node_local",
          repoId: "r_cached",
          sourceMode: "bare_pool",
          localPath: null,
          barePath: "/var/vael/repo-pool/r_cached.git",
          lastIndexedAt: 1,
        },
        {
          id: "l3",
          nodeId: "node_mac",
          repoId: "r_cached",
          sourceMode: "local",
          localPath: "/Users/dev/cached-sdk",
          barePath: null,
          lastIndexedAt: 1,
        },
      ],
    });
    const remoteOnMac = makeRepo({
      id: "r_mac_remote",
      slug: "mac-web",
      remoteUrl: "git@github.com:org/mac-web.git",
      locations: [
        {
          id: "l4",
          nodeId: "node_mac",
          repoId: "r_mac_remote",
          sourceMode: "local",
          localPath: "/Users/dev/mac-web",
          barePath: null,
          lastIndexedAt: 1,
        },
      ],
    });
    const localOnlyOnMac = makeRepo({
      id: "r_mac_local",
      slug: "mac-ios",
      remoteUrl: null,
      locations: [
        {
          id: "l5",
          nodeId: "node_mac",
          repoId: "r_mac_local",
          sourceMode: "local",
          localPath: "/Users/dev/mac-ios",
          barePath: null,
          lastIndexedAt: 1,
        },
      ],
    });
    const pureRemote = makeRepo({
      id: "r_remote",
      slug: "cloud-lib",
      remoteUrl: "git@github.com:org/cloud-lib.git",
      locations: [],
    });

    const grouped = groupReposForMachineIsolation(
      [localOnHub, bareCachedOnHub, remoteOnMac, localOnlyOnMac, pureRemote],
      "node_local",
      nodes,
    );

    expect(grouped.readyOnMachine.map((e) => [e.repo.slug, e.placement])).toEqual([
      ["hub-app", "local_checkout"],
      ["cached-sdk", "bare_pool_cached"],
    ]);
    expect(grouped.remoteOnly.map((r) => r.slug)).toEqual(["cloud-lib"]);
    expect(
      grouped.onOtherMachines.map((e) => ({
        slug: e.repo.slug,
        owner: e.ownerNodeId,
        canClone: e.canCloneRemote,
      })),
    ).toEqual([
      { slug: "mac-web", owner: "node_mac", canClone: true },
      { slug: "mac-ios", owner: "node_mac", canClone: false },
    ]);
  });
});
