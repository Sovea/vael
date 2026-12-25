import { describe, expect, it } from "vitest";
import type { DecisionRecord, PendingPermissionRequest } from "./domain.js";
import {
  countAttentionBadge,
  deriveTaskAttention,
  formatAttentionPhase,
  getHighestAttentionKind,
  pickPriorityAttentionTask,
  TASK_ATTENTION_META,
  taskNeedsAttention,
} from "./task-attention.js";

function makePermission(id: string): PendingPermissionRequest {
  return {
    requestId: id,
    taskId: "tsk_1",
    runId: "run_1",
    nodeId: "node_local",
    toolTitle: "Run command",
    options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    createdAt: 1000,
  };
}

describe("task-attention", () => {
  it("prioritizes live tool permissions over decisions and formats ordered reasons", () => {
    const summary = deriveTaskAttention({
      status: "needs_decision",
      decisions: [{ id: "d1", status: "pending" } as DecisionRecord],
      pendingPermissions: [makePermission("p1"), makePermission("p2")],
    });

    expect(summary).toEqual({
      needsAttention: true,
      totalCount: 3,
      permissionCount: 2,
      decisionCount: 1,
      reasons: [
        { kind: "permission", count: 2, explicit: true },
        { kind: "decision", count: 1, explicit: true },
      ],
      primaryKind: "permission",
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

    expect(summary).toEqual({
      needsAttention: true,
      totalCount: 1,
      permissionCount: 0,
      decisionCount: 1,
      reasons: [{ kind: "decision", count: 1, explicit: false }],
      primaryKind: "decision",
    });
    expect(formatAttentionPhase(summary)).toBe("Needs decision");
  });

  it("returns no attention for closed tasks", () => {
    const summary = deriveTaskAttention({
      status: "completed",
      decisions: [{ id: "d1", status: "pending" } as DecisionRecord],
      pendingPermissions: [makePermission("p1")],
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

  it("computes consistent badge counts across permissions and decisions", () => {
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
        status: "active",
        decisions: [],
        pendingPermissions: [],
      },
    ]);
    expect(count).toBe(3);
  });
});
