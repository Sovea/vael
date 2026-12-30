import type { ReviewRecord, RunRecord } from "@vael/shared";
import { describe, expect, it } from "vitest";
import { mountReviewState, reviewNeedsDecision } from "./reviews.js";

function review(patch: Partial<ReviewRecord>): ReviewRecord {
  return {
    id: "rev_1",
    taskId: "tsk_1",
    mountId: "mnt_1",
    mountSlug: "api",
    runId: "run_review_1",
    trigger: "auto",
    baseRef: "main",
    headSha: "a".repeat(40),
    commitCount: 1,
    reviewerFamily: "anthropic",
    implementerFamilies: ["openai"],
    crossFamily: true,
    verdict: null,
    findings: null,
    outcome: "pending",
    outcomeAt: null,
    handedRunId: null,
    createdAt: 1,
    completedAt: null,
    ...patch,
  };
}

function runsWith(entries: Array<[string, RunRecord["status"]]>): Map<string, RunRecord> {
  return new Map(entries.map(([id, status]) => [id, { id, status } as RunRecord]));
}

describe("review state for the diff panel", () => {
  const head = "b".repeat(40);

  it("offers a review only when HEAD moved past the last review that did not fail", () => {
    const base = { mountSlug: "api", headSha: head, commitCount: 2 };
    expect(mountReviewState({ ...base, reviews: [], runsById: new Map() })).toEqual({
      kind: "ready",
    });
    expect(mountReviewState({ ...base, commitCount: 0, reviews: [], runsById: new Map() })).toEqual(
      { kind: "no_commits" },
    );

    const done = review({ headSha: head, verdict: "clean", completedAt: 2 });
    expect(
      mountReviewState({
        ...base,
        reviews: [done],
        runsById: runsWith([["run_review_1", "completed"]]),
      }),
    ).toEqual({ kind: "reviewed", runId: "run_review_1" });

    // A failed review does not count, so the same HEAD can be reviewed again
    expect(
      mountReviewState({
        ...base,
        reviews: [done],
        runsById: runsWith([["run_review_1", "failed"]]),
      }),
    ).toEqual({ kind: "ready" });
  });

  it("points at a running review, also when its run is not loaded yet", () => {
    const live = review({ headSha: head });
    const base = { mountSlug: "api", headSha: head, commitCount: 1, reviews: [live] };
    expect(
      mountReviewState({ ...base, runsById: runsWith([["run_review_1", "running"]]) }),
    ).toEqual({ kind: "running", runId: "run_review_1" });
    expect(mountReviewState({ ...base, runsById: new Map() })).toEqual({
      kind: "running",
      runId: "run_review_1",
    });
    // Another repository's review is ignored
    expect(mountReviewState({ ...base, mountSlug: "web", runsById: new Map() })).toEqual({
      kind: "ready",
    });
  });

  it("disambiguates same-slug mounts across devices when mountId is provided", () => {
    const doneOnNodeA = review({
      id: "rev_a",
      mountId: "mnt_a",
      mountSlug: "api",
      headSha: head,
      verdict: "clean",
      completedAt: 2,
    });
    expect(
      mountReviewState({
        mountId: "mnt_a",
        mountSlug: "api",
        headSha: head,
        commitCount: 1,
        reviews: [doneOnNodeA],
        runsById: runsWith([["run_review_1", "completed"]]),
      }),
    ).toEqual({ kind: "reviewed", runId: "run_review_1" });
    expect(
      mountReviewState({
        mountId: "mnt_b",
        mountSlug: "api",
        headSha: head,
        commitCount: 1,
        reviews: [doneOnNodeA],
        runsById: runsWith([["run_review_1", "completed"]]),
      }),
    ).toEqual({ kind: "ready" });
  });

  it("asks for a decision only on unhandled non-empty findings", () => {
    expect(reviewNeedsDecision(review({ verdict: "issues", findings: "1. Bug here." }))).toBe(true);
    expect(
      reviewNeedsDecision(review({ verdict: "unknown", findings: "Potential edge case." })),
    ).toBe(true);
    expect(reviewNeedsDecision(review({ verdict: "unknown", findings: "" }))).toBe(false);
    expect(reviewNeedsDecision(review({ verdict: "issues", findings: null }))).toBe(false);
    expect(reviewNeedsDecision(review({ verdict: "clean", findings: "Looks good." }))).toBe(false);
    expect(reviewNeedsDecision(review({ verdict: null, findings: "Draft" }))).toBe(false);
    expect(
      reviewNeedsDecision(
        review({ verdict: "blocking", findings: "Must fix.", outcome: "dismissed" }),
      ),
    ).toBe(false);
  });
});
