import type { RepoEdgeRecord, RepoWithLocations } from "@vael/shared";

export interface SuggestedNeighborRepo {
  repo: RepoWithLocations;
  weight: number;
  badgeText: string;
}

/** Label for a co-change edge, e.g. "co-changed" or "co-changed ×3". */
export function formatCoChangeLabel(weight = 1): string {
  return weight > 1 ? `co-changed ×${weight}` : "co-changed";
}

function compareSuggestions(a: SuggestedNeighborRepo, b: SuggestedNeighborRepo): number {
  if (a.weight !== b.weight) return b.weight - a.weight;
  return a.repo.slug.localeCompare(b.repo.slug);
}

/**
 * Given a set of active repo slugs, find unmounted neighbor repos connected via co-change edges,
 * ranked by how many completed tasks changed them together.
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
      weight: edge.weight,
      badgeText: formatCoChangeLabel(edge.weight),
    };

    const existing = bestByNeighbor.get(neighborSlug);
    if (!existing || compareSuggestions(candidate, existing) < 0) {
      bestByNeighbor.set(neighborSlug, candidate);
    }
  }

  return Array.from(bestByNeighbor.values()).sort(compareSuggestions).slice(0, limit);
}
