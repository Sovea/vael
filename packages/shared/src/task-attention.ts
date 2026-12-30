import type {
  CounselRecord,
  PendingElicitationRequest,
  PendingPermissionRequest,
  ReviewRecord,
  RunRecord,
  TaskDetail,
} from "./domain.js";
import { isSideRunTrigger } from "./domain.js";

export type TaskAttentionKind =
  | "permission"
  | "elicitation"
  | "decision"
  | "stagnation"
  | "failed"
  | "review_blocking"
  | "counsel_ready"
  | "review_issues";

/**
 * Splits human attention into two calm tiers:
 * - `blocked`: execution is paused or halted waiting on the user (highest urgency)
 * - `results`: user-requested manual reviews or counsel have returned (zero OS badge noise)
 */
export type TaskAttentionTier = "blocked" | "results";

export type TaskAttentionTone = "approval" | "decision" | "failed" | "active";

export interface TaskAttentionAnchor {
  kind: "permission" | "elicitation" | "decision" | "review" | "counsel" | "run";
  id: string;
  runId?: string | null;
}

export interface TaskAttentionI18nMeta {
  readonly key: string;
  readonly params?: Readonly<Record<string, string | number>>;
}

export interface TaskAttentionReason {
  kind: TaskAttentionKind;
  tier: TaskAttentionTier;
  count: number;
  /** True when concrete backing rows exist (e.g. hydrated decisions), false when inferred only from task status. */
  explicit: boolean;
  /** Concise single-line "Why now" explanation for sidebar rows, focus bar, and triage view. */
  whyNow: string | null;
  /** Optional structured i18n payload for rendering `whyNow` in the active UI locale. */
  whyNowI18n?: TaskAttentionI18nMeta | null;
  /** Secondary context detail line for the triage overview. */
  detail: string | null;
  /** Optional structured i18n payload for rendering `detail` in the active UI locale. */
  detailI18n?: TaskAttentionI18nMeta | null;
  /** Target element inside TaskDetailView for smooth jump-and-highlight focus. */
  anchor: TaskAttentionAnchor | null;
}

export interface TaskAttentionMeta {
  /** Lower number = higher urgency when multiple attention signals coexist (Unblock-First). */
  priority: number;
  tier: TaskAttentionTier;
  tone: TaskAttentionTone;
  /** True only when this signal should contribute to OS/PWA App Badge counts. */
  countsForBadge: boolean;
  shortLabel: string;
  cssColorVar: string;
  cssBgVar: string;
  paletteHint: string;
  singleBannerTitle: string;
  reviewActionLabel: string;
  formatPhase: (count: number, explicit?: boolean) => string;
}

/**
 * Single declarative registry for every kind of human attention signal.
 * Follows the Unblock-First ordering:
 *   Blocked (live process / suspended / failed): permission -> decision -> stagnation -> failed
 *   Results ready (user-requested, zero badge):  review_blocking -> counsel_ready -> review_issues
 */
export const TASK_ATTENTION_META: Readonly<Record<TaskAttentionKind, TaskAttentionMeta>> = {
  permission: {
    priority: 0,
    tier: "blocked",
    tone: "approval",
    countsForBadge: true,
    shortLabel: "Approval",
    cssColorVar: "var(--status-approval)",
    cssBgVar: "var(--status-approval-bg)",
    paletteHint: "needs approval",
    singleBannerTitle: "Approval needed",
    reviewActionLabel: "Review approval",
    formatPhase: (count) => (count > 1 ? `${count} approvals` : "Needs approval"),
  },
  elicitation: {
    priority: 1,
    tier: "blocked",
    tone: "decision",
    countsForBadge: true,
    shortLabel: "Input",
    cssColorVar: "var(--status-decision)",
    cssBgVar: "var(--status-decision-bg)",
    paletteHint: "needs input",
    singleBannerTitle: "Input needed",
    reviewActionLabel: "Answer question",
    formatPhase: (count) => (count > 1 ? `${count} questions` : "Needs input"),
  },
  decision: {
    priority: 2,
    tier: "blocked",
    tone: "decision",
    countsForBadge: true,
    shortLabel: "Decision",
    cssColorVar: "var(--status-decision)",
    cssBgVar: "var(--status-decision-bg)",
    paletteHint: "needs decision",
    singleBannerTitle: "1 decision pending",
    reviewActionLabel: "Review decision",
    formatPhase: (count, explicit = true) =>
      count > 1 ? `${count} decisions` : explicit ? "1 decision" : "Needs decision",
  },
  stagnation: {
    priority: 3,
    tier: "blocked",
    tone: "failed",
    countsForBadge: false,
    shortLabel: "Stagnated",
    cssColorVar: "var(--status-failed)",
    cssBgVar: "var(--status-failed-bg)",
    paletteHint: "stagnated",
    singleBannerTitle: "Execution stagnated",
    reviewActionLabel: "Inspect failure",
    formatPhase: (count) => `Stagnated (${count} fails)`,
  },
  failed: {
    priority: 4,
    tier: "blocked",
    tone: "failed",
    countsForBadge: false,
    shortLabel: "Failed",
    cssColorVar: "var(--status-failed)",
    cssBgVar: "var(--status-failed-bg)",
    paletteHint: "failed",
    singleBannerTitle: "Run failed",
    reviewActionLabel: "Inspect error",
    formatPhase: () => "Failed",
  },
  review_blocking: {
    priority: 5,
    tier: "results",
    tone: "failed",
    countsForBadge: false,
    shortLabel: "Blocking review",
    cssColorVar: "var(--status-failed)",
    cssBgVar: "var(--status-failed-bg)",
    paletteHint: "blocking review",
    singleBannerTitle: "Blocking review findings",
    reviewActionLabel: "Inspect review",
    formatPhase: (count) => (count > 1 ? `${count} blocking reviews` : "Blocking review"),
  },
  counsel_ready: {
    priority: 6,
    tier: "results",
    tone: "active",
    countsForBadge: false,
    shortLabel: "Counsel ready",
    cssColorVar: "var(--accent-theme)",
    cssBgVar: "var(--accent-theme-soft)",
    paletteHint: "counsel ready",
    singleBannerTitle: "Counsel answers ready",
    reviewActionLabel: "Review counsel",
    formatPhase: (count) => (count > 1 ? `${count} counsels ready` : "Counsel ready"),
  },
  review_issues: {
    priority: 7,
    tier: "results",
    tone: "approval",
    countsForBadge: false,
    shortLabel: "Review notes",
    cssColorVar: "var(--status-approval)",
    cssBgVar: "var(--status-approval-bg)",
    paletteHint: "review notes",
    singleBannerTitle: "Review findings ready",
    reviewActionLabel: "Inspect review",
    formatPhase: (count) => (count > 1 ? `${count} reviews` : "Review notes"),
  },
};

export interface TaskAttentionSummary {
  needsAttention: boolean;
  /** True when at least one `blocked` tier reason is active. */
  isBlocked: boolean;
  /** Tier of the highest-urgency reason, or null when calm. */
  tier: TaskAttentionTier | null;
  totalCount: number;
  permissionCount: number;
  elicitationCount: number;
  decisionCount: number;
  /** Active attention reasons ordered from highest urgency to lowest. */
  reasons: TaskAttentionReason[];
  /** Highest-urgency attention kind, or null when no human attention is needed. */
  primaryKind: TaskAttentionKind | null;
  /** Highest-urgency attention reason with `whyNow` & `anchor`, or null when calm. */
  primaryReason: TaskAttentionReason | null;
}

export type TaskAttentionInput = Pick<TaskDetail, "status"> & {
  decisions?: TaskDetail["decisions"];
  pendingPermissions?: TaskDetail["pendingPermissions"];
  pendingElicitations?: TaskDetail["pendingElicitations"];
  reviews?: TaskDetail["reviews"];
  counsels?: TaskDetail["counsels"];
  runs?: TaskDetail["runs"];
  consecutiveFailures?: number;
};

function clipLine(raw: string | null | undefined, maxChars = 110): string | null {
  if (!raw) return null;
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars - 1)}…` : cleaned;
}

function firstMeaningfulLine(raw: string | null | undefined, maxChars = 140): string | null {
  if (!raw) return null;
  const line = raw
    .split(/\r?\n/)
    .map((l) => l.replace(/^[-*#>\d.\s`]+/, "").trim())
    .find((l) => l.length > 0);
  return clipLine(line ?? raw, maxChars);
}

function extractPermissionCommandHint(perm: PendingPermissionRequest): string | null {
  const input = perm.rawInput;
  if (typeof input === "string") return clipLine(input, 96);
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const rec = input as Record<string, unknown>;
    for (const key of ["command", "cmd", "path", "filePath", "file", "url"]) {
      const val = rec[key];
      if (typeof val === "string" && val.trim()) {
        return clipLine(val, 96);
      }
    }
  }
  return null;
}

function isActionableReview(review: ReviewRecord): boolean {
  return (
    review.outcome === "pending" &&
    review.verdict !== null &&
    review.verdict !== "clean" &&
    Boolean(review.findings?.trim())
  );
}

function isReadyCounsel(counsel: CounselRecord, runsById: ReadonlyMap<string, RunRecord>): boolean {
  if (counsel.outcome !== "pending") return false;
  if (counsel.answers.length === 0) return false;
  let answered = 0;
  let working = 0;
  for (const a of counsel.answers) {
    if (a.answer !== null) {
      answered += 1;
    } else {
      const status = runsById.get(a.runId)?.status ?? a.status;
      if (status !== "failed" && status !== "cancelled") {
        working += 1;
      }
    }
  }
  return answered > 0 && working === 0;
}

function countTrailingFailuresFromRuns(runs: readonly RunRecord[] | undefined): number {
  if (!runs || runs.length === 0) return 0;
  const topLevel = runs.filter(
    (r) => !r.parentRunId && !r.supersededByRewindId && !isSideRunTrigger(r.triggerKind),
  );
  let count = 0;
  for (let i = topLevel.length - 1; i >= 0; i -= 1) {
    const r = topLevel[i];
    if (!r) continue;
    if (r.status === "failed") {
      count += 1;
    } else {
      break;
    }
  }
  return count;
}

function latestFailedTopLevelRun(runs: readonly RunRecord[] | undefined): RunRecord | null {
  if (!runs || runs.length === 0) return null;
  for (let i = runs.length - 1; i >= 0; i -= 1) {
    const r = runs[i];
    if (
      r &&
      !r.parentRunId &&
      !r.supersededByRewindId &&
      !isSideRunTrigger(r.triggerKind) &&
      r.status === "failed"
    ) {
      return r;
    }
  }
  return null;
}

export function deriveTaskAttention(task: TaskAttentionInput): TaskAttentionSummary {
  if (task.status === "completed" || task.status === "killed") {
    return {
      needsAttention: false,
      isBlocked: false,
      tier: null,
      totalCount: 0,
      permissionCount: 0,
      elicitationCount: 0,
      decisionCount: 0,
      reasons: [],
      primaryKind: null,
      primaryReason: null,
    };
  }

  const pendingPerms = task.pendingPermissions ?? [];
  const permissionCount = pendingPerms.length;
  const pendingElicitations = task.pendingElicitations ?? [];
  const elicitationCount = pendingElicitations.length;
  const pendingDecisions = (task.decisions ?? []).filter((d) => d.status === "pending");
  const pendingDecisionRows = pendingDecisions.length;
  const decisionCount =
    pendingDecisionRows > 0 ? pendingDecisionRows : task.status === "needs_decision" ? 1 : 0;

  const runsById = new Map<string, RunRecord>();
  for (const r of task.runs ?? []) {
    runsById.set(r.id, r);
  }

  const reasons: TaskAttentionReason[] = [];

  if (permissionCount > 0) {
    const first = pendingPerms[0];
    const cmdHint = first ? extractPermissionCommandHint(first) : null;
    const rawToolTitle = clipLine(first?.toolTitle, 64);
    const toolLabel = rawToolTitle ?? "Tool approval";
    reasons.push({
      kind: "permission",
      tier: "blocked",
      count: permissionCount,
      explicit: true,
      whyNow: cmdHint ? `${toolLabel}: ${cmdHint}` : toolLabel,
      whyNowI18n: rawToolTitle
        ? null
        : cmdHint
          ? null
          : { key: "tasks.attention.permission.toolFallback" },
      detail: cmdHint
        ? `${toolLabel} is waiting on live approval`
        : "Live agent run waiting on approval",
      detailI18n: cmdHint
        ? { key: "tasks.attention.permission.detailWithTool", params: { tool: toolLabel } }
        : { key: "tasks.attention.permission.detailDefault" },
      anchor: first ? { kind: "permission", id: first.requestId, runId: first.runId } : null,
    });
  }

  if (elicitationCount > 0) {
    const first: PendingElicitationRequest | undefined = pendingElicitations[0];
    const headline =
      clipLine(first?.title, 110) ??
      firstMeaningfulLine(first?.message, 110) ??
      clipLine(first?.fields[0]?.title, 110);
    const detail =
      first?.title && first.message
        ? firstMeaningfulLine(first.message, 140)
        : first?.description
          ? firstMeaningfulLine(first.description, 140)
          : first?.fields[0]?.title && first.fields[0].title !== headline
            ? clipLine(first.fields[0].title, 140)
            : null;
    reasons.push({
      kind: "elicitation",
      tier: "blocked",
      count: elicitationCount,
      explicit: true,
      whyNow: headline ?? "Waiting for your input",
      whyNowI18n: headline ? null : { key: "tasks.attention.elicitation.whyNowFallback" },
      detail: detail ?? "Live agent run waiting for your answer",
      detailI18n: detail ? null : { key: "tasks.attention.elicitation.detailDefault" },
      anchor: first ? { kind: "elicitation", id: first.requestId, runId: first.runId } : null,
    });
  }

  if (decisionCount > 0) {
    const first = pendingDecisions[0];
    const decisionTitle = clipLine(first?.title, 110);
    reasons.push({
      kind: "decision",
      tier: "blocked",
      count: decisionCount,
      explicit: pendingDecisionRows > 0,
      whyNow: decisionTitle ?? "Waiting for your decision",
      whyNowI18n: decisionTitle ? null : { key: "tasks.attention.decision.whyNowFallback" },
      detail: firstMeaningfulLine(first?.contextMd, 140),
      anchor: first ? { kind: "decision", id: first.id, runId: first.runId } : null,
    });
  }

  if (task.status === "failed") {
    const streak = Math.max(
      task.consecutiveFailures ?? 0,
      countTrailingFailuresFromRuns(task.runs),
    );
    const failedRun = latestFailedTopLevelRun(task.runs);
    const errSummary = clipLine(failedRun?.errorMessage, 140);
    if (streak >= 2) {
      reasons.push({
        kind: "stagnation",
        tier: "blocked",
        count: streak,
        explicit: true,
        whyNow: `${streak} consecutive failed runs`,
        whyNowI18n: { key: "tasks.attention.stagnation.whyNow", params: { count: streak } },
        detail: errSummary ?? "Repeated failures without recovery",
        detailI18n: errSummary ? null : { key: "tasks.attention.stagnation.detailFallback" },
        anchor: failedRun ? { kind: "run", id: failedRun.id, runId: failedRun.id } : null,
      });
    } else {
      reasons.push({
        kind: "failed",
        tier: "blocked",
        count: 1,
        explicit: Boolean(failedRun),
        whyNow: errSummary ?? "Latest run failed",
        whyNowI18n: errSummary ? null : { key: "tasks.attention.failed.whyNowFallback" },
        detail: failedRun?.interruptedReason ? `Interrupted: ${failedRun.interruptedReason}` : null,
        detailI18n: failedRun?.interruptedReason
          ? {
              key: "tasks.attention.failed.interruptedDetail",
              params: { reason: failedRun.interruptedReason },
            }
          : null,
        anchor: failedRun ? { kind: "run", id: failedRun.id, runId: failedRun.id } : null,
      });
    }
  }

  const actionableReviews = (task.reviews ?? []).filter(isActionableReview);
  const blockingReviews = actionableReviews.filter((r) => r.verdict === "blocking");
  const issueReviews = actionableReviews.filter((r) => r.verdict !== "blocking");

  if (blockingReviews.length > 0) {
    const first = blockingReviews[0];
    reasons.push({
      kind: "review_blocking",
      tier: "results",
      count: blockingReviews.length,
      explicit: true,
      whyNow: first ? `${first.mountSlug} · blocking findings` : "Blocking review findings",
      whyNowI18n: first
        ? { key: "tasks.attention.reviewBlocking.whyNow", params: { mountSlug: first.mountSlug } }
        : { key: "tasks.attention.reviewBlocking.whyNowFallback" },
      detail: firstMeaningfulLine(first?.findings, 140),
      anchor: first ? { kind: "review", id: first.id, runId: first.runId } : null,
    });
  }

  const readyCounsels = (task.counsels ?? []).filter((c) => isReadyCounsel(c, runsById));
  if (readyCounsels.length > 0) {
    const first = readyCounsels[0];
    const answeredCount = first ? first.answers.filter((a) => a.answer !== null).length : 0;
    reasons.push({
      kind: "counsel_ready",
      tier: "results",
      count: readyCounsels.length,
      explicit: true,
      whyNow:
        answeredCount > 0
          ? `${answeredCount} adviser${answeredCount === 1 ? "" : "s"} replied`
          : "Counsel answers ready",
      whyNowI18n: { key: "tasks.attention.counselReady.whyNow", params: { count: answeredCount } },
      detail: clipLine(first?.question, 140),
      anchor: first ? { kind: "counsel", id: first.id, runId: first.targetRunId } : null,
    });
  }

  if (issueReviews.length > 0) {
    const first = issueReviews[0];
    reasons.push({
      kind: "review_issues",
      tier: "results",
      count: issueReviews.length,
      explicit: true,
      whyNow: first ? `${first.mountSlug} · review notes` : "Review notes ready",
      whyNowI18n: first
        ? { key: "tasks.attention.reviewIssues.whyNow", params: { mountSlug: first.mountSlug } }
        : { key: "tasks.attention.reviewIssues.whyNowFallback" },
      detail: firstMeaningfulLine(first?.findings, 140),
      anchor: first ? { kind: "review", id: first.id, runId: first.runId } : null,
    });
  }

  reasons.sort(
    (a, b) => TASK_ATTENTION_META[a.kind].priority - TASK_ATTENTION_META[b.kind].priority,
  );

  const totalCount = reasons.reduce((sum, r) => sum + r.count, 0);
  const primaryReason = reasons[0] ?? null;
  const primaryKind = primaryReason?.kind ?? null;
  const isBlocked = reasons.some((r) => r.tier === "blocked");

  return {
    needsAttention: reasons.length > 0,
    isBlocked,
    tier: primaryReason?.tier ?? null,
    totalCount,
    permissionCount,
    elicitationCount,
    decisionCount,
    reasons,
    primaryKind,
    primaryReason,
  };
}

export function taskNeedsAttention(task: TaskAttentionInput): boolean {
  return deriveTaskAttention(task).needsAttention;
}

/** Sorts attention tasks in Unblock-First priority order, preserving relative order on ties. */
export function sortTasksByAttention<T extends TaskAttentionInput>(tasks: readonly T[]): T[] {
  return [...tasks].sort((a, b) => {
    const pa = deriveTaskAttention(a).primaryKind;
    const pb = deriveTaskAttention(b).primaryKind;
    const priA = pa ? TASK_ATTENTION_META[pa].priority : Number.POSITIVE_INFINITY;
    const priB = pb ? TASK_ATTENTION_META[pb].priority : Number.POSITIVE_INFINITY;
    return priA - priB;
  });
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
 * User-requested review & counsel results intentionally never increment OS badges.
 */
export function countAttentionBadge(tasks: readonly TaskAttentionInput[]): number {
  let total = 0;
  for (const task of tasks) {
    const attention = deriveTaskAttention(task);
    if (!attention.needsAttention) continue;
    total +=
      attention.permissionCount +
      attention.elicitationCount +
      (attention.decisionCount > 0 ? 1 : 0);
  }
  return total;
}
