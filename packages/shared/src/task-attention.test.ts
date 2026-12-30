import { describe, expect, it } from "vitest";
import type {
  CounselRecord,
  DecisionRecord,
  PendingPermissionRequest,
  ReviewRecord,
  RunRecord,
} from "./domain.js";
import {
  countAttentionBadge,
  deriveTaskAttention,
  formatAttentionPhase,
  getHighestAttentionKind,
  pickPriorityAttentionTask,
  sortTasksByAttention,
  TASK_ATTENTION_META,
  taskNeedsAttention,
} from "./task-attention.js";

function makePermission(
  id: string,
  overrides: Partial<PendingPermissionRequest> = {},
): PendingPermissionRequest {
  return {
    requestId: id,
    taskId: "tsk_1",
    runId: "run_1",
    nodeId: "node_local",
    toolTitle: "Bash",
    rawInput: { command: "git push --force-with-lease" },
    options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    createdAt: 1000,
    ...overrides,
  };
}

function makeReview(overrides: Partial<ReviewRecord> = {}): ReviewRecord {
  return {
    id: "rev_1",
    taskId: "tsk_1",
    mountId: "mnt_1",
    mountSlug: "live-addon",
    runId: "run_rev_1",
    trigger: "manual",
    baseRef: "main",
    headSha: "abc1234",
    commitCount: 2,
    reviewerFamily: "openai",
    implementerFamilies: ["anthropic"],
    crossFamily: true,
    verdict: "blocking",
    findings: "- Drops legacy handshake header causing 401 on v2.4 gateways.",
    outcome: "pending",
    outcomeAt: null,
    handedRunId: null,
    createdAt: 1000,
    completedAt: 2000,
    ...overrides,
  };
}

function makeCounsel(overrides: Partial<CounselRecord> = {}): CounselRecord {
  return {
    id: "cns_1",
    taskId: "tsk_1",
    targetRunId: "run_lead_1",
    question: "Versioned cache keys vs Redis Pub/Sub?",
    outcome: "pending",
    outcomeAt: null,
    weighedRunId: null,
    weighedRunStatus: null,
    position: null,
    conclusion: null,
    createdAt: 1000,
    answers: [
      {
        id: "cna_1",
        runId: "run_adv_1",
        family: "anthropic",
        agentId: "claude-acp",
        model: "claude-opus",
        status: "completed",
        answer: "Use versioned keys.",
        errorMessage: null,
        completedAt: 2000,
      },
      {
        id: "cna_2",
        runId: "run_adv_2",
        family: "google",
        agentId: "gemini",
        model: "gemini-pro",
        status: "completed",
        answer: "Versioned keys with short TTL.",
        errorMessage: null,
        completedAt: 2100,
      },
    ],
    ...overrides,
  };
}

describe("task-attention", () => {
  it("prioritizes live tool permissions over decisions and extracts why-now + anchors", () => {
    const summary = deriveTaskAttention({
      status: "needs_decision",
      decisions: [
        {
          id: "d1",
          runId: "run_dec_1",
          title: "Keep legacy IPC v1?",
          contextMd: "Old clients remain in canary.",
          status: "pending",
        } as DecisionRecord,
      ],
      pendingPermissions: [makePermission("p1"), makePermission("p2")],
    });

    expect(summary.needsAttention).toBe(true);
    expect(summary.isBlocked).toBe(true);
    expect(summary.tier).toBe("blocked");
    expect(summary.totalCount).toBe(3);
    expect(summary.permissionCount).toBe(2);
    expect(summary.decisionCount).toBe(1);
    expect(summary.primaryKind).toBe("permission");
    expect(summary.primaryReason?.whyNow).toBe("Bash: git push --force-with-lease");
    expect(summary.primaryReason?.anchor).toEqual({
      kind: "permission",
      id: "p1",
      runId: "run_1",
    });
    expect(summary.reasons[1]?.whyNow).toBe("Keep legacy IPC v1?");
    expect(summary.reasons[1]?.anchor).toEqual({
      kind: "decision",
      id: "d1",
      runId: "run_dec_1",
    });
    expect(formatAttentionPhase(summary)).toBe("2 approvals · 1 decision");
    expect(TASK_ATTENTION_META.permission.tone).toBe("approval");
    expect(
      taskNeedsAttention({
        status: "active",
        decisions: [],
        pendingPermissions: [makePermission("p1")],
      }),
    ).toBe(true);
  });

  it("falls back to implicit decision reason when task status is needs_decision without hydrated rows", () => {
    const summary = deriveTaskAttention({
      status: "needs_decision",
      decisions: [],
      pendingPermissions: [],
    });

    expect(summary.needsAttention).toBe(true);
    expect(summary.isBlocked).toBe(true);
    expect(summary.tier).toBe("blocked");
    expect(summary.totalCount).toBe(1);
    expect(summary.permissionCount).toBe(0);
    expect(summary.decisionCount).toBe(1);
    expect(summary.primaryKind).toBe("decision");
    expect(summary.reasons[0]?.explicit).toBe(false);
    expect(formatAttentionPhase(summary)).toBe("Needs decision");
  });

  it("classifies stagnation, failed runs, blocking reviews, ready counsels, and review notes in Unblock-First order", () => {
    const stagnated = deriveTaskAttention({
      status: "failed",
      consecutiveFailures: 3,
      runs: [
        {
          id: "run_fail_3",
          parentRunId: null,
          supersededByRewindId: null,
          triggerKind: "user",
          status: "failed",
          errorMessage: "signtool.exe exited with code 1",
        } as RunRecord,
      ],
    });
    expect(stagnated.primaryKind).toBe("stagnation");
    expect(stagnated.tier).toBe("blocked");
    expect(stagnated.primaryReason?.whyNow).toBe("3 consecutive failed runs");
    expect(stagnated.primaryReason?.anchor).toEqual({
      kind: "run",
      id: "run_fail_3",
      runId: "run_fail_3",
    });

    const blockingRev = deriveTaskAttention({
      status: "active",
      reviews: [makeReview({ verdict: "blocking" })],
    });
    expect(blockingRev.needsAttention).toBe(true);
    expect(blockingRev.isBlocked).toBe(false);
    expect(blockingRev.tier).toBe("results");
    expect(blockingRev.primaryKind).toBe("review_blocking");
    expect(blockingRev.primaryReason?.whyNow).toBe("live-addon · blocking findings");
    expect(blockingRev.primaryReason?.detail).toContain("Drops legacy handshake header");
    expect(blockingRev.primaryReason?.anchor).toEqual({
      kind: "review",
      id: "rev_1",
      runId: "run_rev_1",
    });

    const counselReady = deriveTaskAttention({
      status: "active",
      counsels: [makeCounsel()],
    });
    expect(counselReady.tier).toBe("results");
    expect(counselReady.primaryKind).toBe("counsel_ready");
    expect(counselReady.primaryReason?.whyNow).toBe("2 advisers replied");
    expect(counselReady.primaryReason?.anchor).toEqual({
      kind: "counsel",
      id: "cns_1",
      runId: "run_lead_1",
    });

    // Clean or dismissed reviews and still-working counsels do not surface attention
    expect(
      deriveTaskAttention({
        status: "active",
        reviews: [
          makeReview({ verdict: "clean" }),
          makeReview({ id: "rev_2", outcome: "dismissed" }),
        ],
        counsels: [
          makeCounsel({
            answers: [
              {
                ...makeCounsel().answers[0],
                status: "running",
                answer: null,
              } as CounselRecord["answers"][number],
            ],
          }),
        ],
      }).needsAttention,
    ).toBe(false);

    // Unblock-First sort order across all 7 kinds
    const sorted = sortTasksByAttention([
      { id: "t_issues", status: "active" as const, reviews: [makeReview({ verdict: "issues" })] },
      { id: "t_counsel", status: "active" as const, counsels: [makeCounsel()] },
      {
        id: "t_blocking",
        status: "active" as const,
        reviews: [makeReview({ verdict: "blocking" })],
      },
      { id: "t_failed", status: "failed" as const, consecutiveFailures: 1 },
      { id: "t_stag", status: "failed" as const, consecutiveFailures: 3 },
      { id: "t_dec", status: "needs_decision" as const, decisions: [] },
      { id: "t_perm", status: "active" as const, pendingPermissions: [makePermission("p1")] },
    ]);
    expect(sorted.map((t) => t.id)).toEqual([
      "t_perm",
      "t_dec",
      "t_stag",
      "t_failed",
      "t_blocking",
      "t_counsel",
      "t_issues",
    ]);
  });

  it("returns no attention for closed tasks", () => {
    const summary = deriveTaskAttention({
      status: "completed",
      decisions: [{ id: "d1", status: "pending" } as DecisionRecord],
      pendingPermissions: [makePermission("p1")],
      reviews: [makeReview()],
    });
    expect(summary.needsAttention).toBe(false);
    expect(summary.primaryKind).toBeNull();
    expect(formatAttentionPhase(summary)).toBeNull();
  });

  it("resolves highest urgency kind and picks priority non-selected attention task", () => {
    const decisionTask = {
      id: "tsk_dec",
      status: "needs_decision" as const,
      decisions: [{ id: "d1", status: "pending" } as DecisionRecord],
      pendingPermissions: [],
    };
    const approvalTask = {
      id: "tsk_perm",
      status: "active" as const,
      decisions: [],
      pendingPermissions: [makePermission("p1")],
    };

    expect(getHighestAttentionKind([decisionTask])).toBe("decision");
    expect(getHighestAttentionKind([decisionTask, approvalTask])).toBe("permission");
    expect(pickPriorityAttentionTask([decisionTask, approvalTask], "tsk_dec")?.id).toBe("tsk_perm");
    expect(pickPriorityAttentionTask([decisionTask, approvalTask], "tsk_perm")?.id).toBe("tsk_dec");
  });

  it("counts only permissions and decisions toward OS badges (zero noise from reviews/counsel/failures)", () => {
    const count = countAttentionBadge([
      {
        status: "needs_decision",
        decisions: [
          { id: "d1", status: "pending" } as DecisionRecord,
          { id: "d2", status: "pending" } as DecisionRecord,
        ],
        pendingPermissions: [],
      },
      {
        status: "active",
        decisions: [],
        pendingPermissions: [makePermission("p1"), makePermission("p2")],
      },
      {
        status: "failed",
        consecutiveFailures: 3,
      },
      {
        status: "active",
        reviews: [makeReview({ verdict: "blocking" })],
        counsels: [makeCounsel()],
      },
    ]);
    expect(count).toBe(3);
  });

  it("surfaces pending run elicitations as blocked attention and counts them toward OS badges", () => {
    const summary = deriveTaskAttention({
      status: "active",
      decisions: [],
      pendingPermissions: [],
      pendingElicitations: [
        {
          requestId: "elc_1",
          taskId: "tsk_1",
          runId: "run_1",
          nodeId: "node_local",
          mode: "form",
          title: "Choose database",
          message: "Which database engine should be used?",
          fields: [],
          createdAt: 1000,
        },
      ],
    });

    expect(summary.needsAttention).toBe(true);
    expect(summary.isBlocked).toBe(true);
    expect(summary.tier).toBe("blocked");
    expect(summary.elicitationCount).toBe(1);
    expect(summary.primaryKind).toBe("elicitation");
    expect(summary.primaryReason?.whyNow).toBe("Choose database");
    expect(summary.primaryReason?.anchor).toEqual({
      kind: "elicitation",
      id: "elc_1",
      runId: "run_1",
    });
    expect(formatAttentionPhase(summary)).toBe("Needs input");
    expect(
      countAttentionBadge([
        {
          status: "active",
          pendingElicitations: [
            {
              requestId: "elc_1",
              taskId: "tsk_1",
              runId: "run_1",
              nodeId: "node_local",
              mode: "form",
              message: "Question",
              fields: [],
              createdAt: 1000,
            },
          ],
        },
      ]),
    ).toBe(1);
  });
});
