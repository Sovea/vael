import type { TaskDetail, TaskFileEntry, TaskRepoDiff } from "@vael/shared";
import {
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  FileCode2,
  Folder,
  FolderOpen,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { vaelApi } from "../api/client.js";
import styles from "../styles/file-preview.module.css";
import ui from "../styles/ui.module.css";

function formatFileSize(bytes: number | null): string {
  if (bytes === null) return "";
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}K`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}M`;
}

export function TaskFilesPane({
  task,
  taskDiffs,
  onSelectFile,
}: {
  task: TaskDetail;
  taskDiffs: TaskRepoDiff[];
  onSelectFile: (filePath: string, options?: { pinned?: boolean }) => void;
}) {
  const [entriesByDir, setEntriesByDir] = useState<Record<string, TaskFileEntry[]>>({});
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [loadingDirs, setLoadingDirs] = useState<Record<string, boolean>>({});
  const [showHidden, setShowHidden] = useState(false);
  const [filterText, setFilterText] = useState("");
  const [error, setError] = useState<string | null>(null);

  const changedFilePaths = useMemo(() => {
    const set = new Set<string>();
    for (const repo of taskDiffs) {
      for (const f of repo.files) {
        set.add(`repos/${repo.mountSlug}/${f.path}`);
      }
    }
    return set;
  }, [taskDiffs]);

  const loadDir = useCallback(
    async (relativeDir: string, hiddenOverride?: boolean) => {
      const hidden = hiddenOverride ?? showHidden;
      setLoadingDirs((prev) => ({ ...prev, [relativeDir]: true }));
      if (!relativeDir) setError(null);
      try {
        const res = await vaelApi.listTaskFiles(task.id, {
          relativeDir,
          showHidden: hidden,
        });
        setEntriesByDir((prev) => ({ ...prev, [relativeDir]: res.entries }));
        return res.entries;
      } catch (err) {
        if (!relativeDir) {
          setError(err instanceof Error ? err.message : String(err));
        }
        return [];
      } finally {
        setLoadingDirs((prev) => ({ ...prev, [relativeDir]: false }));
      }
    },
    [task.id, showHidden],
  );

  // Initial root load + auto-expand `repos` folder when present so mounted repos are 1 click away
  useEffect(() => {
    setEntriesByDir({});
    setExpandedDirs({});
    void loadDir("", showHidden).then((rootEntries) => {
      if (rootEntries.some((e) => e.kind === "dir" && e.path === "repos")) {
        setExpandedDirs({ repos: true });
        void loadDir("repos", showHidden).then((repoEntries) => {
          if (repoEntries.length === 1 && repoEntries[0]?.kind === "dir") {
            const singleRepoPath = repoEntries[0].path;
            setExpandedDirs({ repos: true, [singleRepoPath]: true });
            void loadDir(singleRepoPath, showHidden);
          }
        });
      }
    });
  }, [loadDir, showHidden]);

  async function handleToggleDir(dirPath: string) {
    const nextOpen = !expandedDirs[dirPath];
    setExpandedDirs((prev) => ({ ...prev, [dirPath]: nextOpen }));
    if (nextOpen && !entriesByDir[dirPath]) {
      await loadDir(dirPath);
    }
  }

  function handleRefresh() {
    const openDirs = ["", ...Object.keys(expandedDirs).filter((k) => expandedDirs[k])];
    for (const d of openDirs) {
      void loadDir(d);
    }
  }

  const normalizedFilter = filterText.trim().toLowerCase();

  function renderEntries(dirPath: string, depth: number): React.ReactNode {
    const list = entriesByDir[dirPath] ?? [];
    return list.map((entry) => {
      const isExpanded = Boolean(expandedDirs[entry.path]);
      const isLoading = Boolean(loadingDirs[entry.path]);
      const isChanged = entry.kind === "file" && changedFilePaths.has(entry.path);

      if (entry.kind === "dir") {
        const childNodes = isExpanded ? renderEntries(entry.path, depth + 1) : null;
        if (
          normalizedFilter &&
          !entry.name.toLowerCase().includes(normalizedFilter) &&
          !entry.path.toLowerCase().includes(normalizedFilter) &&
          (!isExpanded || !(entriesByDir[entry.path] ?? []).length)
        ) {
          return null;
        }
        return (
          <div key={entry.path}>
            <button
              type="button"
              className={styles.treeRow}
              style={{ paddingLeft: 8 + depth * 14 }}
              onClick={() => void handleToggleDir(entry.path)}
            >
              <span className={styles.treeRowLeft}>
                {isExpanded ? (
                  <ChevronDown size={12} color="var(--text-muted)" style={{ flexShrink: 0 }} />
                ) : (
                  <ChevronRight size={12} color="var(--text-muted)" style={{ flexShrink: 0 }} />
                )}
                {isExpanded ? (
                  <FolderOpen
                    size={13}
                    color="var(--accent-interactive)"
                    style={{ flexShrink: 0 }}
                  />
                ) : (
                  <Folder size={13} color="var(--text-secondary)" style={{ flexShrink: 0 }} />
                )}
                <span className={styles.treeName}>{entry.name}</span>
              </span>
              {isLoading && <span style={{ fontSize: 10.5, color: "var(--text-muted)" }}>…</span>}
            </button>
            {childNodes}
          </div>
        );
      }

      if (
        normalizedFilter &&
        !entry.name.toLowerCase().includes(normalizedFilter) &&
        !entry.path.toLowerCase().includes(normalizedFilter)
      ) {
        return null;
      }

      return (
        <button
          key={entry.path}
          type="button"
          className={styles.treeRow}
          style={{ paddingLeft: 26 + depth * 14 }}
          title={entry.path}
          onClick={() => onSelectFile(entry.path, { pinned: false })}
          onDoubleClick={() => onSelectFile(entry.path, { pinned: true })}
        >
          <span className={styles.treeRowLeft}>
            <FileCode2 size={13} color="var(--text-muted)" style={{ flexShrink: 0 }} />
            <span className={`${styles.treeName} mono`} style={{ fontSize: 12 }}>
              {entry.name}
            </span>
          </span>
          <span className={ui.row} style={{ gap: 6, flexShrink: 0 }}>
            {isChanged && <span className={styles.treeChangedDot} title="Modified in diff" />}
            {entry.sizeBytes !== null && (
              <span className={styles.treeSize}>{formatFileSize(entry.sizeBytes)}</span>
            )}
          </span>
        </button>
      );
    });
  }

  const rootEntries = entriesByDir[""] ?? [];

  return (
    <div className={styles.pane}>
      <div className={styles.treeToolbar}>
        <div className={styles.treeSearchBox}>
          <Search size={12} color="var(--text-muted)" style={{ flexShrink: 0 }} />
          <input
            type="text"
            className={styles.treeSearchInput}
            placeholder="Filter loaded files..."
            value={filterText}
            onChange={(e) => setFilterText(e.target.value)}
            aria-label="Filter loaded files"
          />
          {filterText && (
            <button
              type="button"
              style={{
                border: 0,
                background: "transparent",
                color: "var(--text-muted)",
                padding: 0,
                display: "inline-flex",
              }}
              aria-label="Clear filter"
              onClick={() => setFilterText("")}
            >
              <X size={11} />
            </button>
          )}
        </div>

        <button
          type="button"
          className={`${ui.btn} ${ui.btnGhost}`}
          style={{ padding: "4px 6px" }}
          title={showHidden ? "Hide dotfiles" : "Show hidden files"}
          aria-label={showHidden ? "Hide dotfiles" : "Show hidden files"}
          onClick={() => setShowHidden((v) => !v)}
        >
          {showHidden ? <Eye size={13} /> : <EyeOff size={13} />}
        </button>

        <button
          type="button"
          className={`${ui.btn} ${ui.btnGhost}`}
          style={{ padding: "4px 6px" }}
          title="Refresh workspace tree"
          aria-label="Refresh workspace tree"
          onClick={handleRefresh}
        >
          <RefreshCw size={12} />
        </button>
      </div>

      <div className={styles.treeList}>
        {error ? (
          <div className={ui.emptyState} style={{ color: "var(--status-failed)" }}>
            {error}
          </div>
        ) : loadingDirs[""] && rootEntries.length === 0 ? (
          <div className={ui.emptyState}>Loading workspace files...</div>
        ) : rootEntries.length === 0 ? (
          <div className={ui.emptyState}>No files in this task workspace yet.</div>
        ) : (
          renderEntries("", 0)
        )}
      </div>
    </div>
  );
}
