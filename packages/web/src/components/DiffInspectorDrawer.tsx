import { PatchDiff } from "@pierre/diffs/react";
import type { MountGitStatus, ShipMountAction, TaskDiffFile, TaskRepoDiff } from "@vael/shared";
import {
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Columns2,
  ExternalLink,
  FileCode2,
  FileDiff,
  GitBranch,
  GitCommitHorizontal,
  GitPullRequest,
  RefreshCw,
  Rows2,
  Upload,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { vaelApi } from "../api/client.js";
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
  onClose,
  onOpenFile,
  embedded = false,
}: {
  taskId: string;
  refreshKey: number;
  onClose?: () => void;
  onOpenFile?: (filePath: string) => void;
  embedded?: boolean;
}) {
  const theme = useVaelStore((s) => s.theme);
  const uiPreferences = useVaelStore((s) => s.uiPreferences);
  const refreshTasks = useVaelStore((s) => s.refreshTasks);
  const diffFocusTarget = useVaelStore((s) => s.diffFocusTarget);
  const clearDiffFocusTarget = useVaelStore((s) => s.clearDiffFocusTarget);
  const [diffs, setDiffs] = useState<TaskRepoDiff[]>([]);
  const [statusesByMount, setStatusesByMount] = useState<Record<string, MountGitStatus>>({});
  const [openShipMountId, setOpenShipMountId] = useState<string | null>(null);
  const [commitMsgByMount, setCommitMsgByMount] = useState<Record<string, string>>({});
  const [prTitleByMount, setPrTitleByMount] = useState<Record<string, string>>({});
  const [shippingMountId, setShippingMountId] = useState<string | null>(null);
  const [shipResultByMount, setShipResultByMount] = useState<
    Record<string, { kind: "ok" | "error"; message: string; prUrl?: string | null }>
  >({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [diffStyle, setDiffStyle] = useState<"unified" | "split">(uiPreferences.diffDefaultStyle);
  const [isNarrowDiffViewport, setIsNarrowDiffViewport] = useState<boolean>(() =>
    typeof window !== "undefined" ? window.matchMedia("(max-width: 768px)").matches : false,
  );
  const [expandedOverrides, setExpandedOverrides] = useState<Record<string, boolean>>({});

  useEffect(() => {
    if (typeof window === "undefined") return;
    const mq = window.matchMedia("(max-width: 768px)");
    const onChange = (e: MediaQueryListEvent) => setIsNarrowDiffViewport(e.matches);
    setIsNarrowDiffViewport(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  const effectiveDiffStyle: "unified" | "split" = isNarrowDiffViewport ? "unified" : diffStyle;

  useEffect(() => {
    setDiffStyle(uiPreferences.diffDefaultStyle);
  }, [uiPreferences.diffDefaultStyle]);

  useEffect(() => {
    if (uiPreferences.diffDefaultExpand) {
      setExpandedOverrides({});
    }
  }, [uiPreferences.diffDefaultExpand]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [diffRes, statusRes] = await Promise.all([
        vaelApi.getTaskDiff(taskId),
        vaelApi.getTaskShipStatus(taskId),
      ]);
      setDiffs(diffRes.diffs);
      const map: Record<string, MountGitStatus> = {};
      for (const s of statusRes.statuses) {
        map[s.mountId] = s;
      }
      setStatusesByMount(map);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [taskId]);

  async function handleShip(repo: TaskRepoDiff, action: ShipMountAction) {
    setShippingMountId(repo.mountId);
    setShipResultByMount((prev) => {
      const next = { ...prev };
      delete next[repo.mountId];
      return next;
    });
    try {
      const { result } = await vaelApi.shipTaskMount(taskId, repo.mountId, {
        action,
        commitMessage: commitMsgByMount[repo.mountId]?.trim() || undefined,
        prTitle: prTitleByMount[repo.mountId]?.trim() || undefined,
        draft: false,
      });
      setShipResultByMount((prev) => ({
        ...prev,
        [repo.mountId]: {
          kind: "ok",
          message: result.message,
          prUrl: result.prUrl,
        },
      }));
      await Promise.all([load(), refreshTasks()]);
    } catch (err) {
      setShipResultByMount((prev) => ({
        ...prev,
        [repo.mountId]: {
          kind: "error",
          message: err instanceof Error ? err.message : String(err),
        },
      }));
    } finally {
      setShippingMountId(null);
    }
  }

  useEffect(() => {
    if (refreshKey >= 0) {
      void load();
    }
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
      style={embedded ? { borderLeft: 0, flex: 1, minHeight: 0 } : undefined}
    >
      <div className={styles.header}>
        <div className={styles.titleGroup}>
          <FileDiff size={15} color="var(--brand-gold)" />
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
            const isDirect = repo.mountKind === "direct";
            const gitStatus = statusesByMount[repo.mountId];
            const shipOpen = !isDirect && openShipMountId === repo.mountId;
            const shipResult = shipResultByMount[repo.mountId];
            const isShipping = shippingMountId === repo.mountId;

            return (
              <div key={repo.mountId} className={styles.repoGroup}>
                <div className={styles.repoHeader}>
                  <div className={ui.row} style={{ minWidth: 0, flexWrap: "wrap" }}>
                    <strong className="mono">{repo.mountSlug}</strong>
                    {isDirect ? (
                      <span className={ui.badge} data-tone="closed">
                        Direct folder · No Git
                      </span>
                    ) : (
                      <span className={ui.monoChip}>
                        <GitBranch size={10} style={{ marginRight: 3, verticalAlign: "middle" }} />
                        {repo.branchName}
                      </span>
                    )}
                    {!isDirect && gitStatus && gitStatus.dirtyFilesCount > 0 && (
                      <span className={ui.badge} data-tone="decision">
                        {gitStatus.dirtyFilesCount} uncommitted
                      </span>
                    )}
                    {!isDirect && gitStatus && gitStatus.aheadCount > 0 && (
                      <span className={ui.badge} data-tone="active">
                        {gitStatus.aheadCount} ahead
                      </span>
                    )}
                    {!isDirect && gitStatus?.hasUpstream && (
                      <span className={ui.badge} data-tone="review">
                        pushed
                      </span>
                    )}
                  </div>
                  {!isDirect && (
                    <div className={ui.row} style={{ gap: 8 }}>
                      <span className={styles.stats}>
                        <span className={styles.add}>+{repo.totalAdditions}</span>
                        <span className={styles.del}>-{repo.totalDeletions}</span>
                      </span>
                      <button
                        type="button"
                        className={shipOpen ? `${ui.btn} ${ui.btnPrimary}` : ui.btn}
                        style={{ padding: "3px 8px", fontSize: 11.5 }}
                        onClick={() => setOpenShipMountId(shipOpen ? null : repo.mountId)}
                      >
                        <Upload size={11} /> Ship
                      </button>
                    </div>
                  )}
                </div>

                {shipOpen && (
                  <div
                    style={{
                      padding: "10px 12px",
                      borderRadius: "var(--radius-md)",
                      border: "1px solid var(--border-subtle)",
                      background: "var(--bg-surface)",
                      display: "flex",
                      flexDirection: "column",
                      gap: 8,
                    }}
                  >
                    <input
                      className={ui.input}
                      style={{ fontSize: 12, padding: "6px 9px" }}
                      placeholder={`Commit message (e.g. feat(${repo.mountSlug}): ...)`}
                      value={commitMsgByMount[repo.mountId] ?? ""}
                      onChange={(e) =>
                        setCommitMsgByMount((prev) => ({ ...prev, [repo.mountId]: e.target.value }))
                      }
                    />
                    <input
                      className={ui.input}
                      style={{ fontSize: 12, padding: "6px 9px" }}
                      placeholder="Optional PR title (defaults to commit message)"
                      value={prTitleByMount[repo.mountId] ?? ""}
                      onChange={(e) =>
                        setPrTitleByMount((prev) => ({ ...prev, [repo.mountId]: e.target.value }))
                      }
                    />
                    <div className={ui.row} style={{ gap: 6 }}>
                      <button
                        type="button"
                        className={ui.btn}
                        style={{ fontSize: 12, padding: "5px 10px" }}
                        disabled={isShipping}
                        onClick={() => void handleShip(repo, "commit")}
                      >
                        <GitCommitHorizontal size={12} /> Commit
                      </button>
                      <button
                        type="button"
                        className={ui.btn}
                        style={{ fontSize: 12, padding: "5px 10px" }}
                        disabled={isShipping}
                        onClick={() => void handleShip(repo, "push")}
                      >
                        <Upload size={12} /> Push
                      </button>
                      <button
                        type="button"
                        className={`${ui.btn} ${ui.btnPrimary}`}
                        style={{ fontSize: 12, padding: "5px 10px" }}
                        disabled={isShipping}
                        onClick={() => void handleShip(repo, "pr")}
                      >
                        <GitPullRequest size={12} /> {isShipping ? "Shipping..." : "Push & PR"}
                      </button>
                    </div>
                    {shipResult && (
                      <div
                        style={{
                          fontSize: 12,
                          color:
                            shipResult.kind === "ok"
                              ? "var(--status-active)"
                              : "var(--status-failed)",
                          display: "flex",
                          alignItems: "center",
                          gap: 6,
                          flexWrap: "wrap",
                        }}
                      >
                        {shipResult.kind === "ok" && <Check size={12} />}
                        <span>{shipResult.message}</span>
                        {shipResult.prUrl && (
                          <a
                            href={shipResult.prUrl}
                            target="_blank"
                            rel="noreferrer"
                            style={{
                              color: "var(--brand-gold)",
                              display: "inline-flex",
                              alignItems: "center",
                              gap: 4,
                            }}
                          >
                            Open PR <ExternalLink size={11} />
                          </a>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {isDirect ? (
                  <div style={{ padding: "6px 8px", fontSize: 12, color: "var(--text-muted)" }}>
                    Mounted directly as a non-Git folder. Edits are written directly to disk;
                    initialize Git to enable worktree isolation, diffs, and shipping.
                  </div>
                ) : repo.error ? (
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
