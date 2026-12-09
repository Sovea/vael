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

function compareSuggestions(a: SuggestedNeighborRepo, b: SuggestedNeighborRepo): number {
  // Explicit contracts rank ahead of passive co-change history; within the same tier, higher weight wins.
  const aExplicit = a.relation !== "co_changes_with" ? 1 : 0;
  const bExplicit = b.relation !== "co_changes_with" ? 1 : 0;
  if (aExplicit !== bExplicit) return bExplicit - aExplicit;
  if (a.weight !== b.weight) return b.weight - a.weight;
  const prioDiff = RELATION_PRIORITY[b.relation] - RELATION_PRIORITY[a.relation];
  if (prioDiff !== 0) return prioDiff;
  return a.repo.slug.localeCompare(b.repo.slug);
}

/**
 * Given a set of active repo slugs, find unmounted neighbor repos connected via `repo_edges`,
 * ranked by explicit contract vs co-change, then observed weight.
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
    if (!existing || compareSuggestions(candidate, existing) < 0) {
      bestByNeighbor.set(neighborSlug, candidate);
    }
  }

  return Array.from(bestByNeighbor.values()).sort(compareSuggestions).slice(0, limit);
}
