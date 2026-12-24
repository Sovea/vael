import type { RunRecord } from "@vael/shared";
import { describe, expect, it } from "vitest";
import { chainContainsRunId, groupRunsIntoTimelineTree } from "./timeline-grouping.js";

function makeRun(patch: Partial<RunRecord> & { id: string; createdAt: number }): RunRecord {
  return {
    taskId: "tsk_1",
    parentRunId: null,
    retriedFromRunId: null,
    steeredFromRunId: null,
    supersededByRewindId: null,
    profileId: null,
    nodeId: "node_local",
    alias: "lead",
    role: "lead",
    triggerKind: "user",
    agentId: "codex-acp",
    model: "gpt-6.3-astra",
    permissionMode: "auto_edits",
    readOnly: false,
    providerOptions: {},
    cwdScope: ".",
    prompt: "Implement feature",
    status: "completed",
    currentDispatchId: "disp_1",
    providerSessionId: null,
    providerCursorBefore: null,
    routingSource: "user_selected",
    routingReason: null,
    summary: null,
    errorMessage: null,
    interruptedReason: null,
    waitingForRunIds: [],
    tokenUsage: null,
    transcript: null,
    attachments: [],
    startedAt: patch.createdAt,
    endedAt: patch.createdAt + 1000,
    ...patch,
  };
}

describe("groupRunsIntoTimelineTree", () => {
  it("inlines delegated child chains inside their parent turn even across retry chains", () => {
    const leadAttempt1 = makeRun({
      id: "run_lead_1",
      createdAt: 100,
      status: "failed",
    });
    const workerAttempt1 = makeRun({
      id: "run_worker_1",
      parentRunId: "run_lead_1",
      alias: "integration-hub",
      role: "worker",
      triggerKind: "delegation",
      createdAt: 120,
      status: "failed",
    });
    const workerAttempt2 = makeRun({
      id: "run_worker_2",
      parentRunId: "run_lead_1",
      retriedFromRunId: "run_worker_1",
      alias: "integration-hub",
      role: "worker",
      triggerKind: "delegation",
      createdAt: 200,
      status: "completed",
    });
    const leadAttempt2 = makeRun({
      id: "run_lead_2",
      retriedFromRunId: "run_lead_1",
      createdAt: 300,
      status: "completed",
    });
    const reviewRun = makeRun({
      id: "run_review_1",
      parentRunId: "run_lead_2",
      alias: "review:vael",
      role: "reviewer",
      triggerKind: "review",
      createdAt: 400,
    });
    const counselRun = makeRun({
      id: "run_counsel_1",
      parentRunId: "run_lead_2",
      alias: "counsel:google",
      role: "reviewer",
      triggerKind: "counsel",
      createdAt: 450,
    });

    const tree = groupRunsIntoTimelineTree([
      leadAttempt1,
      workerAttempt1,
      workerAttempt2,
      leadAttempt2,
      reviewRun,
      counselRun,
    ]);

    // Top level has only the Lead turn and the trailing Review card (counsel is excluded, worker is inlined)
    expect(tree.map((n) => n.rootRunId)).toEqual(["run_lead_1", "run_review_1"]);
    const leadNode = tree[0];
    expect(leadNode?.run.id).toBe("run_lead_2");
    expect(leadNode?.delegatedChildren).toHaveLength(1);
    expect(leadNode?.delegatedChildren[0]?.rootRunId).toBe("run_worker_1");
    expect(leadNode?.delegatedChildren[0]?.run.id).toBe("run_worker_2");

    // Jump-to-run finds delegated children inside the parent turn
    expect(leadNode && chainContainsRunId(leadNode, "run_worker_2")).toBe(true);
    expect(leadNode && chainContainsRunId(leadNode, "run_review_1")).toBe(false);
  });

  it("supports nested grandchildren and falls back to top-level when filtering to one subagent", () => {
    const lead = makeRun({ id: "run_lead", createdAt: 100 });
    const child = makeRun({
      id: "run_child",
      parentRunId: "run_lead",
      alias: "worker-a",
      role: "worker",
      triggerKind: "delegation",
      createdAt: 150,
    });
    const grandchild = makeRun({
      id: "run_grandchild",
      parentRunId: "run_child",
      alias: "worker-b",
      role: "worker",
      triggerKind: "delegation",
      createdAt: 180,
    });

    const fullTree = groupRunsIntoTimelineTree([lead, child, grandchild]);
    expect(fullTree).toHaveLength(1);
    expect(fullTree[0]?.delegatedChildren[0]?.rootRunId).toBe("run_child");
    expect(fullTree[0]?.delegatedChildren[0]?.delegatedChildren[0]?.rootRunId).toBe(
      "run_grandchild",
    );

    // Orphaned child (e.g. parent outside pagination window) stays visible at top level
    const orphanedTree = groupRunsIntoTimelineTree([child]);
    expect(orphanedTree.map((n) => n.rootRunId)).toEqual(["run_child"]);
  });
});
