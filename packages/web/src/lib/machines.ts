import type { NodeRecord, RepoWithLocations, TaskDetail } from "@vael/shared";

export type MachineBeaconState = "online" | "draining" | "error" | "offline";

export type RepoMachineAvailability = "local" | "remote_clone" | "other_local_only";

export interface RepoMachineClassification {
  availability: RepoMachineAvailability;
  /** Nodes that have a verified local checkout for this repo. */
  localNodes: NodeRecord[];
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

export function getMachineTopologyLabel(node: NodeRecord): string {
  const mode =
    node.connectionMode ?? (node.transport === "in_process" ? "in_process" : "node_outbound");
  if (mode === "in_process" || node.transport === "in_process") return "Local host";
  if (mode === "hub_outbound") return "Direct link";
  return "NAT tunnel";
}

export function getTaskPrimaryNodeId(task: TaskDetail): string | null {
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
