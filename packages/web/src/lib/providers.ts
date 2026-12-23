import type { AgentCatalogEntry, NodeRecord } from "@vael/shared";
import { resolveDefaultOnlineNodeId } from "./machines.js";

export type ProviderSelection =
  | { kind: "agent"; nodeId: string; agentId: string }
  | { kind: "machine"; nodeId: string }
  | { kind: "defaults" };

export function isLocalMachine(node: NodeRecord): boolean {
  return (
    node.transport === "in_process" ||
    node.connectionMode === "in_process" ||
    node.id === "node_local"
  );
}

function nodeSortRank(node: NodeRecord): number {
  if (node.status === "online") {
    return isLocalMachine(node) ? 0 : 1;
  }
  if (node.status === "draining") return 2;
  return 3;
}

/**
 * Deterministic ordering for multi-machine provider navigation:
 * local online host -> remote online hosts -> draining -> offline/incompatible.
 */
export function sortProviderNodes(nodes: NodeRecord[]): NodeRecord[] {
  return [...nodes].sort((a, b) => {
    const rankDiff = nodeSortRank(a) - nodeSortRank(b);
    if (rankDiff !== 0) return rankDiff;
    return a.name.localeCompare(b.name);
  });
}

/**
 * Returns the cached catalog entries for a given node, falling back to the
 * active global `agents` list when the node matches the active/default node.
 */
export function getAgentsForNode(
  nodeId: string,
  agentsByNode: Record<string, AgentCatalogEntry[]>,
  fallbackAgents: AgentCatalogEntry[],
  fallbackNodeId: string | null,
): AgentCatalogEntry[] {
  const cached = agentsByNode[nodeId];
  if (cached) return cached;
  if (fallbackNodeId && nodeId === fallbackNodeId) return fallbackAgents;
  return [];
}

/**
 * Counts enabled, configured providers across all online nodes.
 * Falls back to `fallbackAgents` before per-node caches are hydrated.
 */
export function countConfiguredProvidersAcrossNodes(
  nodes: NodeRecord[],
  agentsByNode: Record<string, AgentCatalogEntry[]>,
  fallbackAgents: AgentCatalogEntry[],
  activeNodeId?: string | null,
): number {
  const onlineNodes = nodes.filter((n) => n.status === "online");
  if (onlineNodes.length === 0) {
    return fallbackAgents.filter((a) => a.configured && a.enabled).length;
  }

  const fallbackNodeId = activeNodeId ?? resolveDefaultOnlineNodeId(nodes);
  let total = 0;
  let countedAny = false;

  for (const node of onlineNodes) {
    const entries = agentsByNode[node.id];
    if (entries) {
      total += entries.filter((a) => a.configured && a.enabled).length;
      countedAny = true;
    } else if (fallbackNodeId && node.id === fallbackNodeId && fallbackAgents.length > 0) {
      total += fallbackAgents.filter((a) => a.configured && a.enabled).length;
      countedAny = true;
    }
  }

  return countedAny ? total : fallbackAgents.filter((a) => a.configured && a.enabled).length;
}

/**
 * Computes the best initial selection when entering the Providers view or
 * reconciling after a node/provider disappears.
 */
export function resolveInitialProviderSelection(options: {
  sortedNodes: NodeRecord[];
  agentsByNode: Record<string, AgentCatalogEntry[]>;
  fallbackAgents: AgentCatalogEntry[];
  preferredNodeId: string | null;
}): ProviderSelection {
  const { sortedNodes, agentsByNode, fallbackAgents, preferredNodeId } = options;
  const defaultOnlineId = resolveDefaultOnlineNodeId(sortedNodes);
  const effectivePreferred = preferredNodeId ?? defaultOnlineId;

  // 1. If a preferred node is explicitly known, honor its first configured provider first.
  if (effectivePreferred) {
    const prefNode = sortedNodes.find((n) => n.id === effectivePreferred);
    if (prefNode) {
      if (prefNode.status !== "online") {
        return { kind: "machine", nodeId: prefNode.id };
      }
      const prefAgents = getAgentsForNode(
        prefNode.id,
        agentsByNode,
        fallbackAgents,
        defaultOnlineId,
      );
      const firstConfigured = prefAgents.find((a) => a.configured);
      if (firstConfigured) {
        return { kind: "agent", nodeId: prefNode.id, agentId: firstConfigured.id };
      }
      if (preferredNodeId) {
        // Explicit navigation to a specific empty node stays on that node.
        return { kind: "machine", nodeId: prefNode.id };
      }
    }
  }

  // 2. Otherwise, check other online nodes for an already-configured provider.
  for (const node of sortedNodes) {
    if (node.status !== "online") continue;
    const entries = getAgentsForNode(node.id, agentsByNode, fallbackAgents, defaultOnlineId);
    const firstConfigured = entries.find((a) => a.configured);
    if (firstConfigured) {
      return { kind: "agent", nodeId: node.id, agentId: firstConfigured.id };
    }
  }

  // 3. Fall back to the default online node's empty state, or first node, or global defaults.
  if (defaultOnlineId) {
    return { kind: "machine", nodeId: defaultOnlineId };
  }
  const firstNode = sortedNodes[0];
  if (firstNode) {
    return { kind: "machine", nodeId: firstNode.id };
  }
  return { kind: "defaults" };
}
