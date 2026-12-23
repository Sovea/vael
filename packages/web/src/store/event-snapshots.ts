import type { RunRecord, TaskDetail, VaelEvent } from "@vael/shared";

/**
 * Event types whose effect on client state is fully described by the attached task/run
 * snapshots. Anything else (mounts, decisions, artifacts, rewinds, …) still needs a refetch.
 */
const SNAPSHOT_COVERED_EVENT_TYPES = new Set([
  "task.created",
  "task.updated",
  "run.started",
  "run.completed",
  "run.failed",
  "run.cancelled",
  "run.suspended",
  "run.waiting_children",
  "run.children_settled",
]);

/** Per-run detail events: they never change task or run records. */
const DETAIL_EVENT_TYPES = new Set(["run.tool_use", "run.tool_result", "run.delta"]);

export function isDetailEventType(type: string): boolean {
  return DETAIL_EVENT_TYPES.has(type);
}

/** Stale details can still render while a refresh is pending, but cannot skip a fetch. */
export type TaskDetailCache = Record<string, true | "stale">;

export interface SnapshotApplyResult {
  tasks: TaskDetail[];
  /** True when the snapshots fully account for the event, so no refetch is needed. */
  complete: boolean;
}

/**
 * Pure reducer: folds the task/run snapshots of a live event into the task list. Tasks whose
 * detail is loaded keep their detail-only state (full run list, decisions, artifacts, rewinds).
 */
export function applyEventSnapshot(
  tasks: TaskDetail[],
  loadedTaskDetails: Readonly<TaskDetailCache>,
  event: VaelEvent,
): SnapshotApplyResult {
  const snapshot = event.snapshot;
  if (!snapshot) return { tasks, complete: false };
  let next = tasks;
  let complete = SNAPSHOT_COVERED_EVENT_TYPES.has(event.type);
  if (snapshot.task) {
    next = mergeTaskSnapshot(next, snapshot.task, Boolean(loadedTaskDetails[snapshot.task.id]));
  }
  if (snapshot.run) {
    const merged = mergeRunSnapshot(next, snapshot.run, loadedTaskDetails);
    next = merged.tasks;
    // A run the loaded detail does not know yet: refetch to get it with its run index entry.
    if (!merged.known) complete = false;
  }
  return { tasks: next, complete };
}

function mergeTaskSnapshot(
  tasks: TaskDetail[],
  summary: TaskDetail,
  detailLoaded: boolean,
): TaskDetail[] {
  const idx = tasks.findIndex((t) => t.id === summary.id);
  const prev = idx >= 0 ? tasks[idx] : undefined;
  if (!prev) return [summary, ...tasks];
  let merged: TaskDetail;
  if (detailLoaded) {
    const {
      runs: _runs,
      decisions: _decisions,
      artifacts: _artifacts,
      rewinds: _rewinds,
      reviews: _reviews,
      counsels: _counsels,
      runIndex: _runIndex,
      hasMoreRuns: _hasMoreRuns,
      totalRuns,
      ...record
    } = summary;
    const nextTotal = totalRuns ?? prev.totalRuns ?? prev.runs.length;
    merged = {
      ...prev,
      ...record,
      totalRuns: nextTotal,
      hasMoreRuns: nextTotal > prev.runs.length,
    };
  } else {
    merged = summary;
  }
  const next = tasks.slice();
  next[idx] = merged;
  return next;
}

function mergeRunSnapshot(
  tasks: TaskDetail[],
  run: RunRecord,
  loadedTaskDetails: Readonly<TaskDetailCache>,
): { tasks: TaskDetail[]; known: boolean } {
  const taskIdx = tasks.findIndex((t) => t.id === run.taskId);
  const task = taskIdx >= 0 ? tasks[taskIdx] : undefined;
  if (!task) return { tasks, known: false };
  const runIdx = task.runs.findIndex((r) => r.id === run.id);
  const prevRun = runIdx >= 0 ? task.runs[runIdx] : undefined;
  if (!prevRun) {
    // Summary tasks only list active/latest runs, which the task snapshot already replaced.
    return { tasks, known: !loadedTaskDetails[task.id] };
  }
  const runs = task.runs.slice();
  runs[runIdx] = { ...run, transcript: run.transcript ?? prevRun.transcript };
  return { tasks: replaceTask(tasks, taskIdx, { ...task, runs }), known: true };
}

/** Replaces one run (e.g. refetched with its transcript) wherever it is listed. */
export function replaceRun(tasks: TaskDetail[], run: RunRecord): TaskDetail[] {
  const taskIdx = tasks.findIndex((t) => t.id === run.taskId);
  const task = taskIdx >= 0 ? tasks[taskIdx] : undefined;
  if (!task) return tasks;
  const runIdx = task.runs.findIndex((r) => r.id === run.id);
  if (runIdx < 0) return tasks;
  const runs = task.runs.slice();
  runs[runIdx] = run;
  return replaceTask(tasks, taskIdx, { ...task, runs });
}

function replaceTask(tasks: TaskDetail[], idx: number, task: TaskDetail): TaskDetail[] {
  const next = tasks.slice();
  next[idx] = task;
  return next;
}

/**
 * Appends a live event to the client's event log, bounded globally and per task so one busy
 * task cannot evict the history of the others.
 */
export function appendEventBounded(
  events: VaelEvent[],
  event: VaelEvent,
  limits: { maxEvents: number; maxEventsPerTask: number },
): VaelEvent[] {
  // Snapshots are applied once; storing them would pin large records in memory.
  const { snapshot: _snapshot, ...stored } = event;
  const next =
    events.length >= limits.maxEvents ? events.slice(1 - limits.maxEvents) : events.slice();
  if (stored.taskId) {
    let count = 0;
    let oldestIdx = -1;
    for (let i = 0; i < next.length; i += 1) {
      if (next[i]?.taskId === stored.taskId) {
        if (oldestIdx < 0) oldestIdx = i;
        count += 1;
      }
    }
    if (count >= limits.maxEventsPerTask && oldestIdx >= 0) next.splice(oldestIdx, 1);
  }
  next.push(stored);
  return next;
}
