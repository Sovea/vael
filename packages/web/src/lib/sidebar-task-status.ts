import {
  formatLocalizedAttentionPhase,
  formatLocalizedAttentionWhyNow,
  type Translator,
  type VaelMessageCatalog,
} from "@vael/i18n";
import {
  deriveTaskAttention,
  formatAttentionPhase,
  type RunRecord,
  TASK_ATTENTION_META,
  type TaskAttentionTier,
  type TaskAttentionTone,
  type TaskDetail,
} from "@vael/shared";

export type SidebarTaskTone =
  | TaskAttentionTone
  | "active"
  | "unread"
  | "idle"
  | "failed"
  | "closed";

export interface SidebarTaskDisplay {
  tone: SidebarTaskTone;
  phaseLabel: string | null;
  phaseTone: TaskAttentionTone | "active" | "unread" | "failed" | null;
  whyNow: string | null;
  attentionTier: TaskAttentionTier | null;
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
  if (task.status === "completed" || task.status === "killed") {
    return "closed";
  }
  const attention = deriveTaskAttention(task);
  if (attention.primaryKind) {
    return TASK_ATTENTION_META[attention.primaryKind].tone;
  }
  if (task.status === "failed") {
    return "failed";
  }
  return isTaskWorking(task) ? "active" : "idle";
}

function earliestActiveRunStartMs(activeRuns: readonly RunRecord[]): number | null {
  let startedAtMs: number | null = null;
  for (const run of activeRuns) {
    const candidate = run.startedAt ?? run.createdAt;
    if (candidate > 0 && (startedAtMs === null || candidate < startedAtMs)) {
      startedAtMs = candidate;
    }
  }
  return startedAtMs;
}

export function deriveSidebarTaskDisplay(
  task: TaskDetail,
  options: {
    unreadCompleted?: boolean;
    showWorkingLabel?: boolean;
    showFailedLabel?: boolean;
    t?: Translator<VaelMessageCatalog>["t"];
    tDynamic?: Translator<VaelMessageCatalog>["tDynamic"];
  } = {},
): SidebarTaskDisplay {
  const {
    unreadCompleted = false,
    showWorkingLabel = true,
    showFailedLabel = true,
    t,
    tDynamic,
  } = options;
  const activeRuns = getActiveRuns(task);
  const activeRunIds = activeRuns.map((r) => r.id);
  const activeSubagentCount = activeRuns.filter((r) => r.parentRunId !== null).length;
  const queuedCount = task.queuedMessages.length;
  const attention = deriveTaskAttention(task);

  const baseTone = getBaseTaskTone(task);
  const tone: SidebarTaskTone = baseTone === "idle" && unreadCompleted ? "unread" : baseTone;

  if (attention.primaryKind) {
    const meta = TASK_ATTENTION_META[attention.primaryKind];
    // Preserve live elapsed timer whenever an active run is still alive behind the blocker.
    const liveElapsedSinceMs =
      activeRuns.length > 0
        ? earliestActiveRunStartMs(activeRuns)
        : (task.pendingPermissions?.[0]?.createdAt ??
          task.pendingElicitations?.[0]?.createdAt ??
          null);
    return {
      tone: meta.tone,
      phaseLabel: t ? formatLocalizedAttentionPhase(attention, t) : formatAttentionPhase(attention),
      phaseTone: meta.tone,
      whyNow: tDynamic
        ? formatLocalizedAttentionWhyNow(attention.primaryReason, tDynamic)
        : (attention.primaryReason?.whyNow ?? null),
      attentionTier: attention.tier,
      activeSubagentCount,
      queuedCount,
      liveElapsedSinceMs,
      activeRunIds,
    };
  }

  if (tone === "active") {
    const leadActive = activeRuns.find((r) => r.parentRunId === null) ?? activeRuns[0] ?? null;
    const startedAtMs = earliestActiveRunStartMs(activeRuns);

    let phaseLabel: string | null = null;
    if (leadActive?.status === "waiting_children") {
      phaseLabel = t ? t("tasks.sidebar.phase.waitingAgents") : "Waiting on agents";
    } else if (leadActive?.status === "waiting_node") {
      phaseLabel = t ? t("tasks.sidebar.phase.waitingNode") : "Waiting on node";
    } else if (
      activeRuns.length > 0 &&
      activeRuns.every((r) => r.status === "queued" || r.status === "starting")
    ) {
      phaseLabel = t ? t("tasks.sidebar.phase.starting") : "Starting";
    } else if (showWorkingLabel) {
      phaseLabel = t ? t("tasks.sidebar.phase.running") : "Running";
    }

    return {
      tone,
      phaseLabel,
      phaseTone: phaseLabel ? "active" : null,
      whyNow: null,
      attentionTier: null,
      activeSubagentCount,
      queuedCount,
      liveElapsedSinceMs: startedAtMs,
      activeRunIds,
    };
  }

  if (tone === "unread") {
    return {
      tone,
      phaseLabel: t ? t("tasks.sidebar.phase.done") : "Done",
      phaseTone: "unread",
      whyNow: null,
      attentionTier: null,
      activeSubagentCount: 0,
      queuedCount,
      liveElapsedSinceMs: null,
      activeRunIds: [],
    };
  }

  if (tone === "failed") {
    return {
      tone,
      phaseLabel: showFailedLabel ? (t ? t("tasks.sidebar.phase.failed") : "Failed") : null,
      phaseTone: showFailedLabel ? "failed" : null,
      whyNow: null,
      attentionTier: null,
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
    whyNow: null,
    attentionTier: null,
    activeSubagentCount: 0,
    queuedCount,
    liveElapsedSinceMs: null,
    activeRunIds: [],
  };
}
