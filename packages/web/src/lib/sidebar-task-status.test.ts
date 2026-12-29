import type {
  DecisionRecord,
  PendingPermissionRequest,
  QueuedMessageRecord,
  RunRecord,
  TaskDetail,
} from "@vael/shared";
import { describe, expect, it } from "vitest";
import { deriveSidebarTaskDisplay, isTaskWorking } from "./sidebar-task-status.js";

function makeRun(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    id: "run_1",
    taskId: "tsk_1",
    nodeId: "node_local",
    parentRunId: null,
    retriedFromRunId: null,
    steeredFromRunId: null,
    supersededByRewindId: null,
    alias: "lead",
    role: "lead",
    triggerKind: "user",
    profileId: null,
    agentId: "claude-code",
    model: "claude-sonnet",
    routingSource: "user_selected",
    routingReason: null,
    permissionMode: "auto_edits",
    readOnly: false,
    providerOptions: {},
    prompt: "test",
    attachments: [],
    cwdScope: ".",
    status: "running",
    providerSessionId: null,
    providerCursorBefore: null,
    currentDispatchId: null,
    waitingForRunIds: [],
    summary: null,
    interruptedReason: null,
    errorMessage: null,
    tokenUsage: null,
    createdAt: 10_000,
    startedAt: 11_000,
    endedAt: null,
    ...overrides,
  };
}

function makeTask(overrides: Partial<TaskDetail> = {}): TaskDetail {
  return {
    id: "tsk_1",
    title: "Test task",
    titleSource: "heuristic",
    titleVersion: 1,
    specMd: "",
    status: "active",
    preferredNodeId: "node_local",
    defaultAgentId: null,
    defaultModel: null,
    queuePausedReason: null,
    createdAt: 10_000,
    updatedAt: 20_000,
    closedAt: null,
    mounts: [],
    portLeases: [],
    runs: [],
    decisions: [],
    pendingPermissions: [],
    pendingElicitations: [],
    artifacts: [],
    rewinds: [],
    reviews: [],
    counsels: [],
    queuedMessages: [],
    ...overrides,
  };
}

describe("sidebar-task-status", () => {
  it("reports running phase, subagent counts, queued messages, and earliest start timestamp", () => {
    const task = makeTask({
      runs: [
        makeRun({ id: "run_lead", status: "running", startedAt: 12_000 }),
        makeRun({ id: "run_c1", parentRunId: "run_lead", status: "running", startedAt: 15_000 }),
        makeRun({ id: "run_c2", parentRunId: "run_lead", status: "starting", startedAt: 16_000 }),
      ],
      queuedMessages: [{ id: "q1" } as QueuedMessageRecord],
    });

    expect(isTaskWorking(task)).toBe(true);
    const display = deriveSidebarTaskDisplay(task);
    expect(display.tone).toBe("active");
    expect(display.phaseLabel).toBe("Running");
    expect(display.activeSubagentCount).toBe(2);
    expect(display.queuedCount).toBe(1);
    expect(display.liveElapsedSinceMs).toBe(12_000);
    expect(display.activeRunIds).toEqual(["run_lead", "run_c1", "run_c2"]);
  });

  it("distinguishes starting, waiting_children, and waiting_node stages", () => {
    const startingTask = makeTask({
      runs: [makeRun({ status: "starting", startedAt: null, createdAt: 9_000 })],
    });
    expect(deriveSidebarTaskDisplay(startingTask).phaseLabel).toBe("Starting");
    expect(deriveSidebarTaskDisplay(startingTask).liveElapsedSinceMs).toBe(9_000);

    const waitingChildrenTask = makeTask({
      runs: [
        makeRun({ id: "run_lead", status: "waiting_children", startedAt: 11_000 }),
        makeRun({ id: "run_c1", parentRunId: "run_lead", status: "running", startedAt: 14_000 }),
      ],
    });
    const wcDisplay = deriveSidebarTaskDisplay(waitingChildrenTask, { showWorkingLabel: false });
    expect(wcDisplay.phaseLabel).toBe("Waiting on agents");
    expect(wcDisplay.activeSubagentCount).toBe(1);

    const waitingNodeTask = makeTask({
      runs: [makeRun({ status: "waiting_node", startedAt: 11_000 })],
    });
    expect(deriveSidebarTaskDisplay(waitingNodeTask).phaseLabel).toBe("Waiting on node");
  });

  it("shows decision count for needs_decision tasks", () => {
    const task = makeTask({
      status: "needs_decision",
      decisions: [
        { id: "d1", status: "pending" } as DecisionRecord,
        { id: "d2", status: "pending" } as DecisionRecord,
        { id: "d3", status: "answered" } as DecisionRecord,
      ],
    });
    const display = deriveSidebarTaskDisplay(task);
    expect(display.tone).toBe("decision");
    expect(display.phaseLabel).toBe("2 decisions");
    expect(display.phaseTone).toBe("decision");
  });

  it("surfaces unread completed state on idle tasks until cleared", () => {
    const idleTask = makeTask({
      runs: [makeRun({ status: "completed", endedAt: 18_000 })],
    });
    const unread = deriveSidebarTaskDisplay(idleTask, { unreadCompleted: true });
    expect(unread.tone).toBe("unread");
    expect(unread.phaseLabel).toBe("Done");
    expect(unread.phaseTone).toBe("unread");

    const read = deriveSidebarTaskDisplay(idleTask, { unreadCompleted: false });
    expect(read.tone).toBe("idle");
    expect(read.phaseLabel).toBeNull();
  });

  it("surfaces live tool approval state with amber tone while preserving working state and Stop capability", () => {
    const perm: PendingPermissionRequest = {
      requestId: "perm_1",
      taskId: "tsk_1",
      runId: "run_1",
      nodeId: "node_local",
      toolTitle: "Run command",
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      createdAt: 15_000,
    };
    const task = makeTask({
      status: "active",
      runs: [makeRun({ id: "run_1", status: "running", startedAt: 12_000 })],
      pendingPermissions: [perm],
    });

    // Orthogonality: task is still working (so it never falsely triggers unreadCompleted)
    // and retains activeRunIds so hover quick action stays Stop instead of Archive.
    expect(isTaskWorking(task)).toBe(true);
    const display = deriveSidebarTaskDisplay(task);
    expect(display.tone).toBe("approval");
    expect(display.phaseTone).toBe("approval");
    expect(display.phaseLabel).toBe("Needs approval");
    expect(display.attentionTier).toBe("blocked");
    expect(display.whyNow).toBe("Run command");
    expect(display.activeRunIds).toEqual(["run_1"]);
    expect(display.liveElapsedSinceMs).toBe(12_000);

    const multiPermAndDecision = makeTask({
      status: "needs_decision",
      runs: [makeRun({ id: "run_1", status: "running", startedAt: 12_000 })],
      decisions: [{ id: "d1", status: "pending" } as DecisionRecord],
      pendingPermissions: [perm, { ...perm, requestId: "perm_2" }],
    });
    const combined = deriveSidebarTaskDisplay(multiPermAndDecision);
    expect(combined.tone).toBe("approval");
    expect(combined.phaseLabel).toBe("2 approvals · 1 decision");
  });

  it("surfaces manual blocking reviews under results tier without marking task failed", () => {
    const task = makeTask({
      status: "active",
      reviews: [
        {
          id: "rev_1",
          taskId: "tsk_1",
          mountId: "mnt_1",
          mountSlug: "vael",
          runId: "run_rev",
          trigger: "manual",
          baseRef: "main",
          headSha: "1234567",
          commitCount: 1,
          reviewerFamily: "openai",
          implementerFamilies: ["anthropic"],
          crossFamily: true,
          verdict: "blocking",
          findings: "Missing null guard causes crash.",
          outcome: "pending",
          outcomeAt: null,
          handedRunId: null,
          createdAt: 10_000,
          completedAt: 12_000,
        },
      ],
    });
    const display = deriveSidebarTaskDisplay(task);
    expect(display.tone).toBe("failed");
    expect(display.attentionTier).toBe("results");
    expect(display.whyNow).toBe("vael · blocking findings");
  });
});
