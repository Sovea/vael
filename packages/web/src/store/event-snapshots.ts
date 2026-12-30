import type {
  ClientSyncDelta,
  PendingElicitationRequest,
  PendingPermissionRequest,
  RunIndexItem,
  RunRecord,
  TaskDetail,
  VaelEvent,
} from "@vael/shared";

export const OPTIMISTIC_RUN_ID_PREFIX = "opt_";
export const OPTIMISTIC_TASK_ID_PREFIX = "opt_tsk_";

export function isOptimisticRunId(runId: string): boolean {
  return runId.startsWith(OPTIMISTIC_RUN_ID_PREFIX);
}

export function isOptimisticTaskId(taskId: string): boolean {
  return taskId.startsWith(OPTIMISTIC_TASK_ID_PREFIX);
}

export function buildOptimisticTaskId(clientRequestId: string): string {
  return `${OPTIMISTIC_TASK_ID_PREFIX}${clientRequestId}`;
}

/**
 * Event types whose effect on client state is fully described by the attached task/run
 * snapshots. Anything else (mounts, decisions, artifacts, rewinds, …) still needs a refetch.
 */
const SNAPSHOT_COVERED_EVENT_TYPES = new Set([
  "task.created",
  "task.updated",
  "task.queue.updated",
  "run.started",
  "run.completed",
  "run.failed",
  "run.cancelled",
  "run.suspended",
  "run.waiting_children",
  "run.children_settled",
  "run.permission_mode_updated",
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
  /** Set when a `task.created` event reconciled an in-flight optimistic task placeholder. */
  reconciledTask?: { optimisticId: string; realId: string };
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
  let reconciledTask: { optimisticId: string; realId: string } | undefined;
  if (snapshot.task) {
    const clientRequestId =
      event.type === "task.created" && typeof event.payload?.clientRequestId === "string"
        ? event.payload.clientRequestId
        : null;
    const matchedOptTaskId = clientRequestId ? buildOptimisticTaskId(clientRequestId) : null;
    if (matchedOptTaskId && next.some((t) => t.id === matchedOptTaskId)) {
      next = reconcileOptimisticTask(next, matchedOptTaskId, snapshot.task);
      reconciledTask = { optimisticId: matchedOptTaskId, realId: snapshot.task.id };
    } else {
      next = mergeTaskSnapshot(next, snapshot.task, Boolean(loadedTaskDetails[snapshot.task.id]));
    }
  }
  if (snapshot.run) {
    const clientRequestId =
      typeof event.payload?.clientRequestId === "string" ? event.payload.clientRequestId : null;
    const merged = mergeRunSnapshot(next, snapshot.run, loadedTaskDetails, clientRequestId);
    next = merged.tasks;
    // A run the loaded detail does not know yet: refetch to get it with its run index entry.
    if (!merged.known) complete = false;
  }
  return { tasks: next, complete, ...(reconciledTask ? { reconciledTask } : {}) };
}

export function mergeTaskSnapshot(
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
    let mergedRuns = prev.runs;
    if (summary.runs.length > 0) {
      const summaryById = new Map(summary.runs.map((r) => [r.id, r]));
      let runsChanged = false;
      const updatedRuns = prev.runs.map((existing) => {
        const incoming = summaryById.get(existing.id);
        if (!incoming) return existing;
        const nextRun = mergeFresherRun(existing, incoming);
        if (
          nextRun.status !== existing.status ||
          nextRun.endedAt !== existing.endedAt ||
          nextRun.permissionMode !== existing.permissionMode
        ) {
          runsChanged = true;
          return nextRun;
        }
        return existing;
      });
      if (runsChanged) mergedRuns = updatedRuns;
    }
    merged = {
      ...prev,
      ...record,
      // A bot topic can stay in the detail cache while the inbox receives only
      // summaries. Keep its history, but replace stale pending decisions.
      ...(summary.botOrigin && {
        decisions: [
          ...prev.decisions.filter(
            (d) =>
              d.status !== "pending" && !summary.decisions.some((current) => current.id === d.id),
          ),
          ...summary.decisions,
        ],
      }),
      runs: mergedRuns,
      totalRuns: nextTotal,
      hasMoreRuns: nextTotal > mergedRuns.length,
    };
  } else {
    merged = { ...summary, runs: preserveOptimisticRuns(prev.runs, summary.runs) };
  }
  const next = tasks.slice();
  next[idx] = merged;
  return next;
}

const OPTIMISTIC_CLOCK_SKEW_MS = 15_000;

function matchesOptimisticUserRun(opt: RunRecord, real: RunRecord): boolean {
  if (!isOptimisticRunId(opt.id) || isOptimisticRunId(real.id)) return false;
  if ((opt.triggerKind ?? "user") !== "user" || (real.triggerKind ?? "user") !== "user") {
    return false;
  }
  if (opt.prompt !== real.prompt) return false;
  if ((opt.attachments?.length ?? 0) !== (real.attachments?.length ?? 0)) return false;
  return real.createdAt >= opt.createdAt - OPTIMISTIC_CLOCK_SKEW_MS;
}

function findMatchingOptimisticRunId(
  runs: readonly RunRecord[],
  realRun: RunRecord,
  clientRequestId?: string | null,
): string | null {
  if (
    clientRequestId &&
    isOptimisticRunId(clientRequestId) &&
    runs.some((r) => r.id === clientRequestId)
  ) {
    return clientRequestId;
  }
  const structural = runs.find((r) => matchesOptimisticUserRun(r, realRun));
  return structural ? structural.id : null;
}

function mergeRunSnapshot(
  tasks: TaskDetail[],
  run: RunRecord,
  loadedTaskDetails: Readonly<TaskDetailCache>,
  clientRequestId?: string | null,
): { tasks: TaskDetail[]; known: boolean } {
  const taskIdx = tasks.findIndex((t) => t.id === run.taskId);
  const task = taskIdx >= 0 ? tasks[taskIdx] : undefined;
  if (!task) return { tasks, known: false };
  const runIdx = task.runs.findIndex((r) => r.id === run.id);
  const prevRun = runIdx >= 0 ? task.runs[runIdx] : undefined;
  if (!prevRun) {
    const matchedOptId = findMatchingOptimisticRunId(task.runs, run, clientRequestId);
    if (matchedOptId) {
      return {
        tasks: reconcileOptimisticRun(tasks, task.id, matchedOptId, run),
        known: true,
      };
    }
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

/**
 * Applies a transient live run status update (e.g. `queued -> starting -> running`) without
 * ever regressing a run that has already moved further along its lifecycle.
 */
export function applyRunUpdate(tasks: TaskDetail[], run: RunRecord): TaskDetail[] {
  const taskIdx = tasks.findIndex((t) => t.id === run.taskId);
  const task = taskIdx >= 0 ? tasks[taskIdx] : undefined;
  if (!task) return tasks;
  const runIdx = task.runs.findIndex((r) => r.id === run.id);
  if (runIdx < 0) return tasks;
  const prevRun = task.runs[runIdx];
  if (!prevRun) return tasks;
  const mergedRun = mergeFresherRun(prevRun, run);
  if (
    mergedRun.status === prevRun.status &&
    mergedRun.providerSessionId === prevRun.providerSessionId &&
    mergedRun.endedAt === prevRun.endedAt &&
    mergedRun.permissionMode === prevRun.permissionMode
  ) {
    return tasks;
  }
  const runs = task.runs.slice();
  runs[runIdx] = mergedRun;
  return replaceTask(tasks, taskIdx, { ...task, runs });
}

/** Upserts a live pending permission request onto its owning task record. */
export function upsertTaskPermission(
  tasks: TaskDetail[],
  perm: PendingPermissionRequest,
): TaskDetail[] {
  const taskIdx = tasks.findIndex((t) => t.id === perm.taskId);
  const task = taskIdx >= 0 ? tasks[taskIdx] : undefined;
  if (!task) return tasks;
  const prev = task.pendingPermissions ?? [];
  const nextPerms = [...prev.filter((p) => p.requestId !== perm.requestId), perm];
  return replaceTask(tasks, taskIdx, { ...task, pendingPermissions: nextPerms });
}

/** Removes a resolved pending permission request from its owning task (or any task if omitted). */
export function removeTaskPermission(
  tasks: TaskDetail[],
  requestId: string,
  taskId?: string,
): TaskDetail[] {
  let changed = false;
  const next = tasks.map((task) => {
    if (taskId && task.id !== taskId) return task;
    const prev = task.pendingPermissions ?? [];
    if (!prev.some((p) => p.requestId === requestId)) return task;
    changed = true;
    return {
      ...task,
      pendingPermissions: prev.filter((p) => p.requestId !== requestId),
    };
  });
  return changed ? next : tasks;
}

/** Upserts a live pending elicitation request onto its owning task record. */
export function upsertTaskElicitation(
  tasks: TaskDetail[],
  elicitation: PendingElicitationRequest,
): TaskDetail[] {
  const taskIdx = tasks.findIndex((t) => t.id === elicitation.taskId);
  const task = taskIdx >= 0 ? tasks[taskIdx] : undefined;
  if (!task) return tasks;
  const prev = task.pendingElicitations ?? [];
  const nextElicitations = [
    ...prev.filter((e) => e.requestId !== elicitation.requestId),
    elicitation,
  ];
  return replaceTask(tasks, taskIdx, { ...task, pendingElicitations: nextElicitations });
}

/** Removes a resolved pending elicitation request from its owning task (or any task if omitted). */
export function removeTaskElicitation(
  tasks: TaskDetail[],
  requestId: string,
  taskId?: string,
): TaskDetail[] {
  let changed = false;
  const next = tasks.map((task) => {
    if (taskId && task.id !== taskId) return task;
    const prev = task.pendingElicitations ?? [];
    if (!prev.some((e) => e.requestId === requestId)) return task;
    changed = true;
    return {
      ...task,
      pendingElicitations: prev.filter((e) => e.requestId !== requestId),
    };
  });
  return changed ? next : tasks;
}

/** Inserts a client-side optimistic task immediately on submit so navigation happens at 0ms. */
export function appendOptimisticTask(tasks: TaskDetail[], task: TaskDetail): TaskDetail[] {
  if (tasks.some((t) => t.id === task.id)) return tasks;
  return [task, ...tasks];
}

const RUN_LIFECYCLE_RANK: Record<string, number> = {
  queued: 0,
  starting: 1,
  running: 2,
  waiting_decision: 3,
  waiting_children: 3,
  suspended: 4,
  completed: 5,
  failed: 5,
  cancelled: 5,
};

function mergeFresherRun(existing: RunRecord, incoming: RunRecord): RunRecord {
  const existingRank = RUN_LIFECYCLE_RANK[existing.status] ?? 0;
  const incomingRank = RUN_LIFECYCLE_RANK[incoming.status] ?? 0;
  if (existingRank > incomingRank) {
    return {
      ...incoming,
      ...existing,
      transcript: existing.transcript ?? incoming.transcript,
    };
  }
  return {
    ...existing,
    ...incoming,
    transcript: incoming.transcript ?? existing.transcript,
  };
}

/**
 * Replaces an optimistic task placeholder with the real server TaskDetail once `POST /api/tasks`
 * or a matching WebSocket `task.created` event arrives, without creating duplicate sidebar rows
 * or downgrading any fresher live run state already received over WebSocket.
 */
export function reconcileOptimisticTask(
  tasks: TaskDetail[],
  optimisticTaskId: string,
  realTask: TaskDetail,
): TaskDetail[] {
  const existingReal = tasks.find((t) => t.id === realTask.id);
  const existingOpt = tasks.find((t) => t.id === optimisticTaskId);

  let mergedReal: TaskDetail = realTask;
  if (existingReal) {
    const existingById = new Map(existingReal.runs.map((r) => [r.id, r]));
    const mergedRuns = realTask.runs.map((r) => {
      const prev = existingById.get(r.id);
      return prev ? mergeFresherRun(prev, r) : r;
    });
    for (const prev of existingReal.runs) {
      if (!isOptimisticRunId(prev.id) && !mergedRuns.some((r) => r.id === prev.id)) {
        mergedRuns.push(prev);
      }
    }
    mergedReal = {
      ...realTask,
      mounts:
        realTask.mounts.length >= existingReal.mounts.length
          ? realTask.mounts
          : existingReal.mounts,
      runs: mergedRuns,
      totalRuns: Math.max(
        realTask.totalRuns ?? mergedRuns.length,
        existingReal.totalRuns ?? 0,
        mergedRuns.length,
      ),
      updatedAt: Math.max(realTask.updatedAt, existingReal.updatedAt),
    };
  } else if (existingOpt && realTask.runs.length === 0 && existingOpt.runs.length > 0) {
    // Keep the optimistic queued run attached if a non-atomic `task.created` snapshot arrived
    // before the initial run was admitted, so the task stays in Running instead of flashing Idle.
    mergedReal = {
      ...realTask,
      runs: existingOpt.runs,
      totalRuns: Math.max(realTask.totalRuns ?? 0, existingOpt.runs.length),
    };
  }

  if (existingReal) {
    return tasks
      .filter((t) => t.id !== optimisticTaskId)
      .map((t) => (t.id === realTask.id ? mergedReal : t));
  }

  const optIdx = tasks.findIndex((t) => t.id === optimisticTaskId);
  if (optIdx >= 0) {
    return replaceTask(tasks, optIdx, mergedReal);
  }
  return [mergedReal, ...tasks];
}

/** Removes an optimistic task placeholder when `POST /api/tasks` fails. */
export function removeOptimisticTask(tasks: TaskDetail[], optimisticTaskId: string): TaskDetail[] {
  if (!tasks.some((t) => t.id === optimisticTaskId)) return tasks;
  return tasks.filter((t) => t.id !== optimisticTaskId);
}

/** Appends a client-side optimistic run immediately on send so the timeline updates at 0ms. */
export function appendOptimisticRun(tasks: TaskDetail[], run: RunRecord): TaskDetail[] {
  const taskIdx = tasks.findIndex((t) => t.id === run.taskId);
  const task = taskIdx >= 0 ? tasks[taskIdx] : undefined;
  if (!task) return tasks;
  if (task.runs.some((r) => r.id === run.id)) return tasks;
  const runs = [...task.runs, run];
  const totalRuns = Math.max((task.totalRuns ?? task.runs.length) + 1, runs.length);
  return replaceTask(tasks, taskIdx, {
    ...task,
    runs,
    totalRuns,
    updatedAt: Math.max(task.updatedAt, run.createdAt),
  });
}

/**
 * Replaces an optimistic run placeholder with the real server RunRecord once `startRun` resolves,
 * deduplicating cleanly if a WebSocket snapshot or refresh already inserted `realRun.id`.
 */
export function reconcileOptimisticRun(
  tasks: TaskDetail[],
  taskId: string,
  optimisticId: string,
  realRun: RunRecord,
): TaskDetail[] {
  const taskIdx = tasks.findIndex((t) => t.id === taskId);
  const task = taskIdx >= 0 ? tasks[taskIdx] : undefined;
  if (!task) return tasks;

  const hasReal = task.runs.some((r) => r.id === realRun.id);
  let runs: RunRecord[];
  if (hasReal) {
    runs = task.runs
      .filter((r) => r.id !== optimisticId)
      .map((r) =>
        r.id === realRun.id ? { ...realRun, transcript: realRun.transcript ?? r.transcript } : r,
      );
  } else {
    const optIdx = task.runs.findIndex((r) => r.id === optimisticId);
    if (optIdx >= 0) {
      runs = task.runs.slice();
      runs[optIdx] = realRun;
    } else {
      runs = [...task.runs, realRun];
    }
  }

  const nextRunIndex = task.runIndex
    ? task.runIndex.some((entry) => entry.id === realRun.id)
      ? task.runIndex
      : [
          ...task.runIndex,
          {
            id: realRun.id,
            parentRunId: realRun.parentRunId,
            retriedFromRunId: realRun.retriedFromRunId,
            steeredFromRunId: realRun.steeredFromRunId,
            profileId: realRun.profileId,
            alias: realRun.alias,
            role: realRun.role,
            triggerKind: realRun.triggerKind,
            agentId: realRun.agentId,
            model: realRun.model,
            cwdScope: realRun.cwdScope,
            status: realRun.status,
            promptPreview: realRun.prompt.trim().replace(/\s+/g, " ").slice(0, 180),
            replyPreview: "",
            hasDecision: false,
            createdAt: realRun.createdAt,
          },
        ]
    : task.runIndex;

  const totalRuns = Math.max(task.totalRuns ?? runs.length, runs.length);
  return replaceTask(tasks, taskIdx, {
    ...task,
    runs,
    runIndex: nextRunIndex,
    totalRuns,
    hasMoreRuns: totalRuns > runs.length,
    updatedAt: Math.max(task.updatedAt, realRun.createdAt),
  });
}

/** Removes an optimistic run placeholder when `startRun` fails so the composer can restore the draft. */
export function removeOptimisticRun(
  tasks: TaskDetail[],
  taskId: string,
  optimisticId: string,
): TaskDetail[] {
  const taskIdx = tasks.findIndex((t) => t.id === taskId);
  const task = taskIdx >= 0 ? tasks[taskIdx] : undefined;
  if (!task) return tasks;
  if (!task.runs.some((r) => r.id === optimisticId)) return tasks;
  const runs = task.runs.filter((r) => r.id !== optimisticId);
  const totalRuns = Math.max(runs.length, (task.totalRuns ?? task.runs.length) - 1);
  return replaceTask(tasks, taskIdx, {
    ...task,
    runs,
    totalRuns,
    hasMoreRuns: totalRuns > runs.length,
  });
}

/**
 * Preserves in-flight optimistic runs across concurrent server task refreshes,
 * while 1-to-1 consuming any optimistic placeholder whose real server run has
 * newly arrived in `nextRuns` (preventing duplicate user turns when a refresh
 * overtakes the `POST /runs` or `POST /steer` HTTP response).
 */
export function preserveOptimisticRuns(
  prevRuns: readonly RunRecord[] | undefined,
  nextRuns: RunRecord[],
): RunRecord[] {
  if (!prevRuns || prevRuns.length === 0) return nextRuns;

  const prevRealIds = new Set(prevRuns.filter((r) => !isOptimisticRunId(r.id)).map((r) => r.id));
  const newRealRuns = nextRuns.filter((r) => !isOptimisticRunId(r.id) && !prevRealIds.has(r.id));
  const consumedRealIds = new Set<string>();

  const optimistic: RunRecord[] = [];
  for (const prev of prevRuns) {
    if (!isOptimisticRunId(prev.id)) continue;
    if (nextRuns.some((n) => n.id === prev.id)) continue;
    const matchedReal = newRealRuns.find(
      (real) => !consumedRealIds.has(real.id) && matchesOptimisticUserRun(prev, real),
    );
    if (matchedReal) {
      consumedRealIds.add(matchedReal.id);
      continue;
    }
    optimistic.push(prev);
  }
  return optimistic.length > 0 ? [...nextRuns, ...optimistic] : nextRuns;
}

function toRunIndexItem(run: RunRecord, existing?: RunIndexItem): RunIndexItem {
  return {
    id: run.id,
    parentRunId: run.parentRunId,
    retriedFromRunId: run.retriedFromRunId,
    steeredFromRunId: run.steeredFromRunId,
    profileId: run.profileId,
    alias: run.alias,
    role: run.role,
    triggerKind: run.triggerKind,
    agentId: run.agentId,
    model: run.model,
    cwdScope: run.cwdScope,
    status: run.status,
    promptPreview: existing?.promptPreview ?? run.prompt.trim().replace(/\s+/g, " ").slice(0, 180),
    replyPreview: (run.summary ?? run.transcript?.assistantText ?? existing?.replyPreview ?? "")
      .trim()
      .replace(/\s+/g, " ")
      .slice(0, 180),
    hasDecision: existing?.hasDecision ?? false,
    createdAt: run.createdAt,
  };
}

function sameRequestList(
  a: readonly { requestId: string; runId: string; createdAt: number }[] | undefined,
  b: readonly { requestId: string; runId: string; createdAt: number }[],
): boolean {
  const left = a ?? [];
  if (left.length !== b.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const l = left[i];
    const r = b[i];
    if (!l || !r) return false;
    if (l.requestId !== r.requestId || l.runId !== r.runId || l.createdAt !== r.createdAt) {
      return false;
    }
  }
  return true;
}

export interface ApplyClientSyncDeltaInput {
  tasks: TaskDetail[];
  loadedTaskDetails: Readonly<TaskDetailCache>;
  selectedTaskId: string | null;
  pendingPermissions?: readonly PendingPermissionRequest[];
  pendingElicitations?: readonly PendingElicitationRequest[];
  delta?: ClientSyncDelta;
}

export interface ApplyClientSyncDeltaResult {
  tasks: TaskDetail[];
  loadedTaskDetails: TaskDetailCache;
  selectedTaskDeleted: boolean;
  needSelectedDetailRefresh: boolean;
  deletedTaskIds: string[];
}

/**
 * Pure reducer that folds a protocol v3 coalesced `hello` delta (changed task summaries,
 * deleted task IDs, surgical selected-task run updates, and authoritative in-memory pending
 * permissions) into the client store with minimal allocations and zero redundant refetches.
 */
export function applyClientSyncDelta(input: ApplyClientSyncDeltaInput): ApplyClientSyncDeltaResult {
  let nextTasks = input.tasks;
  let nextLoaded: TaskDetailCache = input.loadedTaskDetails as TaskDetailCache;
  let loadedCloned = false;
  const ensureMutableLoaded = (): TaskDetailCache => {
    if (!loadedCloned) {
      nextLoaded = { ...nextLoaded };
      loadedCloned = true;
    }
    return nextLoaded;
  };

  const deletedTaskIds = input.delta?.deletedTaskIds ?? [];
  let selectedTaskDeleted = false;

  if (deletedTaskIds.length > 0) {
    const deletedSet = new Set(deletedTaskIds);
    const filtered = nextTasks.filter((t) => !deletedSet.has(t.id));
    if (filtered.length !== nextTasks.length) {
      nextTasks = filtered;
    }
    for (const id of deletedSet) {
      if (id in nextLoaded) {
        delete ensureMutableLoaded()[id];
      }
      if (input.selectedTaskId === id) {
        selectedTaskDeleted = true;
      }
    }
  }

  const selectedDelta = input.delta?.selectedTask;
  const changedTasks = input.delta?.changedTasks ?? [];

  for (const summaryTask of changedTasks) {
    if (selectedDelta && summaryTask.id === selectedDelta.taskId) continue;
    const isDetailLoaded = Boolean(nextLoaded[summaryTask.id]);
    nextTasks = mergeTaskSnapshot(nextTasks, summaryTask, isDetailLoaded);
    if (nextLoaded[summaryTask.id] === true) {
      ensureMutableLoaded()[summaryTask.id] = "stale";
    }
  }

  let needSelectedDetailRefresh = false;
  if (selectedDelta && !selectedTaskDeleted) {
    const taskId = selectedDelta.taskId;
    const isDetailLoaded = Boolean(nextLoaded[taskId]);
    if (selectedDelta.taskSummary) {
      nextTasks = mergeTaskSnapshot(nextTasks, selectedDelta.taskSummary, isDetailLoaded);
    }

    if (isDetailLoaded && selectedDelta.updatedRuns.length > 0) {
      const taskIdx = nextTasks.findIndex((t) => t.id === taskId);
      const existingTask = taskIdx >= 0 ? nextTasks[taskIdx] : undefined;
      if (existingTask) {
        let runs = existingTask.runs.slice();
        const runIndex = existingTask.runIndex ? existingTask.runIndex.slice() : undefined;

        for (const incoming of selectedDelta.updatedRuns) {
          const runIdx = runs.findIndex((r) => r.id === incoming.id);
          if (runIdx >= 0) {
            const prevRun = runs[runIdx];
            runs[runIdx] = prevRun
              ? { ...incoming, transcript: incoming.transcript ?? prevRun.transcript }
              : incoming;
          } else {
            const matchedOptId = findMatchingOptimisticRunId(runs, incoming);
            if (matchedOptId) {
              runs = runs.filter((r) => r.id !== matchedOptId);
            }
            runs.push(incoming);
          }

          if (runIndex) {
            const idxPos = runIndex.findIndex((item) => item.id === incoming.id);
            if (idxPos >= 0) {
              runIndex[idxPos] = toRunIndexItem(incoming, runIndex[idxPos]);
            } else {
              runIndex.push(toRunIndexItem(incoming));
            }
          }
        }

        runs.sort((a, b) =>
          a.createdAt !== b.createdAt ? a.createdAt - b.createdAt : a.id.localeCompare(b.id),
        );
        if (runIndex) {
          runIndex.sort((a, b) =>
            a.createdAt !== b.createdAt ? a.createdAt - b.createdAt : a.id.localeCompare(b.id),
          );
        }

        const totalRuns = Math.max(
          selectedDelta.taskSummary?.totalRuns ?? existingTask.totalRuns ?? runs.length,
          runs.length,
        );
        nextTasks = replaceTask(nextTasks, taskIdx, {
          ...existingTask,
          runs,
          ...(runIndex ? { runIndex } : {}),
          totalRuns,
          hasMoreRuns: totalRuns > runs.length,
        });
      }
    }

    if (selectedDelta.detailInvalidated && isDetailLoaded) {
      ensureMutableLoaded()[taskId] = "stale";
      needSelectedDetailRefresh = true;
    }
  }

  if (input.pendingPermissions !== undefined) {
    const byTask = new Map<string, PendingPermissionRequest[]>();
    for (const perm of input.pendingPermissions) {
      const list = byTask.get(perm.taskId);
      if (list) {
        list.push(perm);
      } else {
        byTask.set(perm.taskId, [perm]);
      }
    }

    let permsChanged = false;
    const reconciled = nextTasks.map((t) => {
      const serverPerms = byTask.get(t.id) ?? [];
      if (sameRequestList(t.pendingPermissions, serverPerms)) {
        return t;
      }
      permsChanged = true;
      return { ...t, pendingPermissions: serverPerms };
    });
    if (permsChanged) {
      nextTasks = reconciled;
    }
  }

  if (input.pendingElicitations !== undefined) {
    const byTask = new Map<string, PendingElicitationRequest[]>();
    for (const elicit of input.pendingElicitations) {
      const list = byTask.get(elicit.taskId);
      if (list) {
        list.push(elicit);
      } else {
        byTask.set(elicit.taskId, [elicit]);
      }
    }

    let elicitsChanged = false;
    const reconciled = nextTasks.map((t) => {
      const serverElicits = byTask.get(t.id) ?? [];
      if (sameRequestList(t.pendingElicitations, serverElicits)) {
        return t;
      }
      elicitsChanged = true;
      return { ...t, pendingElicitations: serverElicits };
    });
    if (elicitsChanged) {
      nextTasks = reconciled;
    }
  }

  return {
    tasks: nextTasks,
    loadedTaskDetails: nextLoaded,
    selectedTaskDeleted,
    needSelectedDetailRefresh,
    deletedTaskIds,
  };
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
