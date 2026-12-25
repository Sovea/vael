import type { TaskDetail } from "./domain.js";

export type TaskAttentionKind = "permission" | "decision";

export type TaskAttentionTone = "approval" | "decision";

export interface TaskAttentionReason {
  kind: TaskAttentionKind;
  count: number;
  /** True when concrete backing rows exist (e.g. hydrated decisions), false when inferred only from task status. */
  explicit: boolean;
}

export interface TaskAttentionMeta {
  /** Lower number = higher urgency when multiple blockers coexist. */
  priority: number;
  tone: TaskAttentionTone;
  cssColorVar: string;
  paletteHint: string;
  singleBannerTitle: string;
  reviewActionLabel: string;
  formatPhase: (count: number, explicit?: boolean) => string;
}

/**
 * Single declarative registry for every kind of human attention blocker.
 * Adding a new blocker kind only requires adding an entry here and extracting
 * its count in `deriveTaskAttention`; all UI surfaces read from this metadata.
 */
export const TASK_ATTENTION_META: Readonly<Record<TaskAttentionKind, TaskAttentionMeta>> = {
  permission: {
    priority: 0,
    tone: "approval",
    cssColorVar: "var(--status-approval)",
    paletteHint: "needs approval",
    singleBannerTitle: "Approval needed",
    reviewActionLabel: "Review approval",
    formatPhase: (count) => (count > 1 ? `${count} approvals` : "Needs approval"),
  },
  decision: {
    priority: 1,
    tone: "decision",
    cssColorVar: "var(--status-decision)",
    paletteHint: "needs decision",
    singleBannerTitle: "1 decision pending",
    reviewActionLabel: "Review decision",
    formatPhase: (count, explicit = true) =>
      count > 1 ? `${count} decisions` : explicit ? "1 decision" : "Needs decision",
  },
};

export interface TaskAttentionSummary {
  needsAttention: boolean;
  totalCount: number;
  permissionCount: number;
  decisionCount: number;
  /** Active blocker reasons ordered from highest urgency to lowest. */
  reasons: TaskAttentionReason[];
  /** Highest-urgency blocker kind, or null when no human attention is needed. */
  primaryKind: TaskAttentionKind | null;
}

export type TaskAttentionInput = Pick<TaskDetail, "status" | "decisions"> & {
  pendingPermissions?: TaskDetail["pendingPermissions"];
};

export function deriveTaskAttention(task: TaskAttentionInput): TaskAttentionSummary {
  if (task.status === "completed" || task.status === "killed") {
    return {
      needsAttention: false,
      totalCount: 0,
      permissionCount: 0,
      decisionCount: 0,
      reasons: [],
      primaryKind: null,
    };
  }

  const permissionCount = task.pendingPermissions?.length ?? 0;
  const pendingDecisionRows = (task.decisions ?? []).filter((d) => d.status === "pending").length;
  const decisionCount =
    pendingDecisionRows > 0 ? pendingDecisionRows : task.status === "needs_decision" ? 1 : 0;

  const reasons: TaskAttentionReason[] = [];
  if (permissionCount > 0) {
    reasons.push({ kind: "permission", count: permissionCount, explicit: true });
  }
  if (decisionCount > 0) {
    reasons.push({
      kind: "decision",
      count: decisionCount,
      explicit: pendingDecisionRows > 0,
    });
  }
  reasons.sort(
    (a, b) => TASK_ATTENTION_META[a.kind].priority - TASK_ATTENTION_META[b.kind].priority,
  );

  const totalCount = reasons.reduce((sum, r) => sum + r.count, 0);
  const primaryKind = reasons[0]?.kind ?? null;

  return {
    needsAttention: reasons.length > 0,
    totalCount,
    permissionCount,
    decisionCount,
    reasons,
    primaryKind,
  };
}

export function taskNeedsAttention(task: TaskAttentionInput): boolean {
  return deriveTaskAttention(task).needsAttention;
}

/** Formats all active attention reasons on a task into a concise joined phase label. */
export function formatAttentionPhase(attention: TaskAttentionSummary): string | null {
  if (attention.reasons.length === 0) return null;
  return attention.reasons
    .map((r) => TASK_ATTENTION_META[r.kind].formatPhase(r.count, r.explicit))
    .join(" · ");
}

/** Returns the highest-urgency attention kind across a collection of tasks, or null if none. */
export function getHighestAttentionKind(
  tasks: readonly TaskAttentionInput[],
): TaskAttentionKind | null {
  let best: TaskAttentionKind | null = null;
  let bestPriority = Number.POSITIVE_INFINITY;
  for (const task of tasks) {
    const primary = deriveTaskAttention(task).primaryKind;
    if (!primary) continue;
    const priority = TASK_ATTENTION_META[primary].priority;
    if (priority < bestPriority) {
      best = primary;
      bestPriority = priority;
      if (bestPriority === 0) break;
    }
  }
  return best;
}

/** Picks the most urgent task needing attention, preferring tasks other than `excludeTaskId`. */
export function pickPriorityAttentionTask<T extends TaskAttentionInput & { id: string }>(
  tasks: readonly T[],
  excludeTaskId?: string | null,
): T | null {
  let bestOther: T | null = null;
  let bestOtherPriority = Number.POSITIVE_INFINITY;
  let bestAny: T | null = null;
  let bestAnyPriority = Number.POSITIVE_INFINITY;

  for (const task of tasks) {
    const primary = deriveTaskAttention(task).primaryKind;
    if (!primary) continue;
    const priority = TASK_ATTENTION_META[primary].priority;
    if (priority < bestAnyPriority) {
      bestAny = task;
      bestAnyPriority = priority;
    }
    if (task.id !== excludeTaskId && priority < bestOtherPriority) {
      bestOther = task;
      bestOtherPriority = priority;
    }
  }
  return bestOther ?? bestAny;
}

/**
 * Counts badge-worthy human attention items across tasks: every pending permission request
 * plus one slot per task with pending decisions (matching the daemon push badge counter).
 */
export function countAttentionBadge(tasks: readonly TaskAttentionInput[]): number {
  let total = 0;
  for (const task of tasks) {
    const attention = deriveTaskAttention(task);
    if (!attention.needsAttention) continue;
    total += attention.permissionCount + (attention.decisionCount > 0 ? 1 : 0);
  }
  return total;
}
