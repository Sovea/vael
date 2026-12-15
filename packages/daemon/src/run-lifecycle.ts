import { type RunRole, type RunStatus, type TaskStatus, VaelError } from "@vael/shared";

/**
 * Single source of truth for Run / Task lifecycle rules shared by every code path that settles a
 * run (agent finished, agent error, dispatch failure, node interruption, cancellation, task close).
 */

/** Statuses in which a run still owns (or is about to own) a live agent process. */
export const LIVE_RUN_STATUSES = ["queued", "starting", "running"] as const satisfies RunStatus[];

/** Statuses in which a run is suspended without a process but has not settled yet. */
export const SUSPENDED_RUN_STATUSES = [
  "waiting_decision",
  "waiting_children",
] as const satisfies RunStatus[];

/** Final run statuses. A run in one of these never transitions again. */
export const TERMINAL_RUN_STATUSES = [
  "completed",
  "failed",
  "cancelled",
] as const satisfies RunStatus[];

/** Final task statuses. */
export const CLOSED_TASK_STATUSES = ["completed", "killed"] as const satisfies TaskStatus[];

export function isLiveRunStatus(status: string): boolean {
  return (LIVE_RUN_STATUSES as readonly string[]).includes(status);
}

export function isTerminalRunStatus(status: string): boolean {
  return (TERMINAL_RUN_STATUSES as readonly string[]).includes(status);
}

export function isClosedTaskStatus(status: string): boolean {
  return (CLOSED_TASK_STATUSES as readonly string[]).includes(status);
}

export type TerminalRunStatus = (typeof TERMINAL_RUN_STATUSES)[number];

/**
 * Column patch applied whenever a run reaches a terminal status: the dispatch fence and the
 * run-scoped MCP token are always cleared together so no stale worker or token can act on it.
 */
export function terminalRunPatch(
  status: TerminalRunStatus,
  now: number,
): {
  status: TerminalRunStatus;
  currentDispatchId: null;
  runTokenHash: null;
  waitingForRunIdsJson: string;
  endedAt: number;
} {
  return {
    status,
    currentDispatchId: null,
    runTokenHash: null,
    waitingForRunIdsJson: "[]",
    endedAt: now,
  };
}

/**
 * Task status to apply after a run fails or is interrupted, or `null` to leave the task untouched.
 *
 * Only a lead run failure fails the task, and only while the task is `active`: a worker failure is
 * reported back to its parent run (which decides what to do next), and a task that is waiting on a
 * human decision, already under review, or closed keeps its status.
 */
export function taskStatusAfterRunFailure(input: {
  role: RunRole | string;
  taskStatus: TaskStatus | string;
}): "failed" | null {
  if (input.role !== "lead") return null;
  if (input.taskStatus !== "active") return null;
  return "failed";
}

const RUN_ACTIVE_TARGETS = [
  "running",
  "waiting_decision",
  "waiting_children",
  "completed",
  "failed",
  "cancelled",
] as const satisfies RunStatus[];

/**
 * Legal run status transitions. Terminal statuses have no outgoing edges; self-edges are only
 * allowed where a duplicate signal is expected (a repeated `started` while already running).
 */
export const RUN_TRANSITIONS: Readonly<Record<RunStatus, readonly RunStatus[]>> = {
  queued: ["starting", "running", "failed", "cancelled"],
  starting: RUN_ACTIVE_TARGETS,
  running: RUN_ACTIVE_TARGETS,
  waiting_decision: ["completed", "failed", "cancelled"],
  waiting_children: ["completed", "failed", "cancelled"],
  waiting_node: ["queued", "starting", "failed", "cancelled"],
  completed: [],
  failed: [],
  cancelled: [],
};

const OPEN_TASK_STATUSES = [
  "active",
  "needs_decision",
  "ready_for_review",
  "idle",
  "failed",
] as const satisfies TaskStatus[];
const ANY_TASK_TARGET = [...OPEN_TASK_STATUSES, "completed", "killed"] as const;

/**
 * Legal task status transitions. A task's attention status moves freely while it is open (agents
 * and humans can always re-activate, ask, or hand back for review); closing is final.
 */
export const TASK_TRANSITIONS: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = {
  active: ANY_TASK_TARGET,
  needs_decision: ANY_TASK_TARGET,
  ready_for_review: ANY_TASK_TARGET,
  idle: ANY_TASK_TARGET,
  failed: ANY_TASK_TARGET,
  completed: [],
  killed: [],
};

export function canTransitionRun(from: string, to: RunStatus): boolean {
  return (RUN_TRANSITIONS[from as RunStatus] ?? []).includes(to);
}

export function canTransitionTask(from: string, to: TaskStatus): boolean {
  return (TASK_TRANSITIONS[from as TaskStatus] ?? []).includes(to);
}

export function assertRunTransition(runId: string, from: string, to: RunStatus): void {
  if (!canTransitionRun(from, to)) {
    throw new VaelError(
      "INVALID_TRANSITION",
      `Run '${runId}' cannot transition from '${from}' to '${to}'`,
      { runId, from, to },
    );
  }
}

export function assertTaskTransition(taskId: string, from: string, to: TaskStatus): void {
  if (!canTransitionTask(from, to)) {
    throw new VaelError(
      "INVALID_TRANSITION",
      `Task '${taskId}' cannot transition from '${from}' to '${to}'`,
      { taskId, from, to },
    );
  }
}
