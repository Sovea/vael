import type { RunRole, RunStatus, TaskStatus } from "@vael/shared";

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
