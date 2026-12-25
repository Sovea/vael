import type { RunRecord, TaskDetail } from "@vael/shared";

export type SidebarTaskTone = "decision" | "active" | "unread" | "idle" | "failed" | "closed";

export interface SidebarTaskDisplay {
  tone: SidebarTaskTone;
  phaseLabel: string | null;
  phaseTone: "active" | "decision" | "unread" | "failed" | null;
  activeSubagentCount: number;
  queuedCount: number;
  liveElapsedSinceMs: number | null;
  activeRunIds: string[];
}

const WORKING_RUN_STATUSES = new Set<RunRecord["status"]>([
  "queued",
  "starting",
  "running",
  "waiting_children",
  "waiting_node",
]);

export function getActiveRuns(task: TaskDetail): RunRecord[] {
  return task.runs.filter((r) => WORKING_RUN_STATUSES.has(r.status));
}

export function isTaskWorking(task: TaskDetail): boolean {
  if (task.status === "completed" || task.status === "killed" || task.status === "failed") {
    return false;
  }
  return task.runs.some((r) => WORKING_RUN_STATUSES.has(r.status));
}

export function getBaseTaskTone(task: TaskDetail): Exclude<SidebarTaskTone, "unread"> {
  switch (task.status) {
    case "needs_decision":
      return "decision";
    case "failed":
      return "failed";
    case "completed":
    case "killed":
      return "closed";
    default:
      return isTaskWorking(task) ? "active" : "idle";
  }
}

export function deriveSidebarTaskDisplay(
  task: TaskDetail,
  options: {
    unreadCompleted?: boolean;
    showWorkingLabel?: boolean;
    showFailedLabel?: boolean;
  } = {},
): SidebarTaskDisplay {
  const { unreadCompleted = false, showWorkingLabel = true, showFailedLabel = true } = options;
  const activeRuns = getActiveRuns(task);
  const activeRunIds = activeRuns.map((r) => r.id);
  const activeSubagentCount = activeRuns.filter((r) => r.parentRunId !== null).length;
  const queuedCount = task.queuedMessages.length;

  const baseTone = getBaseTaskTone(task);
  const tone: SidebarTaskTone = baseTone === "idle" && unreadCompleted ? "unread" : baseTone;

  if (tone === "decision") {
    const pendingCount = task.decisions.filter((d) => d.status === "pending").length;
    const phaseLabel =
      pendingCount > 1
        ? `${pendingCount} decisions`
        : pendingCount === 1
          ? "1 decision"
          : "Needs decision";
    return {
      tone,
      phaseLabel,
      phaseTone: "decision",
      activeSubagentCount,
      queuedCount,
      liveElapsedSinceMs: null,
      activeRunIds,
    };
  }

  if (tone === "active") {
    const leadActive = activeRuns.find((r) => r.parentRunId === null) ?? activeRuns[0] ?? null;
    let startedAtMs: number | null = null;
    for (const run of activeRuns) {
      const candidate = run.startedAt ?? run.createdAt;
      if (candidate > 0 && (startedAtMs === null || candidate < startedAtMs)) {
        startedAtMs = candidate;
      }
    }

    let phaseLabel: string | null = null;
    if (leadActive?.status === "waiting_children") {
      phaseLabel = "Waiting on agents";
    } else if (leadActive?.status === "waiting_node") {
      phaseLabel = "Waiting on node";
    } else if (
      activeRuns.length > 0 &&
      activeRuns.every((r) => r.status === "queued" || r.status === "starting")
    ) {
      phaseLabel = "Starting";
    } else if (showWorkingLabel) {
      phaseLabel = "Running";
    }

    return {
      tone,
      phaseLabel,
      phaseTone: phaseLabel ? "active" : null,
      activeSubagentCount,
      queuedCount,
      liveElapsedSinceMs: startedAtMs,
      activeRunIds,
    };
  }

  if (tone === "unread") {
    return {
      tone,
      phaseLabel: "Done",
      phaseTone: "unread",
      activeSubagentCount: 0,
      queuedCount,
      liveElapsedSinceMs: null,
      activeRunIds: [],
    };
  }

  if (tone === "failed") {
    return {
      tone,
      phaseLabel: showFailedLabel ? "Failed" : null,
      phaseTone: showFailedLabel ? "failed" : null,
      activeSubagentCount: 0,
      queuedCount,
      liveElapsedSinceMs: null,
      activeRunIds: [],
    };
  }

  return {
    tone,
    phaseLabel: null,
    phaseTone: null,
    activeSubagentCount: 0,
    queuedCount,
    liveElapsedSinceMs: null,
    activeRunIds: [],
  };
}
