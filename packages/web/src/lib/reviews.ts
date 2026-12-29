import type { ReviewRecord, RunRecord, RunStatus } from "@vael/shared";

/** A finished review whose findings still wait for the user to hand them over or dismiss them. */
export function reviewNeedsDecision(review: ReviewRecord): boolean {
  return (
    review.verdict !== null &&
    review.verdict !== "clean" &&
    review.outcome === "pending" &&
    Boolean(review.findings?.trim())
  );
}

const LIVE_REVIEW_STATUSES: readonly RunStatus[] = ["queued", "starting", "running"];

/** What the per-repository review control can offer right now. */
export type MountReviewState =
  | { kind: "ready" }
  | { kind: "running"; runId: string }
  | { kind: "reviewed"; runId: string }
  | { kind: "no_commits" };

/**
 * Mirrors the daemon's rules for starting a review: one review per repository at a time, and only
 * when HEAD moved past the last review that did not fail. A review run that is no longer loaded is
 * treated as finished once its result was recorded.
 */
export function mountReviewState(input: {
  mountSlug: string;
  mountId?: string;
  reviews: readonly ReviewRecord[];
  runsById: ReadonlyMap<string, RunRecord>;
  headSha: string | null;
  commitCount: number;
}): MountReviewState {
  const statusOf = (review: ReviewRecord): RunStatus =>
    input.runsById.get(review.runId)?.status ?? (review.completedAt ? "completed" : "running");
  let latest: ReviewRecord | null = null;
  for (const review of input.reviews) {
    const matchesMount = input.mountId
      ? review.mountId === input.mountId
      : review.mountSlug === input.mountSlug;
    if (!matchesMount) continue;
    const status = statusOf(review);
    if (status === "failed" || status === "cancelled") continue;
    if (!latest || review.createdAt >= latest.createdAt) latest = review;
  }
  if (latest && LIVE_REVIEW_STATUSES.includes(statusOf(latest))) {
    return { kind: "running", runId: latest.runId };
  }
  if (latest && input.headSha && latest.headSha === input.headSha) {
    return { kind: "reviewed", runId: latest.runId };
  }
  if (input.commitCount === 0) return { kind: "no_commits" };
  return { kind: "ready" };
}
