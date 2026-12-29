import type { Translator, VaelMessageCatalog } from "@vael/i18n";
import type { MountMode, NodeRecord, RepoWithLocations, TaskDetail } from "@vael/shared";

export type MachineBeaconState = "online" | "draining" | "error" | "offline";

export type RepoMachineAvailability = "local" | "remote_clone" | "other_local_only";

export interface RepoMachineClassification {
  availability: RepoMachineAvailability;
  /** Nodes that have a verified local checkout for this repo. */
  localNodes: NodeRecord[];
}

export interface MachineRepoSummary {
  localCount: number;
  remoteCloneCount: number;
  otherLocalOnlyCount: number;
  /** Repos usable on the target machine (local checkout or remote clone). */
  availableCount: number;
  totalCount: number;
}

export interface GroupedReposForMachine {
  local: RepoWithLocations[];
  remoteClone: RepoWithLocations[];
  otherLocalOnly: Array<{
    repo: RepoWithLocations;
    ownerNodeId: string;
    ownerNodeName: string;
  }>;
}

export interface RepoBaseOverride {
  mountMode?: MountMode;
  baseRef?: string;
  fetchRemote?: boolean;
}

export function resolveDefaultOnlineNodeId(nodes: NodeRecord[]): string | null {
  const localOnline = nodes.find(
    (n) =>
      n.status === "online" &&
      (n.transport === "in_process" || n.connectionMode === "in_process" || n.id === "node_local"),
  );
  if (localOnline) return localOnline.id;
  return nodes.find((n) => n.status === "online")?.id ?? null;
}

export function getMachineBeaconState(node: NodeRecord | null | undefined): MachineBeaconState {
  if (!node) return "offline";
  if (node.status === "online") return "online";
  if (node.status === "draining") return "draining";
  if (node.status === "incompatible" || node.lastError) return "error";
  return "offline";
}

export function nodeHasCapability(
  node: NodeRecord | null | undefined,
  capability: string,
): boolean {
  if (!node) return true;
  // Backward compatibility for legacy records that predate capability reporting
  if (!node.capabilities || node.capabilities.length === 0) return true;
  return node.capabilities.includes(capability);
}

export function getMachineTopologyLabel(
  node: NodeRecord,
  t?: Translator<VaelMessageCatalog>["t"],
): string {
  const mode =
    node.connectionMode ?? (node.transport === "in_process" ? "in_process" : "node_outbound");
  if (mode === "in_process" || node.transport === "in_process") {
    return t ? t("composer.machine.topology.localHost") : "Local host";
  }
  if (mode === "hub_outbound") {
    return t ? t("composer.machine.topology.directLink") : "Direct link";
  }
  return t ? t("composer.machine.topology.natTunnel") : "NAT tunnel";
}

export function getTaskPrimaryNodeId(task: TaskDetail): string | null {
  for (let i = task.runs.length - 1; i >= 0; i -= 1) {
    const run = task.runs[i];
    if (
      run &&
      !run.parentRunId &&
      run.triggerKind !== "review" &&
      run.triggerKind !== "counsel" &&
      run.nodeId
    ) {
      return run.nodeId;
    }
  }
  if (task.preferredNodeId) return task.preferredNodeId;
  const activeMount = task.mounts.find((m) => m.status === "mounted") ?? task.mounts[0];
  if (activeMount?.nodeId) return activeMount.nodeId;
  const lastRun = task.runs[task.runs.length - 1];
  return lastRun?.nodeId ?? null;
}

export function getNodeLocalRepoCount(nodeId: string, repos: RepoWithLocations[]): number {
  let count = 0;
  for (const r of repos) {
    if (
      r.locations.some(
        (l) => l.nodeId === nodeId && l.sourceMode === "local" && Boolean(l.localPath),
      )
    ) {
      count += 1;
    }
  }
  return count;
}

export function classifyRepoForMachine(
  repo: RepoWithLocations,
  targetNodeId: string | null,
  nodes: NodeRecord[],
): RepoMachineClassification {
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const localNodes: NodeRecord[] = [];
  for (const loc of repo.locations) {
    if (loc.sourceMode === "local" && loc.localPath) {
      const node = nodeById.get(loc.nodeId);
      if (node && !localNodes.some((n) => n.id === node.id)) {
        localNodes.push(node);
      }
    }
  }

  if (
    targetNodeId &&
    repo.locations.some(
      (l) => l.nodeId === targetNodeId && l.sourceMode === "local" && Boolean(l.localPath),
    )
  ) {
    return { availability: "local", localNodes };
  }

  if (repo.remoteUrl) {
    return { availability: "remote_clone", localNodes };
  }

  if (!targetNodeId && localNodes.length > 0) {
    return { availability: "local", localNodes };
  }

  return { availability: "other_local_only", localNodes };
}

export function groupReposForMachine(
  repos: RepoWithLocations[],
  targetNodeId: string | null,
  nodes: NodeRecord[],
): GroupedReposForMachine {
  const local: RepoWithLocations[] = [];
  const remoteClone: RepoWithLocations[] = [];
  const otherLocalOnly: GroupedReposForMachine["otherLocalOnly"] = [];

  for (const r of repos) {
    const info = classifyRepoForMachine(r, targetNodeId, nodes);
    if (info.availability === "local") {
      local.push(r);
    } else if (info.availability === "remote_clone") {
      remoteClone.push(r);
    } else {
      const owner = info.localNodes[0];
      if (owner) {
        otherLocalOnly.push({
          repo: r,
          ownerNodeId: owner.id,
          ownerNodeName: owner.name,
        });
      } else {
        remoteClone.push(r);
      }
    }
  }

  return { local, remoteClone, otherLocalOnly };
}

export function summarizeReposForMachine(
  repos: RepoWithLocations[],
  targetNodeId: string | null,
  nodes: NodeRecord[],
): MachineRepoSummary {
  const grouped = groupReposForMachine(repos, targetNodeId, nodes);
  const localCount = grouped.local.length;
  const remoteCloneCount = grouped.remoteClone.length;
  const otherLocalOnlyCount = grouped.otherLocalOnly.length;
  return {
    localCount,
    remoteCloneCount,
    otherLocalOnlyCount,
    availableCount: localCount + remoteCloneCount,
    totalCount: repos.length,
  };
}

export function formatDraftRepoTriggerLabel(
  summary: MachineRepoSummary,
  selectedCount: number,
  hasMultipleMachines: boolean,
): string {
  if (selectedCount > 0) {
    return `${selectedCount} repo${selectedCount > 1 ? "s" : ""}`;
  }
  if (!hasMultipleMachines) {
    return `Auto · ${summary.totalCount} repo${summary.totalCount > 1 ? "s" : ""}`;
  }
  if (summary.localCount > 0 && summary.remoteCloneCount > 0) {
    return `Auto · ${summary.availableCount} available`;
  }
  if (summary.localCount > 0) {
    return `Auto · ${summary.localCount} local`;
  }
  if (summary.remoteCloneCount > 0) {
    return `Auto · ${summary.remoteCloneCount} cloneable`;
  }
  return "Add repo";
}

export function formatDraftRepoTriggerTitle(
  summary: MachineRepoSummary,
  machineName: string | null,
  selectedCount: number,
  hasMultipleMachines: boolean,
): string {
  if (!hasMultipleMachines || !machineName) {
    return selectedCount > 0
      ? `${selectedCount} repositor${selectedCount === 1 ? "y" : "ies"} staged`
      : `Auto-mount from ${summary.totalCount} registered repositor${summary.totalCount === 1 ? "y" : "ies"}`;
  }
  const parts: string[] = [];
  if (summary.localCount > 0) {
    parts.push(`${summary.localCount} local`);
  }
  if (summary.remoteCloneCount > 0) {
    parts.push(`${summary.remoteCloneCount} cloneable`);
  }
  if (summary.otherLocalOnlyCount > 0) {
    parts.push(`${summary.otherLocalOnlyCount} on other machines`);
  }
  if (parts.length === 0) {
    return `Add a repository on ${machineName}`;
  }
  return `Repositories for ${machineName}: ${parts.join(", ")}`;
}

/**
 * Picks the best target machine when seeding a new task draft with specific repos
 * and no explicit machine was chosen by the user.
 */
export function resolvePreferredNodeIdForRepos(
  repoSlugs: string[],
  repos: RepoWithLocations[],
  nodes: NodeRecord[],
): string | null {
  if (repoSlugs.length === 0 || nodes.length === 0) {
    return resolveDefaultOnlineNodeId(nodes);
  }
  const defaultOnlineId = resolveDefaultOnlineNodeId(nodes);
  const matchedRepos = repoSlugs
    .map((slug) => repos.find((r) => r.slug === slug))
    .filter((r): r is RepoWithLocations => Boolean(r));
  if (matchedRepos.length === 0) {
    return defaultOnlineId;
  }

  const scoreNode = (node: NodeRecord): number => {
    let score = 0;
    for (const repo of matchedRepos) {
      const info = classifyRepoForMachine(repo, node.id, nodes);
      if (info.availability === "local") {
        score += 100;
      } else if (info.availability === "remote_clone") {
        score += 10;
      } else {
        score -= 1000;
      }
    }
    if (node.status === "online") score += 50;
    if (node.id === defaultOnlineId) score += 5;
    return score;
  };

  let bestNode: NodeRecord | null = null;
  let bestScore = Number.NEGATIVE_INFINITY;
  for (const node of nodes) {
    const score = scoreNode(node);
    if (score > bestScore) {
      bestScore = score;
      bestNode = node;
    }
  }
  return bestNode?.id ?? defaultOnlineId;
}

/**
 * Cleans per-repo mount overrides when switching the draft target machine so
 * stale local-only `direct` mode or previous-machine `baseRef` branches cannot
 * cause mount validation failures on the new host.
 */
export function pruneRepoBaseOverridesForNode(
  overrides: Record<string, RepoBaseOverride>,
  targetNodeId: string | null,
  repos: RepoWithLocations[],
  nodes: NodeRecord[],
): Record<string, RepoBaseOverride> {
  const next: Record<string, RepoBaseOverride> = {};
  const targetNode = targetNodeId ? (nodes.find((n) => n.id === targetNodeId) ?? null) : null;
  const supportsDirect = nodeHasCapability(targetNode, "mounts.direct.v1");

  for (const [slug, override] of Object.entries(overrides)) {
    const repo = repos.find((r) => r.slug === slug);
    const isLocal = repo
      ? classifyRepoForMachine(repo, targetNodeId, nodes).availability === "local"
      : false;
    const keepMountMode: MountMode | undefined =
      override.mountMode === "direct" && (!isLocal || !supportsDirect)
        ? undefined
        : override.mountMode;
    const cleaned: RepoBaseOverride = {};
    if (keepMountMode) cleaned.mountMode = keepMountMode;
    if (override.fetchRemote !== undefined) cleaned.fetchRemote = override.fetchRemote;
    if (cleaned.mountMode !== undefined || cleaned.fetchRemote !== undefined) {
      next[slug] = cleaned;
    }
  }

  return next;
}
