import type { TaskDetail } from "@vael/shared";

export interface TaskCloseNavigationCandidate {
  id: string;
  status: TaskDetail["status"];
  updatedAt: number;
}

export type PostCloseNavigationDecision =
  | { kind: "stay" }
  | { kind: "select_task"; taskId: string }
  | { kind: "new_task" };

function isOpenTaskStatus(status: TaskDetail["status"]): boolean {
  return status !== "completed" && status !== "killed";
}

/**
 * Resolves where the workspace stage should navigate after a task is archived, killed, or deleted.
 *
 * - If the closed task is not the currently selected task, stay put (`{ kind: "stay" }`).
 * - Otherwise, prefer the immediately adjacent remaining open task in the current visible
 *   sidebar order (next item, or previous item if closing the last visible row) so multi-task
 *   triage keeps visual continuity without jumping back to an empty New Task screen.
 * - If no visible filtered open tasks remain, fall back to the most recently updated global open
 *   task; if no open tasks exist at all, navigate to the New Task home (`{ kind: "new_task" }`).
 */
export function resolvePostCloseNavigation(options: {
  selectedTaskId: string | null;
  closedTaskId: string;
  allTasks: readonly TaskCloseNavigationCandidate[];
  orderedVisibleOpenIds?: readonly string[];
}): PostCloseNavigationDecision {
  const { selectedTaskId, closedTaskId, allTasks, orderedVisibleOpenIds } = options;
  if (!selectedTaskId || selectedTaskId !== closedTaskId) {
    return { kind: "stay" };
  }

  const openTaskById = new Map<string, TaskCloseNavigationCandidate>();
  for (const task of allTasks) {
    if (task.id !== closedTaskId && isOpenTaskStatus(task.status)) {
      openTaskById.set(task.id, task);
    }
  }

  if (orderedVisibleOpenIds && orderedVisibleOpenIds.length > 0) {
    const closedIdx = orderedVisibleOpenIds.indexOf(closedTaskId);
    if (closedIdx >= 0) {
      // Prefer the item directly below the closed row; if it was last, pick the item directly above.
      for (let i = closedIdx + 1; i < orderedVisibleOpenIds.length; i += 1) {
        const candidateId = orderedVisibleOpenIds[i];
        if (candidateId && openTaskById.has(candidateId)) {
          return { kind: "select_task", taskId: candidateId };
        }
      }
      for (let i = closedIdx - 1; i >= 0; i -= 1) {
        const candidateId = orderedVisibleOpenIds[i];
        if (candidateId && openTaskById.has(candidateId)) {
          return { kind: "select_task", taskId: candidateId };
        }
      }
    } else {
      for (const candidateId of orderedVisibleOpenIds) {
        if (openTaskById.has(candidateId)) {
          return { kind: "select_task", taskId: candidateId };
        }
      }
    }
  }

  // Fallback: pick the most recently updated remaining open task globally.
  let latest: TaskCloseNavigationCandidate | null = null;
  for (const candidate of openTaskById.values()) {
    if (!latest || candidate.updatedAt > latest.updatedAt) {
      latest = candidate;
    }
  }
  if (latest) {
    return { kind: "select_task", taskId: latest.id };
  }

  return { kind: "new_task" };
}
