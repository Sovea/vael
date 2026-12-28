import { PatchDiff } from "@pierre/diffs/react";
import type {
  MountGitStatus,
  ReviewRecord,
  RunRecord,
  TaskDiffFile,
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
              {file.status}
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
            title={`Open ${file.path}`}
            aria-label={`Open ${file.path}`}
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
              Binary file changed — diff preview omitted.
            </div>
          ) : !file.patch.trim() ? (
            <div style={{ padding: 12, color: "var(--text-muted)", fontSize: 12 }}>
              {file.truncated
                ? "File exceeded inline diff size limit (200 KB)."
                : "Empty file change."}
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
  const theme = useVaelStore((s) => s.theme);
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
  const [requestingReviewSlug, setRequestingReviewSlug] = useState<string | null>(null);
  const [reviewErrors, setReviewErrors] = useState<Record<string, string>>({});

  async function requestReview(mountSlug: string) {
    setRequestingReviewSlug(mountSlug);
    setReviewErrors(({ [mountSlug]: _cleared, ...rest }) => rest);
    try {
      await vaelApi.startReview(taskId, mountSlug);
      await refreshTasks();
    } catch (err) {
      setReviewErrors((prev) => ({
        ...prev,
        [mountSlug]: err instanceof Error ? err.message : String(err),
      }));
    } finally {
      setRequestingReviewSlug(null);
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
          <span className={styles.title}>Cross-Repo Diff</span>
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
              title={anyExpanded ? "Collapse all files" : "Expand all files"}
              aria-label={anyExpanded ? "Collapse all files" : "Expand all files"}
              onClick={toggleAllFiles}
            >
              {anyExpanded ? <ChevronsDownUp size={13} /> : <ChevronsUpDown size={13} />}
            </button>
          )}
          {!isNarrowDiffViewport && (
            <button
              type="button"
              className={ui.btn}
              title={diffStyle === "unified" ? "Switch to split diff" : "Switch to unified diff"}
              onClick={() => setDiffStyle((s) => (s === "unified" ? "split" : "unified"))}
            >
              {diffStyle === "unified" ? <Columns2 size={13} /> : <Rows2 size={13} />}
            </button>
          )}
          <button
            type="button"
            className={ui.btn}
            title="Refresh diffs"
            disabled={loading}
            onClick={() => void load()}
          >
            <RefreshCw size={13} />
          </button>
          {!embedded && onClose && (
            <button type="button" className={ui.btn} title="Close inspector" onClick={onClose}>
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
            <span>No mounted repositories on this task yet.</span>
          </div>
        ) : (
          diffs.map((repo) => {
            const gitStatus = statusesByMount[repo.mountId];
            const reviewState = mountReviewState({
              mountSlug: repo.mountSlug,
              reviews,
              runsById,
              headSha: gitStatus?.headSha ?? null,
              commitCount: repo.commits.length,
            });

            return (
              <div key={repo.mountId} className={styles.repoGroup}>
                <div className={styles.repoHeader}>
                  <div className={ui.row} style={{ minWidth: 0, flexWrap: "wrap" }}>
                    <strong className="mono">{repo.mountSlug}</strong>
                    <span className={ui.monoChip}>
                      <GitBranch size={10} style={{ marginRight: 3, verticalAlign: "middle" }} />
                      {repo.branchName}
                    </span>
                    {gitStatus && gitStatus.dirtyFilesCount > 0 && (
                      <span className={ui.badge} data-tone="decision">
                        {gitStatus.dirtyFilesCount} uncommitted
                      </span>
                    )}
                    {gitStatus && gitStatus.aheadCount > 0 && (
                      <span className={ui.badge} data-tone="active">
                        {gitStatus.aheadCount} ahead
                      </span>
                    )}
                    {gitStatus?.hasUpstream && (
                      <span className={ui.badge} data-tone="review">
                        pushed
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
                              ? "Show the review in the timeline"
                              : "No new commits since the last review. Show it in the timeline."
                          }
                          onClick={() => focusTimelineRun(taskId, reviewState.runId)}
                        >
                          <Shield size={12} />
                          {reviewState.kind === "running" ? "Reviewing…" : "Reviewed"}
                        </button>
                      ) : reviewState.kind === "ready" ? (
                        <button
                          type="button"
                          className={`${ui.btn} ${ui.btnGhost}`}
                          style={{ fontSize: 11.5, padding: "3px 8px" }}
                          title="A model from a different family reviews the commits since the last review"
                          disabled={requestingReviewSlug === repo.mountSlug}
                          onClick={() => void requestReview(repo.mountSlug)}
                        >
                          <Shield size={12} />
                          {requestingReviewSlug === repo.mountSlug
                            ? "Requesting…"
                            : "Request review"}
                        </button>
                      ) : repo.files.length > 0 ? (
                        <span
                          style={{ fontSize: 11.5, color: "var(--text-muted)" }}
                          title="Reviews cover committed changes only"
                        >
                          Commit to review
                        </span>
                      ) : null)}
                  </div>
                </div>
                {reviewErrors[repo.mountSlug] && (
                  <div
                    style={{
                      padding: "0 8px 6px",
                      fontSize: 11.5,
                      color: "var(--status-decision)",
                    }}
                  >
                    {reviewErrors[repo.mountSlug]}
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
                    Working tree clean relative to <code>{repo.baseRef}</code>.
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
