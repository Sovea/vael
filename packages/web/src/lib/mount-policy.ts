import type { Translator, VaelMessageCatalog } from "@vael/i18n";
import type {
  MountMode,
  NodeRecord,
  RepoWithLocations,
  TaskDetail,
  TaskRepoRecord,
} from "@vael/shared";
import { nodeHasCapability, type RepoBaseOverride } from "./machines.js";

export type RepoMachinePlacement =
  | "local_checkout"
  | "bare_pool_cached"
  | "remote_unprovisioned"
  | "other_machine_only";

export type DirectMountDisabledReason =
  | "remote_url_input"
  | "other_machine_only"
  | "no_local_checkout"
  | "node_unsupported"
  | "occupied_by_task";

export interface OccupyingDirectMount {
  task: TaskDetail;
  mount: TaskRepoRecord;
  isRunning: boolean;
}

export interface RepoPlacementInfo {
  placement: RepoMachinePlacement;
  localPath: string | null;
  barePath: string | null;
  /** Machines that have a verified local checkout for this repo, online first. */
  ownerNodes: NodeRecord[];
  /** Best machine with a local checkout (prefers online). */
  primaryOwnerNode: NodeRecord | null;
}

export interface RepoMountPolicy extends RepoPlacementInfo {
  nodeSupportsDirect: boolean;
  occupyingDirect: OccupyingDirectMount | null;
  canEverUseDirect: boolean;
  canUseDirect: boolean;
  directDisabledReason: DirectMountDisabledReason | null;
  effectiveMountMode: MountMode;
  /** True when worktree mounts will use a bare mirror / remote clone rather than a local checkout. */
  isRemoteClone: boolean;
  /** True when the repo already has a local checkout or cached bare pool on the target machine. */
  isProvisionedOnTarget: boolean;
  /** True when the repo lives locally on another machine and is not yet provisioned on the target machine. */
  isCrossMachineRemote: boolean;
}

export interface MachineIsolatedRepoEntry {
  repo: RepoWithLocations;
  placement: "local_checkout" | "bare_pool_cached";
}

export interface OtherMachineRepoEntry {
  repo: RepoWithLocations;
  ownerNodeId: string;
  ownerNodeName: string;
  canCloneRemote: boolean;
}

export interface GroupedReposForMachineIsolation {
  readyOnMachine: MachineIsolatedRepoEntry[];
  remoteOnly: RepoWithLocations[];
  onOtherMachines: OtherMachineRepoEntry[];
}

export function findOccupyingDirectMount({
  repoId,
  nodeId,
  tasks,
  excludeTaskId,
}: {
  repoId: string | null | undefined;
  nodeId: string | null | undefined;
  tasks: readonly TaskDetail[];
  excludeTaskId?: string;
}): OccupyingDirectMount | null {
  if (!repoId || !nodeId) return null;
  for (const task of tasks) {
    if (task.status === "completed" || task.status === "killed") continue;
    if (excludeTaskId && task.id === excludeTaskId) continue;
    const mount = task.mounts.find(
      (m) =>
        m.status === "mounted" &&
        m.mountMode === "direct" &&
        m.repoId === repoId &&
        m.nodeId === nodeId,
    );
    if (mount) {
      const isRunning = task.runs.some(
        (r) => r.status === "queued" || r.status === "starting" || r.status === "running",
      );
      return { task, mount, isRunning };
    }
  }
  return null;
}

export function classifyRepoPlacement(
  repo: RepoWithLocations,
  targetNodeId: string | null,
  nodes: readonly NodeRecord[],
): RepoPlacementInfo {
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const ownerNodes: NodeRecord[] = [];
  for (const loc of repo.locations) {
    if (loc.sourceMode === "local" && loc.localPath) {
      const node = nodeById.get(loc.nodeId);
      if (node && !ownerNodes.some((n) => n.id === node.id)) {
        ownerNodes.push(node);
      }
    }
  }
  ownerNodes.sort((a, b) => {
    const rank = (n: NodeRecord) => (n.status === "online" ? 0 : n.status === "draining" ? 1 : 2);
    return rank(a) - rank(b);
  });

  const primaryOwnerNode = ownerNodes[0] ?? null;

  if (targetNodeId) {
    const localLoc = repo.locations.find(
      (l) => l.nodeId === targetNodeId && l.sourceMode === "local" && Boolean(l.localPath),
    );
    if (localLoc?.localPath) {
      return {
        placement: "local_checkout",
        localPath: localLoc.localPath,
        barePath: localLoc.barePath ?? null,
        ownerNodes,
        primaryOwnerNode,
      };
    }

    const bareLoc = repo.locations.find(
      (l) => l.nodeId === targetNodeId && l.sourceMode === "bare_pool" && Boolean(l.barePath),
    );
    if (bareLoc?.barePath) {
      return {
        placement: "bare_pool_cached",
        localPath: null,
        barePath: bareLoc.barePath,
        ownerNodes,
        primaryOwnerNode,
      };
    }
  } else if (ownerNodes.length > 0) {
    const firstLocal = repo.locations.find((l) => l.sourceMode === "local" && Boolean(l.localPath));
    return {
      placement: "local_checkout",
      localPath: firstLocal?.localPath ?? null,
      barePath: firstLocal?.barePath ?? null,
      ownerNodes,
      primaryOwnerNode,
    };
  }

  if (repo.remoteUrl) {
    return {
      placement: "remote_unprovisioned",
      localPath: null,
      barePath: null,
      ownerNodes,
      primaryOwnerNode,
    };
  }

  return {
    placement: "other_machine_only",
    localPath: null,
    barePath: null,
    ownerNodes,
    primaryOwnerNode,
  };
}

export function resolveRepoMountPolicy({
  repo,
  targetNode,
  targetNodeId,
  nodes,
  tasks,
  defaultMountMode,
  override,
  excludeTaskId,
  isRemoteUrlInput = false,
}: {
  repo: RepoWithLocations | null | undefined;
  targetNode: NodeRecord | null;
  targetNodeId: string | null;
  nodes: readonly NodeRecord[];
  tasks: readonly TaskDetail[];
  defaultMountMode: MountMode;
  override?: RepoBaseOverride;
  excludeTaskId?: string;
  isRemoteUrlInput?: boolean;
}): RepoMountPolicy {
  const placementInfo: RepoPlacementInfo = repo
    ? classifyRepoPlacement(repo, targetNodeId, nodes)
    : {
        placement: isRemoteUrlInput ? "remote_unprovisioned" : "local_checkout",
        localPath: null,
        barePath: null,
        ownerNodes: [],
        primaryOwnerNode: null,
      };

  const nodeSupportsDirect = nodeHasCapability(targetNode, "mounts.direct.v1");
  const occupyingDirect = findOccupyingDirectMount({
    repoId: repo?.id,
    nodeId: targetNodeId,
    tasks,
    excludeTaskId,
  });

  const canEverUseDirect =
    !isRemoteUrlInput && placementInfo.placement === "local_checkout" && nodeSupportsDirect;
  const canUseDirect = canEverUseDirect && !occupyingDirect;

  let directDisabledReason: DirectMountDisabledReason | null = null;
  if (!canUseDirect) {
    if (isRemoteUrlInput) {
      directDisabledReason = "remote_url_input";
    } else if (placementInfo.placement === "other_machine_only") {
      directDisabledReason = "other_machine_only";
    } else if (placementInfo.placement !== "local_checkout") {
      directDisabledReason = "no_local_checkout";
    } else if (!nodeSupportsDirect) {
      directDisabledReason = "node_unsupported";
    } else if (occupyingDirect) {
      directDisabledReason = "occupied_by_task";
    }
  }

  const effectiveMountMode: MountMode =
    override?.mountMode === "direct" && canUseDirect
      ? "direct"
      : override?.mountMode === "worktree" || override?.baseRef
        ? "worktree"
        : defaultMountMode === "direct" && canUseDirect
          ? "direct"
          : "worktree";

  const isRemoteClone =
    placementInfo.placement === "bare_pool_cached" ||
    placementInfo.placement === "remote_unprovisioned";
  const isProvisionedOnTarget =
    placementInfo.placement === "local_checkout" || placementInfo.placement === "bare_pool_cached";
  const isCrossMachineRemote =
    placementInfo.placement === "remote_unprovisioned" && placementInfo.ownerNodes.length > 0;

  return {
    ...placementInfo,
    nodeSupportsDirect,
    occupyingDirect,
    canEverUseDirect,
    canUseDirect,
    directDisabledReason,
    effectiveMountMode,
    isRemoteClone,
    isProvisionedOnTarget,
    isCrossMachineRemote,
  };
}

export function describeDirectDisabledReason(
  policy: RepoMountPolicy,
  targetNodeName?: string | null,
  t?: Translator<VaelMessageCatalog>["t"],
): string | null {
  const machine = targetNodeName?.trim() || (t ? t("composer.repo.thisMachine") : "this machine");
  switch (policy.directDisabledReason) {
    case "remote_url_input":
      return t
        ? t("composer.repo.directDisabled.remoteUrlInput")
        : "Remote Git URLs mount as an isolated worktree.";
    case "other_machine_only": {
      const owner =
        policy.primaryOwnerNode?.name ??
        (t ? t("composer.repo.anotherMachine") : "another machine");
      return t
        ? t("composer.repo.directDisabled.otherMachineOnly", { owner, machine })
        : `Only on ${owner} locally with no remote URL to clone onto ${machine}.`;
    }
    case "no_local_checkout":
      if (policy.placement === "bare_pool_cached") {
        return t
          ? t("composer.repo.directDisabled.barePoolCached", { machine })
          : `Using a synced remote mirror on ${machine}. Link a local folder to edit files directly.`;
      }
      return t
        ? t("composer.repo.directDisabled.noLocalCheckout", { machine })
        : `Not checked out on ${machine}. Runs in an isolated worktree cloned from remote.`;
    case "node_unsupported":
      return t
        ? t("composer.repo.directDisabled.nodeUnsupported", { machine })
        : `Update ${machine} to enable direct local folder mounts.`;
    case "occupied_by_task":
      if (policy.occupyingDirect) {
        return policy.occupyingDirect.isRunning
          ? t
            ? t("composer.repo.directDisabled.occupiedRunning", {
                title: policy.occupyingDirect.task.title,
              })
            : `Local folder is in use by "${policy.occupyingDirect.task.title}" (running). Wait for the run to finish, or use a worktree.`
          : t
            ? t("composer.repo.directDisabled.occupiedIdle", {
                title: policy.occupyingDirect.task.title,
              })
            : `Local folder is in use by "${policy.occupyingDirect.task.title}" (idle). Release it to edit locally.`;
      }
      return t
        ? t("composer.repo.directDisabled.occupiedGeneric")
        : "Local folder is currently in use by another active task.";
    default:
      return null;
  }
}

/**
 * When a user starts staging the first repository in a fresh draft without having
 * manually locked a target machine, automatically follow the repository's online
 * local-checkout machine instead of silently falling back to a remote clone.
 */
export function resolveAutoFollowNodeForRepo({
  selectedNodeId,
  effectiveNodeId,
  selectedRepos,
  repo,
  nodes,
}: {
  selectedNodeId: string;
  effectiveNodeId: string | null;
  selectedRepos: readonly string[];
  repo: RepoWithLocations | undefined;
  nodes: readonly NodeRecord[];
}): NodeRecord | null {
  if (!repo || nodes.length < 2) return null;
  if (selectedNodeId) return null;
  if (selectedRepos.length > 0) return null;

  const placement = classifyRepoPlacement(repo, effectiveNodeId, nodes);
  if (placement.placement === "local_checkout") return null;

  const onlineOwner = placement.ownerNodes.find(
    (n) => n.status === "online" && n.id !== effectiveNodeId,
  );
  return onlineOwner ?? null;
}

/**
 * Groups repositories for a machine-isolated picker:
 * - `readyOnMachine`: repositories already provisioned on `targetNodeId` (local checkout or cached bare mirror)
 * - `onOtherMachines`: repositories whose local checkout lives on another machine (with optional remote clone support)
 * - `remoteOnly`: remote repositories not yet bound locally on any machine
 */
export function groupReposForMachineIsolation(
  repos: readonly RepoWithLocations[],
  targetNodeId: string | null,
  nodes: readonly NodeRecord[],
): GroupedReposForMachineIsolation {
  const readyOnMachine: MachineIsolatedRepoEntry[] = [];
  const remoteOnly: RepoWithLocations[] = [];
  const onOtherMachines: OtherMachineRepoEntry[] = [];

  for (const repo of repos) {
    const info = classifyRepoPlacement(repo, targetNodeId, nodes);
    if (info.placement === "local_checkout" || info.placement === "bare_pool_cached") {
      readyOnMachine.push({ repo, placement: info.placement });
    } else if (info.primaryOwnerNode) {
      onOtherMachines.push({
        repo,
        ownerNodeId: info.primaryOwnerNode.id,
        ownerNodeName: info.primaryOwnerNode.name,
        canCloneRemote: Boolean(repo.remoteUrl),
      });
    } else {
      remoteOnly.push(repo);
    }
  }

  return { readyOnMachine, remoteOnly, onOtherMachines };
}
