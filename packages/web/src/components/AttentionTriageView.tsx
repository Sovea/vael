import {
  formatLocalizedAttentionDetail,
  formatLocalizedAttentionWhyNow,
  getLocalizedAttentionLabels,
} from "@vael/i18n";
import { useT } from "@vael/i18n/react";
import {
  deriveTaskAttention,
  type PendingPermissionRequest,
  sortTasksByAttention,
  TASK_ATTENTION_META,
  type TaskAttentionAnchor,
  type TaskAttentionSummary,
  type TaskAttentionTone,
  type TaskDetail,
} from "@vael/shared";
import { Check } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { vaelApi } from "../api/client.js";
import { deriveSidebarTaskDisplay } from "../lib/sidebar-task-status.js";
import styles from "../styles/triage.module.css";
import ui from "../styles/ui.module.css";
import { toast } from "../ui/index.js";
import { LiveElapsedClock } from "./LiveWorkSpine.js";
import { StageTopBar } from "./PageShell.js";

function extractPermissionCommand(perm: PendingPermissionRequest | undefined): string | null {
  if (!perm) return null;
  const input = perm.rawInput;
  if (typeof input === "string" && input.trim()) return input.trim();
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const rec = input as Record<string, unknown>;
    for (const key of ["command", "cmd", "path", "filePath", "file", "url"]) {
      const val = rec[key];
      if (typeof val === "string" && val.trim()) return val.trim();
    }
  }
  return null;
}

function pickQuickAllowOptionId(perm: PendingPermissionRequest): string | null {
  const allowOnce = perm.options.find((o) => o.kind === "allow_once");
  if (allowOnce) return allowOnce.optionId;
  const allowAlways = perm.options.find((o) => o.kind === "allow_always");
  return allowAlways?.optionId ?? null;
}

interface TriageEntry {
  task: TaskDetail;
  attention: TaskAttentionSummary;
  machineName: string | null;
}

export function AttentionTriageView({
  tasks,
  getMachineName,
  sidebarCollapsed,
  hasSidebarAlert,
  sidebarAlertTone,
  onToggleSidebar,
  onOpenTask,
  onRefreshTasks,
}: {
  tasks: readonly TaskDetail[];
  getMachineName: (task: TaskDetail) => string | null;
  sidebarCollapsed: boolean;
  hasSidebarAlert: boolean;
  sidebarAlertTone: TaskAttentionTone | null;
  onToggleSidebar: () => void;
  onOpenTask: (taskId: string, anchor: TaskAttentionAnchor | null) => void;
  onRefreshTasks: () => Promise<void>;
}) {
  const { t, tDynamic } = useT();
  const [focusedIdx, setFocusedIdx] = useState(0);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const rowRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const keyboardNavRef = useRef(false);

  const { blocked, results, ordered } = useMemo(() => {
    const sorted = sortTasksByAttention(tasks);
    const blockedList: TriageEntry[] = [];
    const resultsList: TriageEntry[] = [];
    for (const task of sorted) {
      const attention = deriveTaskAttention(task);
      if (!attention.needsAttention || !attention.primaryReason) continue;
      const entry: TriageEntry = {
        task,
        attention,
        machineName: getMachineName(task),
      };
      if (attention.tier === "blocked") {
        blockedList.push(entry);
      } else {
        resultsList.push(entry);
      }
    }
    return {
      blocked: blockedList,
      results: resultsList,
      ordered: [...blockedList, ...resultsList],
    };
  }, [tasks, getMachineName]);

  useEffect(() => {
    if (ordered.length === 0) {
      setFocusedIdx(0);
    } else if (focusedIdx >= ordered.length) {
      setFocusedIdx(ordered.length - 1);
    }
  }, [ordered.length, focusedIdx]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable ||
          target.closest("[role='dialog']"))
      ) {
        return;
      }
      if (ordered.length === 0) return;

      if (e.key === "j" || e.key === "ArrowDown") {
        e.preventDefault();
        keyboardNavRef.current = true;
        setFocusedIdx((idx) => (idx + 1) % ordered.length);
      } else if (e.key === "k" || e.key === "ArrowUp") {
        e.preventDefault();
        keyboardNavRef.current = true;
        setFocusedIdx((idx) => (idx - 1 + ordered.length) % ordered.length);
      } else if (e.key === "Enter" && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        const entry = ordered[focusedIdx];
        if (entry) {
          onOpenTask(entry.task.id, entry.attention.primaryReason?.anchor ?? null);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [ordered, focusedIdx, onOpenTask]);

  useEffect(() => {
    if (!keyboardNavRef.current) return;
    keyboardNavRef.current = false;
    rowRefs.current.get(focusedIdx)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [focusedIdx]);

  async function runQuickAction(key: string, fn: () => Promise<void>, successMessage: string) {
    setBusyKey(key);
    try {
      await fn();
      await onRefreshTasks();
      toast.success(successMessage);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("tasks.triage.action.failed"));
    } finally {
      setBusyKey((curr) => (curr === key ? null : curr));
    }
  }

  let runningFlatIndex = 0;

  const renderTier = (title: string, note: string, list: readonly TriageEntry[]) => {
    if (list.length === 0) return null;
    return (
      <section className={styles.tier}>
        <div className={styles.tierHead}>
          <span className={styles.tierTitle}>
            {title} <span className={styles.tierCount}>{list.length}</span>
          </span>
          <span className={styles.tierNote}>{note}</span>
        </div>
        <div className={styles.list}>
          {list.map(({ task, attention, machineName }) => {
            const idx = runningFlatIndex++;
            const reason = attention.primaryReason;
            if (!reason) return null;
            const meta = TASK_ATTENTION_META[reason.kind];
            const labels = getLocalizedAttentionLabels(reason.kind, t, reason.count);
            const whyNow = formatLocalizedAttentionWhyNow(reason, tDynamic);
            const detail = formatLocalizedAttentionDetail(reason, tDynamic);
            const display = deriveSidebarTaskDisplay(task, { t, tDynamic });
            const primaryPerm =
              reason.kind === "permission" ? task.pendingPermissions?.[0] : undefined;
            const quickAllowOptionId = primaryPerm ? pickQuickAllowOptionId(primaryPerm) : null;
            const cmdPreview =
              reason.kind === "permission" ? extractPermissionCommand(primaryPerm) : null;
            const hasStaleArtifact = task.artifacts.some((a) => a.freshness === "stale");
            const activeRepos = task.mounts.filter((m) => m.status === "mounted");
            const actionBusy = Boolean(busyKey?.startsWith(`${task.id}:`));

            const visibleRepos = activeRepos.slice(0, 2);
            const extraRepoCount = Math.max(0, activeRepos.length - visibleRepos.length);
            const hasMetaLine =
              visibleRepos.length > 0 ||
              Boolean(machineName) ||
              display.liveElapsedSinceMs !== null;

            return (
              <div
                key={task.id}
                ref={(el) => {
                  if (el) {
                    rowRefs.current.set(idx, el);
                  } else {
                    rowRefs.current.delete(idx);
                  }
                }}
                className={styles.row}
                data-focused={idx === focusedIdx ? "true" : undefined}
              >
                <button
                  type="button"
                  className={styles.rowMainBtn}
                  onClick={() => {
                    setFocusedIdx(idx);
                    onOpenTask(task.id, reason.anchor);
                  }}
                >
                  <div className={styles.rowHead}>
                    <span
                      className={styles.kindPill}
                      style={{ background: meta.cssBgVar, color: meta.cssColorVar }}
                    >
                      {labels.shortLabel}
                    </span>
                    <span className={styles.taskTitleText}>{task.title}</span>
                    {hasStaleArtifact && (
                      <span className={styles.staleChip}>{t("tasks.triage.staleCheck")}</span>
                    )}
                  </div>
                  {whyNow && <div className={styles.why}>{whyNow}</div>}
                  {cmdPreview ? (
                    <div className={styles.cmdPreview} title={cmdPreview}>
                      {cmdPreview}
                    </div>
                  ) : (
                    detail && <div className={styles.detail}>{detail}</div>
                  )}
                  {hasMetaLine && (
                    <div className={styles.metaLine}>
                      {visibleRepos.length > 0 && (
                        <span>
                          {visibleRepos.map((m) => m.mountSlug).join(" · ")}
                          {extraRepoCount > 0 ? ` +${extraRepoCount}` : ""}
                        </span>
                      )}
                      {visibleRepos.length > 0 && machineName && <span aria-hidden="true">·</span>}
                      {machineName && <span>{machineName}</span>}
                      {(visibleRepos.length > 0 || machineName) &&
                        display.liveElapsedSinceMs !== null && <span aria-hidden="true">·</span>}
                      {display.liveElapsedSinceMs !== null && (
                        <LiveElapsedClock
                          startedAt={display.liveElapsedSinceMs}
                          createdAt={task.createdAt}
                          active
                          paused={reason.kind !== "permission" && reason.kind !== "elicitation"}
                        />
                      )}
                    </div>
                  )}
                </button>

                <div className={styles.actions}>
                  {reason.kind === "permission" && primaryPerm && quickAllowOptionId && (
                    <button
                      type="button"
                      className={`${ui.btn} ${ui.btnPrimary}`}
                      style={{ padding: "5px 11px", fontSize: 12 }}
                      disabled={actionBusy}
                      onClick={() =>
                        void runQuickAction(
                          `${task.id}:allow`,
                          () =>
                            vaelApi
                              .respondRunPermission(primaryPerm.runId, primaryPerm.requestId, {
                                optionId: quickAllowOptionId,
                                decision: "allow_once",
                              })
                              .then(() => undefined),
                          t("tasks.triage.toast.approvedPermission", { title: task.title }),
                        )
                      }
                    >
                      {t("tasks.triage.action.allow")}
                    </button>
                  )}

                  {(reason.kind === "review_blocking" || reason.kind === "review_issues") &&
                    reason.anchor?.kind === "review" && (
                      <>
                        <button
                          type="button"
                          className={`${ui.btn} ${ui.btnPrimary}`}
                          style={{ padding: "5px 11px", fontSize: 12 }}
                          disabled={actionBusy}
                          onClick={() => {
                            const reviewId = reason.anchor?.id;
                            if (!reviewId) return;
                            void runQuickAction(
                              `${task.id}:hand`,
                              () => vaelApi.handReviewToLead(reviewId).then(() => undefined),
                              t("tasks.triage.toast.handedReview", { title: task.title }),
                            );
                          }}
                        >
                          {t("tasks.triage.action.handToLead")}
                        </button>
                        <button
                          type="button"
                          className={ui.btn}
                          style={{ padding: "5px 10px", fontSize: 12 }}
                          disabled={actionBusy}
                          onClick={() => {
                            const reviewId = reason.anchor?.id;
                            if (!reviewId) return;
                            void runQuickAction(
                              `${task.id}:dismiss-review`,
                              () => vaelApi.dismissReview(reviewId).then(() => undefined),
                              t("tasks.triage.toast.dismissedReview", { title: task.title }),
                            );
                          }}
                        >
                          {t("tasks.triage.action.dismiss")}
                        </button>
                      </>
                    )}

                  {reason.kind === "counsel_ready" && reason.anchor?.kind === "counsel" && (
                    <button
                      type="button"
                      className={ui.btn}
                      style={{ padding: "5px 10px", fontSize: 12 }}
                      disabled={actionBusy}
                      onClick={() => {
                        const counselId = reason.anchor?.id;
                        if (!counselId) return;
                        void runQuickAction(
                          `${task.id}:dismiss-counsel`,
                          () => vaelApi.dismissCounsel(counselId).then(() => undefined),
                          t("tasks.triage.toast.dismissedCounsel", { title: task.title }),
                        );
                      }}
                    >
                      {t("tasks.triage.action.dismiss")}
                    </button>
                  )}

                  {(reason.kind === "failed" || reason.kind === "stagnation") &&
                    reason.anchor?.kind === "run" && (
                      <button
                        type="button"
                        className={ui.btn}
                        style={{ padding: "5px 10px", fontSize: 12 }}
                        disabled={actionBusy}
                        onClick={() => {
                          const runId = reason.anchor?.id;
                          if (!runId) return;
                          void runQuickAction(
                            `${task.id}:retry`,
                            () => vaelApi.retryRun(runId).then(() => undefined),
                            t("tasks.triage.toast.retriedRun", { title: task.title }),
                          );
                        }}
                      >
                        {t("tasks.triage.action.retry")}
                      </button>
                    )}

                  <button
                    type="button"
                    className={
                      reason.kind === "decision" ||
                      reason.kind === "counsel_ready" ||
                      reason.kind === "failed" ||
                      reason.kind === "stagnation"
                        ? `${ui.btn} ${ui.btnPrimary}`
                        : ui.btn
                    }
                    style={{ padding: "5px 11px", fontSize: 12 }}
                    onClick={() => onOpenTask(task.id, reason.anchor)}
                  >
                    {labels.reviewActionLabel}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </section>
    );
  };

  return (
    <div className={styles.root}>
      {sidebarCollapsed && (
        <StageTopBar
          sidebarCollapsed={sidebarCollapsed}
          hasSidebarAlert={hasSidebarAlert}
          sidebarAlertTone={sidebarAlertTone}
          onToggleSidebar={onToggleSidebar}
        />
      )}
      <div className={styles.scroll}>
        <div className={styles.col}>
          {ordered.length === 0 ? (
            <div className={styles.calm}>
              <div className={styles.calmSeal} aria-hidden="true">
                <Check size={20} />
              </div>
              <h2 className={styles.calmTitle}>{t("tasks.triage.calm.title")}</h2>
              <p className={styles.calmBody}>{t("tasks.triage.calm.body")}</p>
            </div>
          ) : (
            <>
              <header className={styles.header}>
                <div>
                  <h1 className={styles.title}>{t("tasks.triage.title")}</h1>
                  <p className={styles.subtitle}>{t("tasks.triage.subtitle")}</p>
                </div>
                <div className={styles.keyHints} aria-hidden="true">
                  <span className={styles.keyHint}>
                    <span className={styles.kbd}>J</span>
                    <span className={styles.kbd}>K</span> {t("tasks.triage.keyHint.move")}
                  </span>
                  <span className={styles.keyHint}>
                    <span className={styles.kbd}>↵</span> {t("tasks.triage.keyHint.jump")}
                  </span>
                </div>
              </header>

              {renderTier(
                t("tasks.triage.tier.blockedTitle"),
                t("tasks.triage.tier.blockedNote"),
                blocked,
              )}
              {renderTier(
                t("tasks.triage.tier.resultsTitle"),
                t("tasks.triage.tier.resultsNote"),
                results,
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
