import type { RepoEdgeRecord, RepoRelationKind, RepoWithLocations } from "@vael/shared";

export interface SuggestedNeighborRepo {
  repo: RepoWithLocations;
  relation: RepoRelationKind;
  weight: number;
  note: string;
  badgeText: string;
}

const RELATION_LABELS: Record<RepoRelationKind, string> = {
  depends_on: "depends on",
  consumes_api: "consumes API",
  shares_contract: "shared contract",
  co_changes_with: "co-changed",
};

export function formatRelationLabel(relation: RepoRelationKind, weight = 1): string {
  if (relation === "co_changes_with" && weight > 1) {
    return `co-changed ×${weight}`;
  }
  return RELATION_LABELS[relation] ?? relation;
}

const RELATION_PRIORITY: Record<RepoRelationKind, number> = {
  consumes_api: 4,
  shares_contract: 3,
  depends_on: 2,
  co_changes_with: 1,
};

/**
 * Given a set of active repo slugs, find unmounted neighbor repos connected via `repo_edges`,
 * ranked by semantic relation priority and historical co-change weight.
 */
export function computeRelatedRepoSuggestions(
  activeSlugs: readonly string[],
  allRepos: readonly RepoWithLocations[],
  allEdges: readonly RepoEdgeRecord[],
  limit = 3,
): SuggestedNeighborRepo[] {
  if (activeSlugs.length === 0 || allEdges.length === 0) return [];

  const activeSet = new Set(activeSlugs);
  const repoBySlug = new Map(allRepos.map((r) => [r.slug, r]));
  const bestByNeighbor = new Map<string, SuggestedNeighborRepo>();

  for (const edge of allEdges) {
    let neighborSlug: string | null = null;
    if (activeSet.has(edge.sourceSlug) && !activeSet.has(edge.targetSlug)) {
      neighborSlug = edge.targetSlug;
    } else if (activeSet.has(edge.targetSlug) && !activeSet.has(edge.sourceSlug)) {
      neighborSlug = edge.sourceSlug;
    }
    if (!neighborSlug) continue;

    const neighborRepo = repoBySlug.get(neighborSlug);
    if (!neighborRepo) continue;

    const candidate: SuggestedNeighborRepo = {
      repo: neighborRepo,
      relation: edge.relation,
      weight: edge.weight,
      note: edge.note,
      badgeText: formatRelationLabel(edge.relation, edge.weight),
    };

    const existing = bestByNeighbor.get(neighborSlug);
    if (!existing) {
      bestByNeighbor.set(neighborSlug, candidate);
    } else {
      const candScore = RELATION_PRIORITY[candidate.relation] * 100 + candidate.weight;
      const existScore = RELATION_PRIORITY[existing.relation] * 100 + existing.weight;
      if (candScore > existScore) {
        bestByNeighbor.set(neighborSlug, candidate);
      }
    }
  }

  return Array.from(bestByNeighbor.values())
    .sort((a, b) => {
      const scoreDiff =
        RELATION_PRIORITY[b.relation] * 100 +
        b.weight -
        (RELATION_PRIORITY[a.relation] * 100 + a.weight);
      if (scoreDiff !== 0) return scoreDiff;
      return a.repo.slug.localeCompare(b.repo.slug);
    })
    .slice(0, limit);
}
