import { PatchDiff } from "@pierre/diffs/react";
import type { TaskDiffFile, TaskRepoDiff } from "@vael/shared";
import {
  ChevronDown,
  ChevronRight,
  Columns2,
  FileDiff,
  GitBranch,
  RefreshCw,
  Rows2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { vaelApi } from "../api/client.js";
import { useVaelStore } from "../store/vael-store.js";
import styles from "../styles/diff-inspector.module.css";
import ui from "../styles/ui.module.css";

function FileDiffCard({
  file,
  diffStyle,
  theme,
}: {
  file: TaskDiffFile;
  diffStyle: "unified" | "split";
  theme: "dark" | "light";
}) {
  const [expanded, setExpanded] = useState(true);

  return (
    <div className={styles.fileBlock}>
      <button type="button" className={styles.fileToggle} onClick={() => setExpanded((v) => !v)}>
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
  embedded = false,
}: {
  taskId: string;
  refreshKey: number;
  onClose?: () => void;
  embedded?: boolean;
}) {
  const theme = useVaelStore((s) => s.theme);
  const [diffs, setDiffs] = useState<TaskRepoDiff[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [diffStyle, setDiffStyle] = useState<"unified" | "split">("unified");

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await vaelApi.getTaskDiff(taskId);
      setDiffs(res.diffs);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [taskId]);

  useEffect(() => {
    if (refreshKey >= 0) {
      void load();
    }
  }, [load, refreshKey]);

  const totalFiles = diffs.reduce((acc, r) => acc + r.files.length, 0);
  const totalAdd = diffs.reduce((acc, r) => acc + r.totalAdditions, 0);
  const totalDel = diffs.reduce((acc, r) => acc + r.totalDeletions, 0);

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

        <div className={ui.row}>
          <button
            type="button"
            className={ui.btn}
            title={diffStyle === "unified" ? "Switch to split diff" : "Switch to unified diff"}
            onClick={() => setDiffStyle((s) => (s === "unified" ? "split" : "unified"))}
          >
            {diffStyle === "unified" ? <Columns2 size={13} /> : <Rows2 size={13} />}
          </button>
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
          diffs.map((repo) => (
            <div key={repo.mountId} className={styles.repoGroup}>
              <div className={styles.repoHeader}>
                <div className={ui.row} style={{ minWidth: 0 }}>
                  <strong className="mono">{repo.mountSlug}</strong>
                  <span className={ui.monoChip}>
                    <GitBranch size={10} style={{ marginRight: 3, verticalAlign: "middle" }} />
                    {repo.branchName}
                  </span>
                  <span className={ui.monoChip}>{repo.nodeId}</span>
                </div>
                <span className={styles.stats}>
                  <span className={styles.add}>+{repo.totalAdditions}</span>
                  <span className={styles.del}>-{repo.totalDeletions}</span>
                </span>
              </div>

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
                repo.files.map((file) => (
                  <FileDiffCard key={file.path} file={file} diffStyle={diffStyle} theme={theme} />
                ))
              )}
            </div>
          ))
        )}
      </div>
    </aside>
  );
}
