import type { RunRecord } from "@vael/shared";

export interface GroupedRunChain {
  rootRunId: string;
  ts: number;
  run: RunRecord;
  attempts: [RunRecord, ...RunRecord[]];
  delegatedChildren: GroupedRunChain[];
}

export function groupRetryChains(runs: readonly RunRecord[]): Array<[RunRecord, ...RunRecord[]]> {
  const byId = new Map<string, RunRecord>();
  for (const r of runs) byId.set(r.id, r);

  const rootOf = (r: RunRecord): string => {
    let curr = r;
    const seen = new Set<string>([curr.id]);
    while (curr.retriedFromRunId && byId.has(curr.retriedFromRunId)) {
      const parent = byId.get(curr.retriedFromRunId);
      if (!parent || seen.has(parent.id)) break;
      seen.add(parent.id);
      curr = parent;
    }
    return curr.id;
  };

  const groups = new Map<string, [RunRecord, ...RunRecord[]]>();
  for (const r of runs) {
    const key = rootOf(r);
    const existing = groups.get(key);
    if (existing) {
      existing.push(r);
    } else {
      groups.set(key, [r]);
    }
  }
  return Array.from(groups.values());
}

/**
 * Groups visible runs into retry chains and attaches delegated child runs to their owning
 * parent chain (matching any attempt in the parent's retry chain) so subagents render inline
 * above the parent turn's final answer.
 *
 * - Adviser (`counsel`) runs are excluded because they render on `CounselCard`.
 * - Review (`review`) runs stay top-level because they evaluate commits after a turn finishes.
 * - Delegated children whose parent is not in `runs` (e.g. when filtering to one subagent in
 *   the squad strip or across a pagination boundary) remain top-level.
 */
export function groupRunsIntoTimelineTree(runs: readonly RunRecord[]): GroupedRunChain[] {
  const filtered = runs.filter((r) => r.triggerKind !== "counsel");
  const rawChains = groupRetryChains(filtered);

  const nodes: GroupedRunChain[] = rawChains.map((attempts) => ({
    rootRunId: attempts[0].id,
    ts: attempts[0].createdAt,
    run: attempts[attempts.length - 1] ?? attempts[0],
    attempts,
    delegatedChildren: [],
  }));

  const nodeByAttemptId = new Map<string, GroupedRunChain>();
  for (const node of nodes) {
    for (const attempt of node.attempts) {
      nodeByAttemptId.set(attempt.id, node);
    }
  }

  const topLevel: GroupedRunChain[] = [];
  for (const node of nodes) {
    const isDelegatedChild =
      Boolean(node.run.parentRunId) &&
      node.run.triggerKind !== "review" &&
      node.run.triggerKind !== "counsel";
    const parentId = node.attempts[0].parentRunId ?? node.run.parentRunId;
    const parentNode = isDelegatedChild && parentId ? nodeByAttemptId.get(parentId) : undefined;
    if (parentNode && parentNode !== node && !chainContainsRunId(node, parentNode.rootRunId)) {
      parentNode.delegatedChildren.push(node);
    } else {
      topLevel.push(node);
    }
  }

  const sortTree = (list: GroupedRunChain[]) => {
    list.sort((a, b) => a.ts - b.ts);
    for (const item of list) {
      if (item.delegatedChildren.length > 0) {
        sortTree(item.delegatedChildren);
      }
    }
  };
  sortTree(topLevel);

  return topLevel;
}

export function chainContainsRunId(chain: GroupedRunChain, runId: string): boolean {
  if (chain.attempts.some((a) => a.id === runId)) return true;
  return chain.delegatedChildren.some((child) => chainContainsRunId(child, runId));
}
