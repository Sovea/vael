import dagre from "@dagrejs/dagre";
import type { RepoEdgeRecord } from "@vael/shared";

export type TopologyDirection = "LR" | "TB";

export interface LayoutNodeInput {
  id: string;
  width: number;
  height: number;
}

export interface LayoutEdgeInput {
  source: string;
  target: string;
}

export interface NodePosition {
  x: number;
  y: number;
}

/**
 * Deterministic DAG layout using @dagrejs/dagre for connected components,
 * plus a clean multi-column architectural grid for isolated (edge-less) nodes.
 */
export function computeTopologyLayout(
  nodes: readonly LayoutNodeInput[],
  edges: readonly LayoutEdgeInput[],
  direction: TopologyDirection = "LR",
): Map<string, NodePosition> {
  const positions = new Map<string, NodePosition>();
  if (nodes.length === 0) return positions;

  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const connectedIds = new Set<string>();
  const validEdges: LayoutEdgeInput[] = [];

  for (const edge of edges) {
    if (edge.source === edge.target) continue;
    if (!nodeById.has(edge.source) || !nodeById.has(edge.target)) continue;
    connectedIds.add(edge.source);
    connectedIds.add(edge.target);
    validEdges.push(edge);
  }

  const connectedNodes = nodes.filter((n) => connectedIds.has(n.id));
  const isolatedNodes = nodes.filter((n) => !connectedIds.has(n.id));

  let maxConnectedY = 0;
  let minConnectedX = 0;

  if (connectedNodes.length > 0) {
    const g = new dagre.graphlib.Graph();
    g.setDefaultEdgeLabel(() => ({}));
    g.setGraph({
      rankdir: direction,
      nodesep: direction === "LR" ? 42 : 44,
      ranksep: direction === "LR" ? 116 : 86,
      marginx: 24,
      marginy: 24,
    });

    for (const n of connectedNodes) {
      g.setNode(n.id, { width: n.width, height: n.height });
    }
    for (const e of validEdges) {
      g.setEdge(e.source, e.target);
    }

    dagre.layout(g);

    let first = true;
    for (const n of connectedNodes) {
      const laidOut = g.node(n.id);
      if (!laidOut) continue;
      const x = Math.round(laidOut.x - n.width / 2);
      const y = Math.round(laidOut.y - n.height / 2);
      positions.set(n.id, { x, y });
      if (first) {
        minConnectedX = x;
        first = false;
      } else {
        minConnectedX = Math.min(minConnectedX, x);
      }
      maxConnectedY = Math.max(maxConnectedY, y + n.height);
    }
  }

  if (isolatedNodes.length > 0) {
    const cols =
      direction === "TB" ? 2 : Math.min(3, Math.max(2, Math.ceil(Math.sqrt(isolatedNodes.length))));
    const gapX = 36;
    const gapY = 26;
    const startX = connectedNodes.length > 0 ? minConnectedX : 24;
    const startY = connectedNodes.length > 0 ? maxConnectedY + 56 : 24;

    const cellW = Math.max(...isolatedNodes.map((n) => n.width), 220);
    const cellH = Math.max(...isolatedNodes.map((n) => n.height), 82);

    for (let i = 0; i < isolatedNodes.length; i++) {
      const n = isolatedNodes[i];
      if (!n) continue;
      const col = i % cols;
      const row = Math.floor(i / cols);
      positions.set(n.id, {
        x: Math.round(startX + col * (cellW + gapX)),
        y: Math.round(startY + row * (cellH + gapY)),
      });
    }
  }

  return positions;
}

export interface ImpactTraceResult {
  highlightedNodeIds: Set<string>;
  highlightedEdgeIds: Set<string>;
  upstreamIds: Set<string>;
  downstreamIds: Set<string>;
}

/**
 * Computes transitive upstream & downstream nodes and edges from a focused repository node.
 * Treats `co_changes_with` edges as bidirectional.
 */
export function computeImpactTrace(
  focusRepoId: string,
  edges: readonly RepoEdgeRecord[],
): ImpactTraceResult {
  const highlightedNodeIds = new Set<string>([focusRepoId]);
  const highlightedEdgeIds = new Set<string>();
  const upstreamIds = new Set<string>();
  const downstreamIds = new Set<string>();

  // Downstream BFS (following source -> target, plus bidirectional co_changes_with)
  const downQueue = [focusRepoId];
  const downVisited = new Set<string>([focusRepoId]);
  while (downQueue.length > 0) {
    const curr = downQueue.shift();
    if (!curr) continue;
    for (const edge of edges) {
      if (edge.sourceRepoId === curr && !downVisited.has(edge.targetRepoId)) {
        downVisited.add(edge.targetRepoId);
        downstreamIds.add(edge.targetRepoId);
        highlightedNodeIds.add(edge.targetRepoId);
        highlightedEdgeIds.add(edge.id);
        downQueue.push(edge.targetRepoId);
      } else if (
        edge.relation === "co_changes_with" &&
        edge.targetRepoId === curr &&
        !downVisited.has(edge.sourceRepoId)
      ) {
        downVisited.add(edge.sourceRepoId);
        downstreamIds.add(edge.sourceRepoId);
        highlightedNodeIds.add(edge.sourceRepoId);
        highlightedEdgeIds.add(edge.id);
        downQueue.push(edge.sourceRepoId);
      }
    }
  }

  // Upstream BFS (following target -> source)
  const upQueue = [focusRepoId];
  const upVisited = new Set<string>([focusRepoId]);
  while (upQueue.length > 0) {
    const curr = upQueue.shift();
    if (!curr) continue;
    for (const edge of edges) {
      if (edge.targetRepoId === curr && !upVisited.has(edge.sourceRepoId)) {
        upVisited.add(edge.sourceRepoId);
        upstreamIds.add(edge.sourceRepoId);
        highlightedNodeIds.add(edge.sourceRepoId);
        highlightedEdgeIds.add(edge.id);
        upQueue.push(edge.sourceRepoId);
      } else if (
        edge.relation === "co_changes_with" &&
        edge.sourceRepoId === curr &&
        !upVisited.has(edge.targetRepoId)
      ) {
        upVisited.add(edge.targetRepoId);
        upstreamIds.add(edge.targetRepoId);
        highlightedNodeIds.add(edge.targetRepoId);
        highlightedEdgeIds.add(edge.id);
        upQueue.push(edge.targetRepoId);
      }
    }
  }

  // Include direct edges between any pair of highlighted nodes so the trace reads cleanly
  for (const edge of edges) {
    if (
      (edge.sourceRepoId === focusRepoId || edge.targetRepoId === focusRepoId) &&
      highlightedNodeIds.has(edge.sourceRepoId) &&
      highlightedNodeIds.has(edge.targetRepoId)
    ) {
      highlightedEdgeIds.add(edge.id);
    }
  }

  return { highlightedNodeIds, highlightedEdgeIds, upstreamIds, downstreamIds };
}
