import { PatchDiff } from "@pierre/diffs/react";
import { useT } from "@vael/i18n/react";
import type {
  MountGitStatus,
  ReviewRecord,
  RunRecord,
  TaskDiffFile,
  TaskDiffFileStatus,
  TaskRepoDiff,
} from "@vael/shared";
import {
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Columns2,
  FileCode2,
  FileDiff,
  GitBranch,
  RefreshCw,
  Rows2,
  Shield,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { vaelApi } from "../api/client.js";
import { mountReviewState } from "../lib/reviews.js";
import { seedTaskDiffSummary } from "../lib/task-diff-cache.js";
import { useViewport } from "../lib/viewport.js";
import { useVaelStore } from "../store/vael-store.js";
import styles from "../styles/diff-inspector.module.css";
import ui from "../styles/ui.module.css";

const AUTO_EXPAND_MAX_FILES = 5;

function FileDiffCard({
  file,
  fileDomId,
  expanded,
  onToggle,
  onOpenFile,
  diffStyle,
  theme,
}: {
  file: TaskDiffFile;
  fileDomId: string;
  expanded: boolean;
  onToggle: () => void;
  onOpenFile?: () => void;
  diffStyle: "unified" | "split";
  theme: "dark" | "light";
}) {
  const { t } = useT();

  function getFileStatusLabel(status: TaskDiffFileStatus): string {
    switch (status) {
      case "added":
        return t("inspector.diff.fileStatus.added");
      case "modified":
        return t("inspector.diff.fileStatus.modified");
      case "deleted":
        return t("inspector.diff.fileStatus.deleted");
      case "renamed":
        return t("inspector.diff.fileStatus.renamed");
      case "untracked":
        return t("inspector.diff.fileStatus.untracked");
    }
  }

  return (
    <div id={fileDomId} className={styles.fileBlock}>
      <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
        <button
          type="button"
          className={styles.fileToggle}
          style={{ flex: 1, minWidth: 0 }}
          onClick={onToggle}
        >
          <div className={ui.row} style={{ minWidth: 0, flex: 1 }}>
            {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <span
              className={ui.badge}
              data-tone={
                file.status === "added" || file.status === "untracked"
                  ? "review"
                  : file.status === "deleted"
                    ? "failed"
                    : "decision"
              }
            >
              {getFileStatusLabel(file.status)}
            </span>
            <span className={styles.filePath} title={file.path}>
              {file.path}
            </span>
          </div>
          <span className={styles.stats}>
            {file.additions > 0 && <span className={styles.add}>+{file.additions}</span>}
            {file.deletions > 0 && <span className={styles.del}>-{file.deletions}</span>}
          </span>
        </button>
        {onOpenFile && file.status !== "deleted" && (
          <button
            type="button"
            className={`${ui.btn} ${ui.btnGhost}`}
            style={{ padding: "4px 6px", marginRight: 6, flexShrink: 0 }}
            title={t("inspector.diff.openFile", { path: file.path })}
            aria-label={t("inspector.diff.openFile", { path: file.path })}
            onClick={onOpenFile}
          >
            <FileCode2 size={12} />
          </button>
        )}
      </div>

      {expanded && (
        <div className={styles.patchContainer}>
          {file.isBinary ? (
            <div style={{ padding: 12, color: "var(--text-muted)", fontSize: 12 }}>
              {t("inspector.diff.binaryOmitted")}
            </div>
          ) : !file.patch.trim() ? (
            <div style={{ padding: 12, color: "var(--text-muted)", fontSize: 12 }}>
              {file.truncated
                ? t("inspector.diff.truncatedLimit")
                : t("inspector.diff.emptyFileChange")}
            </div>
          ) : (
            <PatchDiff
              patch={file.patch}
              disableWorkerPool={true}
              options={{
                preferredHighlighter: "highlights",
                diffStyle,
                themeType: theme,
                diffIndicators: "classic",
              }}
            />
          )}
        </div>
      )}
    </div>
  );
}

export function DiffInspectorDrawer({
  taskId,
  refreshKey,
  reviews,
  runs,
  onClose,
  onOpenFile,
  embedded = false,
}: {
  taskId: string;
  refreshKey: number;
  /** The task's reviews and loaded runs, used to tell whether a repository can be reviewed now. */
  reviews: readonly ReviewRecord[];
  runs: readonly RunRecord[];
  onClose?: () => void;
  onOpenFile?: (filePath: string) => void;
  embedded?: boolean;
}) {
  const { t, rich } = useT();
  const theme = useVaelStore((s) => s.theme);
  const nodes = useVaelStore((s) => s.nodes);
  const uiPreferences = useVaelStore((s) => s.uiPreferences);
  const diffFocusTarget = useVaelStore((s) => s.diffFocusTarget);
  const clearDiffFocusTarget = useVaelStore((s) => s.clearDiffFocusTarget);
  const [diffs, setDiffs] = useState<TaskRepoDiff[]>([]);
  const [statusesByMount, setStatusesByMount] = useState<Record<string, MountGitStatus>>({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [diffStyle, setDiffStyle] = useState<"unified" | "split">(uiPreferences.diffDefaultStyle);
  const { isCompact: isNarrowDiffViewport } = useViewport();
  const [expandedOverrides, setExpandedOverrides] = useState<Record<string, boolean>>({});
  const refreshTasks = useVaelStore((s) => s.refreshTasks);
  const focusTimelineRun = useVaelStore((s) => s.focusTimelineRun);
  const runsById = useMemo(() => new Map(runs.map((r) => [r.id, r])), [runs]);
  const nodeNameById = useMemo(() => new Map(nodes.map((n) => [n.id, n.name])), [nodes]);
  const hasMultipleDiffNodes = useMemo(
    () => new Set(diffs.map((d) => d.nodeId).filter(Boolean)).size > 1,
    [diffs],
  );
  const [requestingReviewMountId, setRequestingReviewMountId] = useState<string | null>(null);
  const [reviewErrors, setReviewErrors] = useState<Record<string, string>>({});

  async function requestReview(mountSlug: string, mountId: string) {
    setRequestingReviewMountId(mountId);
    setReviewErrors(({ [mountId]: _cleared, ...rest }) => rest);
    try {
      await vaelApi.startReview(taskId, mountSlug, mountId);
      await refreshTasks();
    } catch (err) {
      setReviewErrors((prev) => ({
        ...prev,
        [mountId]: err instanceof Error ? err.message : String(err),
      }));
    } finally {
      setRequestingReviewMountId(null);
    }
  }

  const effectiveDiffStyle: "unified" | "split" = isNarrowDiffViewport ? "unified" : diffStyle;

  useEffect(() => {
    setDiffStyle(uiPreferences.diffDefaultStyle);
  }, [uiPreferences.diffDefaultStyle]);

  useEffect(() => {
    if (uiPreferences.diffDefaultExpand) {
      setExpandedOverrides({});
    }
  }, [uiPreferences.diffDefaultExpand]);

  const loadAbortRef = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    setLoading(true);
    setError(null);
    try {
      const [diffRes, statusRes] = await Promise.all([
        vaelApi.getTaskDiff(taskId, { includePatches: true, signal: controller.signal }),
        vaelApi.getTaskGitStatus(taskId, { signal: controller.signal }),
      ]);
      if (controller.signal.aborted) return;
      setDiffs(diffRes.diffs);
      seedTaskDiffSummary(taskId, refreshKey, diffRes.diffs);
      const map: Record<string, MountGitStatus> = {};
      for (const s of statusRes.statuses) {
        map[s.mountId] = s;
      }
      setStatusesByMount(map);
    } catch (err) {
      if (controller.signal.aborted) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (loadAbortRef.current === controller) {
        loadAbortRef.current = null;
        setLoading(false);
      }
    }
  }, [taskId, refreshKey]);

  useEffect(() => {
    if (refreshKey >= 0) {
      void load();
    }
    return () => {
      loadAbortRef.current?.abort();
      loadAbortRef.current = null;
    };
  }, [load, refreshKey]);

  // Honor View Diff focus requests coming from FilePreviewPane
  useEffect(() => {
    if (!diffFocusTarget || diffFocusTarget.taskId !== taskId || diffs.length === 0) return;
    const matchedRepo = diffs.find(
      (r) =>
        (!diffFocusTarget.mountSlug || r.mountSlug === diffFocusTarget.mountSlug) &&
        r.files.some((f) => f.path === diffFocusTarget.filePath),
    );
    if (!matchedRepo) return;
    const key = `${matchedRepo.mountId}:${diffFocusTarget.filePath}`;
    setExpandedOverrides((prev) => ({ ...prev, [key]: true }));
    const domId = `diff-file-${encodeURIComponent(key)}`;
    window.requestAnimationFrame(() => {
      document.getElementById(domId)?.scrollIntoView({ block: "start", behavior: "smooth" });
    });
    clearDiffFocusTarget();
  }, [diffFocusTarget, taskId, diffs, clearDiffFocusTarget]);

  const totalFiles = diffs.reduce((acc, r) => acc + r.files.length, 0);
  const totalAdd = diffs.reduce((acc, r) => acc + r.totalAdditions, 0);
  const totalDel = diffs.reduce((acc, r) => acc + r.totalDeletions, 0);

  const allFileKeys = useMemo(
    () => diffs.flatMap((repo) => repo.files.map((file) => `${repo.mountId}:${file.path}`)),
    [diffs],
  );

  const defaultExpanded =
    uiPreferences.diffDefaultExpand === "expanded"
      ? true
      : uiPreferences.diffDefaultExpand === "collapsed"
        ? false
        : allFileKeys.length <= AUTO_EXPAND_MAX_FILES;

  const isFileExpanded = useCallback(
    (key: string) => expandedOverrides[key] ?? defaultExpanded,
    [expandedOverrides, defaultExpanded],
  );

  const anyExpanded = allFileKeys.some((key) => isFileExpanded(key));

  function toggleAllFiles() {
    const target = !anyExpanded;
    const next: Record<string, boolean> = {};
    for (const key of allFileKeys) {
      next[key] = target;
    }
    setExpandedOverrides(next);
  }

  function toggleOneFile(key: string) {
    setExpandedOverrides((prev) => ({
      ...prev,
      [key]: !(prev[key] ?? defaultExpanded),
    }));
  }

  return (
    <aside
      className={styles.drawer}
      data-embedded={embedded ? "true" : "false"}
      style={embedded ? { borderLeft: 0, flex: 1, minHeight: 0 } : undefined}
    >
      <div className={styles.header}>
        <div className={styles.titleGroup}>
          <FileDiff size={15} color="var(--accent-interactive)" />
          <span className={styles.title}>{t("inspector.diff.title")}</span>
          <span className={ui.countPill}>{totalFiles}</span>
          {(totalAdd > 0 || totalDel > 0) && (
            <span className={styles.stats}>
              <span className={styles.add}>+{totalAdd}</span>
              <span className={styles.del}>-{totalDel}</span>
            </span>
          )}
        </div>

        <div className={ui.row} style={{ gap: 6 }}>
          {totalFiles > 0 && (
            <button
              type="button"
              className={ui.btn}
              title={anyExpanded ? t("inspector.diff.collapseAll") : t("inspector.diff.expandAll")}
              aria-label={
                anyExpanded ? t("inspector.diff.collapseAll") : t("inspector.diff.expandAll")
              }
              onClick={toggleAllFiles}
            >
              {anyExpanded ? <ChevronsDownUp size={13} /> : <ChevronsUpDown size={13} />}
            </button>
          )}
          {!isNarrowDiffViewport && (
            <button
              type="button"
              className={ui.btn}
              title={
                diffStyle === "unified"
                  ? t("inspector.diff.switchToSplit")
                  : t("inspector.diff.switchToUnified")
              }
              aria-label={
                diffStyle === "unified"
                  ? t("inspector.diff.switchToSplit")
                  : t("inspector.diff.switchToUnified")
              }
              onClick={() => setDiffStyle((s) => (s === "unified" ? "split" : "unified"))}
            >
              {diffStyle === "unified" ? <Columns2 size={13} /> : <Rows2 size={13} />}
            </button>
          )}
          <button
            type="button"
            className={ui.btn}
            title={t("inspector.diff.refresh")}
            aria-label={t("inspector.diff.refresh")}
            disabled={loading}
            onClick={() => void load()}
          >
            <RefreshCw size={13} />
          </button>
          {!embedded && onClose && (
            <button
              type="button"
              className={ui.btn}
              title={t("inspector.diff.closeInspector")}
              aria-label={t("inspector.diff.closeInspector")}
              onClick={onClose}
            >
              <X size={13} />
            </button>
          )}
        </div>
      </div>

      <div className={styles.scroll}>
        {error && (
          <div className={ui.card} style={{ borderColor: "var(--status-failed)", padding: 12 }}>
            <span style={{ color: "var(--status-failed)", fontSize: 12 }}>{error}</span>
          </div>
        )}

        {!loading && diffs.length === 0 ? (
          <div className={ui.emptyState}>
            <FileDiff size={22} />
            <span>{t("inspector.diff.noMountedRepos")}</span>
          </div>
        ) : (
          diffs.map((repo) => {
            const gitStatus = statusesByMount[repo.mountId];
            const reviewState = mountReviewState({
              mountSlug: repo.mountSlug,
              mountId: repo.mountId,
              reviews,
              runsById,
              headSha: gitStatus?.headSha ?? null,
              commitCount: repo.commits.length,
            });
            const repoNodeName = nodeNameById.get(repo.nodeId) ?? repo.nodeId;

            return (
              <div key={repo.mountId} className={styles.repoGroup}>
                <div className={styles.repoHeader}>
                  <div className={ui.row} style={{ minWidth: 0, flexWrap: "wrap" }}>
                    <strong className="mono">{repo.mountSlug}</strong>
                    {hasMultipleDiffNodes && (
                      <span
                        className={ui.monoChip}
                        style={{ color: "var(--text-secondary)", fontFamily: "var(--font-sans)" }}
                      >
                        {repoNodeName}
                      </span>
                    )}
                    <span className={ui.monoChip}>
                      <GitBranch size={10} style={{ marginRight: 3, verticalAlign: "middle" }} />
                      {repo.branchName}
                    </span>
                    {gitStatus && gitStatus.dirtyFilesCount > 0 && (
                      <span className={ui.badge} data-tone="decision">
                        {t("inspector.diff.uncommitted", { count: gitStatus.dirtyFilesCount })}
                      </span>
                    )}
                    {gitStatus && gitStatus.aheadCount > 0 && (
                      <span className={ui.badge} data-tone="active">
                        {t("inspector.diff.ahead", { count: gitStatus.aheadCount })}
                      </span>
                    )}
                    {gitStatus?.hasUpstream && (
                      <span className={ui.badge} data-tone="review">
                        {t("inspector.diff.pushed")}
                      </span>
                    )}
                  </div>
                  <div className={ui.row} style={{ gap: 8, flexShrink: 0 }}>
                    <span className={styles.stats}>
                      <span className={styles.add}>+{repo.totalAdditions}</span>
                      <span className={styles.del}>-{repo.totalDeletions}</span>
                    </span>
                    {!repo.error &&
                      (reviewState.kind === "running" || reviewState.kind === "reviewed" ? (
                        <button
                          type="button"
                          className={`${ui.btn} ${ui.btnGhost}`}
                          style={{ fontSize: 11.5, padding: "3px 8px" }}
                          title={
                            reviewState.kind === "running"
                              ? t("inspector.diff.reviewRunningTooltip")
                              : t("inspector.diff.reviewedTooltip")
                          }
                          onClick={() => focusTimelineRun(taskId, reviewState.runId)}
                        >
                          <Shield size={12} />
                          {reviewState.kind === "running"
                            ? t("inspector.diff.reviewing")
                            : t("inspector.diff.reviewed")}
                        </button>
                      ) : reviewState.kind === "ready" ? (
                        <button
                          type="button"
                          className={`${ui.btn} ${ui.btnGhost}`}
                          style={{ fontSize: 11.5, padding: "3px 8px" }}
                          title={t("inspector.diff.requestReviewTooltip")}
                          disabled={requestingReviewMountId === repo.mountId}
                          onClick={() => void requestReview(repo.mountSlug, repo.mountId)}
                        >
                          <Shield size={12} />
                          {requestingReviewMountId === repo.mountId
                            ? t("inspector.diff.requestingReview")
                            : t("inspector.diff.requestReview")}
                        </button>
                      ) : repo.files.length > 0 ? (
                        <span
                          style={{ fontSize: 11.5, color: "var(--text-muted)" }}
                          title={t("inspector.diff.commitToReviewTooltip")}
                        >
                          {t("inspector.diff.commitToReview")}
                        </span>
                      ) : null)}
                  </div>
                </div>
                {reviewErrors[repo.mountId] && (
                  <div
                    style={{
                      padding: "0 8px 6px",
                      fontSize: 11.5,
                      color: "var(--status-decision)",
                    }}
                  >
                    {reviewErrors[repo.mountId]}
                  </div>
                )}

                {repo.error ? (
                  <div
                    className={ui.card}
                    style={{ padding: 10, fontSize: 12, color: "var(--status-decision)" }}
                  >
                    {repo.error}
                  </div>
                ) : repo.files.length === 0 ? (
                  <div style={{ padding: "4px 8px", fontSize: 12, color: "var(--text-muted)" }}>
                    {rich(
                      "inspector.diff.cleanWorkingTree",
                      { baseRef: repo.baseRef },
                      { code: (children) => <code>{children}</code> },
                    )}
                  </div>
                ) : (
                  repo.files.map((file) => {
                    const key = `${repo.mountId}:${file.path}`;
                    return (
                      <FileDiffCard
                        key={file.path}
                        file={file}
                        fileDomId={`diff-file-${encodeURIComponent(key)}`}
                        expanded={isFileExpanded(key)}
                        onToggle={() => toggleOneFile(key)}
                        onOpenFile={
                          onOpenFile
                            ? () => onOpenFile(`repos/${repo.mountSlug}/${file.path}`)
                            : undefined
                        }
                        diffStyle={effectiveDiffStyle}
                        theme={theme}
                      />
                    );
                  })
                )}
              </div>
            );
          })
        )}
      </div>
    </aside>
  );
}
