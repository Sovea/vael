import { useT } from "@vael/i18n/react";
import type { TaskDetail, TaskFileEntry, TaskRepoDiff } from "@vael/shared";
import {
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  Eye,
  EyeOff,
  FileArchive,
  FileCode2,
  FileDiff,
  FileText,
  Folder,
  FolderOpen,
  Image as ImageIcon,
  MoreHorizontal,
  Pin,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import {
  type MouseEvent as ReactMouseEvent,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react";
import { downloadTaskFile, isPreviewableImagePath, vaelApi } from "../api/client.js";
import { copyTextToClipboard } from "../lib/clipboard.js";
import { useViewport } from "../lib/viewport.js";
import { useVaelStore } from "../store/vael-store.js";
import styles from "../styles/file-preview.module.css";
import ui from "../styles/ui.module.css";
import { type ActionMenuItem, FloatingActionMenu, toast } from "../ui/index.js";

function formatFileSize(bytes: number | null): string {
  if (bytes === null) return "";
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}K`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}M`;
}

function renderFileGlyph(filePath: string) {
  if (isPreviewableImagePath(filePath)) {
    return <ImageIcon size={13} color="var(--text-muted)" style={{ flexShrink: 0 }} />;
  }
  const lower = filePath.toLowerCase();
  if (
    lower.endsWith(".zip") ||
    lower.endsWith(".tar") ||
    lower.endsWith(".gz") ||
    lower.endsWith(".tgz") ||
    lower.endsWith(".xz") ||
    lower.endsWith(".7z") ||
    lower.endsWith(".rar")
  ) {
    return <FileArchive size={13} color="var(--text-muted)" style={{ flexShrink: 0 }} />;
  }
  if (
    lower.endsWith(".pdf") ||
    lower.endsWith(".md") ||
    lower.endsWith(".markdown") ||
    lower.endsWith(".txt") ||
    lower.endsWith(".csv") ||
    lower.endsWith(".doc") ||
    lower.endsWith(".docx")
  ) {
    return <FileText size={13} color="var(--text-muted)" style={{ flexShrink: 0 }} />;
  }
  return <FileCode2 size={13} color="var(--text-muted)" style={{ flexShrink: 0 }} />;
}

interface ContextMenuState {
  entry: TaskFileEntry;
  x: number;
  y: number;
}

export function TaskFilesPane({
  task,
  taskDiffs,
  onSelectFile,
}: {
  task: TaskDetail;
  taskDiffs: TaskRepoDiff[];
  onSelectFile: (filePath: string, options?: { pinned?: boolean; nodeId?: string }) => void;
}) {
  const { t } = useT();
  const { isCompact } = useViewport();
  const nodes = useVaelStore((s) => s.nodes);
  const openDiffForFile = useVaelStore((s) => s.openDiffForFile);
  const maxFileDownloadSizeMb = useVaelStore((s) => s.settings.maxFileDownloadSizeMb);

  const participatingNodes = useMemo(() => {
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const seen = new Set<string>();
    const list: Array<{ id: string; name: string }> = [];
    const add = (id: string | null | undefined) => {
      if (!id || seen.has(id)) return;
      seen.add(id);
      const found = byId.get(id);
      list.push({ id, name: found?.name ?? id });
    };
    add(task.preferredNodeId);
    for (const m of task.mounts) {
      if (m.status === "mounted") add(m.nodeId);
    }
    for (const r of task.runs) {
      add(r.nodeId);
    }
    return list;
  }, [nodes, task.preferredNodeId, task.mounts, task.runs]);
  const [selectedNodeId, setSelectedNodeId] = useState<string>("");
  const effectiveNodeId =
    selectedNodeId && participatingNodes.some((n) => n.id === selectedNodeId)
      ? selectedNodeId
      : participatingNodes[0]?.id;

  const [entriesByDir, setEntriesByDir] = useState<Record<string, TaskFileEntry[]>>({});
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [loadingDirs, setLoadingDirs] = useState<Record<string, boolean>>({});
  const [showHidden, setShowHidden] = useState(false);
  const [filterText, setFilterText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [downloadingPath, setDownloadingPath] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);

  const changedFileMap = useMemo(() => {
    const map = new Map<string, { mountSlug: string; filePath: string }>();
    for (const repo of taskDiffs) {
      for (const f of repo.files) {
        map.set(`repos/${repo.mountSlug}/${f.path}`, {
          mountSlug: repo.mountSlug,
          filePath: f.path,
        });
      }
    }
    return map;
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
          nodeId: effectiveNodeId,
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
    [task.id, showHidden, effectiveNodeId],
  );

  // Initial root load + auto-expand `repos` folder when present so mounted repos are 1 click away
  useEffect(() => {
    setEntriesByDir({});
    setExpandedDirs({});
    setContextMenu(null);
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

  const handleToggleDir = useCallback(
    async (dirPath: string) => {
      const nextOpen = !expandedDirs[dirPath];
      setExpandedDirs((prev) => ({ ...prev, [dirPath]: nextOpen }));
      if (nextOpen && !entriesByDir[dirPath]) {
        await loadDir(dirPath);
      }
    },
    [expandedDirs, entriesByDir, loadDir],
  );

  function handleRefresh() {
    const openDirs = ["", ...Object.keys(expandedDirs).filter((k) => expandedDirs[k])];
    for (const d of openDirs) {
      void loadDir(d);
    }
  }

  const handleDownloadEntry = useCallback(
    async (entry: TaskFileEntry) => {
      if (entry.kind !== "file" || downloadingPath === entry.path) return;
      setDownloadingPath(entry.path);
      try {
        const result = await downloadTaskFile(task.id, entry.path, {
          filename: entry.name,
          sizeBytes: entry.sizeBytes,
          maxBytes: maxFileDownloadSizeMb * 1024 * 1024,
          nodeId: effectiveNodeId,
        });
        toast.success(
          t("inspector.files.downloadedToast", { filename: result.filename }),
          result.sizeBytes !== null ? formatFileSize(result.sizeBytes) : undefined,
        );
      } catch (err) {
        toast.error(
          t("inspector.files.downloadFailed"),
          err instanceof Error ? err.message : String(err),
        );
      } finally {
        setDownloadingPath((curr) => (curr === entry.path ? null : curr));
      }
    },
    [downloadingPath, maxFileDownloadSizeMb, task.id, effectiveNodeId, t],
  );

  const handleCopyPath = useCallback(
    async (targetPath: string) => {
      const copied = await copyTextToClipboard(targetPath);
      if (copied) {
        toast.success(t("inspector.files.copiedPathToast", { path: targetPath }));
      } else {
        toast.error(t("inspector.files.copyPathFailed"));
      }
    },
    [t],
  );

  function openRowContextMenu(entry: TaskFileEntry, x: number, y: number) {
    setContextMenu({ entry, x, y });
  }

  function handleRowContextMenu(e: ReactMouseEvent, entry: TaskFileEntry) {
    e.preventDefault();
    e.stopPropagation();
    openRowContextMenu(entry, e.clientX, e.clientY);
  }

  const contextMenuItems = useMemo<ActionMenuItem[]>(() => {
    if (!contextMenu) return [];
    const { entry } = contextMenu;
    if (entry.kind === "dir") {
      const isExpanded = Boolean(expandedDirs[entry.path]);
      const dirItems: ActionMenuItem[] = [
        {
          id: "toggle",
          label: isExpanded
            ? t("inspector.files.collapseFolder")
            : t("inspector.files.expandFolder"),
          icon: isExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />,
          onSelect: () => {
            setContextMenu(null);
            void handleToggleDir(entry.path);
          },
        },
        {
          id: "refresh-dir",
          label: t("inspector.files.refreshFolder"),
          icon: <RefreshCw size={12} />,
          onSelect: () => {
            setContextMenu(null);
            setExpandedDirs((prev) => ({ ...prev, [entry.path]: true }));
            void loadDir(entry.path);
          },
        },
        { type: "separator", id: "sep-dir" },
      ];
      if (entry.absolutePath) {
        const absPath = entry.absolutePath;
        dirItems.push({
          id: "copy-dir-absolute-path",
          label: t("inspector.files.copyAbsolutePath"),
          icon: <Copy size={12} />,
          onSelect: () => {
            setContextMenu(null);
            void handleCopyPath(absPath);
          },
        });
      }
      dirItems.push({
        id: "copy-dir-relative-path",
        label: t("inspector.files.copyRelativePath"),
        icon: <Copy size={12} />,
        onSelect: () => {
          setContextMenu(null);
          void handleCopyPath(entry.path);
        },
      });
      return dirItems;
    }

    const diffMatch = changedFileMap.get(entry.path);
    const items: ActionMenuItem[] = [
      {
        id: "open",
        label: t("common.actions.open"),
        icon: <Eye size={13} />,
        onSelect: () => {
          setContextMenu(null);
          onSelectFile(entry.path, { pinned: false, nodeId: effectiveNodeId });
        },
      },
      {
        id: "pin",
        label: t("inspector.files.openPinned"),
        icon: <Pin size={12} />,
        onSelect: () => {
          setContextMenu(null);
          onSelectFile(entry.path, { pinned: true, nodeId: effectiveNodeId });
        },
      },
      { type: "separator", id: "sep-file" },
      {
        id: "download",
        label:
          downloadingPath === entry.path
            ? t("inspector.files.downloading")
            : t("inspector.files.download"),
        icon: <Download size={13} />,
        shortcut: entry.sizeBytes !== null ? formatFileSize(entry.sizeBytes) : undefined,
        disabled: downloadingPath === entry.path,
        onSelect: () => {
          setContextMenu(null);
          void handleDownloadEntry(entry);
        },
      },
    ];
    if (entry.absolutePath) {
      const absPath = entry.absolutePath;
      items.push({
        id: "copy-absolute-path",
        label: t("inspector.files.copyAbsolutePath"),
        icon: <Copy size={12} />,
        onSelect: () => {
          setContextMenu(null);
          void handleCopyPath(absPath);
        },
      });
    }
    items.push({
      id: "copy-relative-path",
      label: t("inspector.files.copyRelativePath"),
      icon: <Copy size={12} />,
      onSelect: () => {
        setContextMenu(null);
        void handleCopyPath(entry.path);
      },
    });

    if (diffMatch) {
      items.push({
        id: "view-diff",
        label: t("inspector.preview.viewDiff"),
        icon: <FileDiff size={13} />,
        onSelect: () => {
          setContextMenu(null);
          openDiffForFile(task.id, diffMatch.filePath, diffMatch.mountSlug);
        },
      });
    }

    return items;
  }, [
    contextMenu,
    expandedDirs,
    changedFileMap,
    downloadingPath,
    handleCopyPath,
    handleDownloadEntry,
    handleToggleDir,
    loadDir,
    onSelectFile,
    openDiffForFile,
    task.id,
    effectiveNodeId,
    t,
  ]);

  const normalizedFilter = filterText.trim().toLowerCase();

  function renderEntries(dirPath: string, depth: number): React.ReactNode {
    const list = entriesByDir[dirPath] ?? [];
    return list.map((entry) => {
      const isExpanded = Boolean(expandedDirs[entry.path]);
      const isLoading = Boolean(loadingDirs[entry.path]);
      const isChanged = entry.kind === "file" && changedFileMap.has(entry.path);
      const isContextOpen = contextMenu?.entry.path === entry.path;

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
            <div
              className={styles.treeRowWrap}
              data-context-open={isContextOpen ? "true" : undefined}
            >
              <button
                type="button"
                className={styles.treeRowMain}
                style={{ paddingLeft: 8 + depth * 14 }}
                onClick={() => void handleToggleDir(entry.path)}
                onContextMenu={(e) => handleRowContextMenu(e, entry)}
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
            </div>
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
        <div
          key={entry.path}
          className={styles.treeRowWrap}
          data-context-open={isContextOpen ? "true" : undefined}
        >
          <button
            type="button"
            className={styles.treeRowMain}
            style={{ paddingLeft: 26 + depth * 14 }}
            title={entry.path}
            onClick={() => onSelectFile(entry.path, { pinned: false, nodeId: effectiveNodeId })}
            onDoubleClick={() =>
              onSelectFile(entry.path, { pinned: true, nodeId: effectiveNodeId })
            }
            onContextMenu={(e) => handleRowContextMenu(e, entry)}
          >
            <span className={styles.treeRowLeft}>
              {renderFileGlyph(entry.path)}
              <span className={`${styles.treeName} mono`} style={{ fontSize: 12 }}>
                {entry.name}
              </span>
            </span>
            <span className={ui.row} style={{ gap: 6, flexShrink: 0 }}>
              {isChanged && (
                <span
                  className={styles.treeChangedDot}
                  title={t("inspector.files.modifiedInDiff")}
                />
              )}
              {entry.sizeBytes !== null && (
                <span className={styles.treeSize}>{formatFileSize(entry.sizeBytes)}</span>
              )}
            </span>
          </button>

          {isCompact ? (
            <button
              type="button"
              className={styles.rowActionBtn}
              data-always-visible="true"
              aria-label={t("inspector.files.actionsFor", { name: entry.name })}
              onClick={(e) => {
                e.stopPropagation();
                const rect = e.currentTarget.getBoundingClientRect();
                openRowContextMenu(entry, rect.right, rect.bottom + 4);
              }}
            >
              <MoreHorizontal size={13} />
            </button>
          ) : (
            <button
              type="button"
              className={styles.rowActionBtn}
              data-hover-only="true"
              title={t("inspector.files.downloadFileAria", { name: entry.name })}
              aria-label={t("inspector.files.downloadFileAria", { name: entry.name })}
              disabled={downloadingPath === entry.path}
              onClick={(e) => {
                e.stopPropagation();
                void handleDownloadEntry(entry);
              }}
            >
              <Download size={12} />
            </button>
          )}
        </div>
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
            placeholder={t("inspector.files.filterPlaceholder")}
            value={filterText}
            onChange={(e) => setFilterText(e.target.value)}
            aria-label={t("inspector.files.filterAria")}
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
              aria-label={t("inspector.files.clearFilter")}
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
          title={showHidden ? t("inspector.files.hideDotfiles") : t("inspector.files.showHidden")}
          aria-label={
            showHidden ? t("inspector.files.hideDotfiles") : t("inspector.files.showHidden")
          }
          onClick={() => setShowHidden((v) => !v)}
        >
          {showHidden ? <Eye size={13} /> : <EyeOff size={13} />}
        </button>

        <button
          type="button"
          className={`${ui.btn} ${ui.btnGhost}`}
          style={{ padding: "4px 6px" }}
          title={t("inspector.files.refreshTree")}
          aria-label={t("inspector.files.refreshTree")}
          onClick={handleRefresh}
        >
          <RefreshCw size={12} />
        </button>
      </div>

      {participatingNodes.length > 1 && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 4,
            padding: "5px 10px",
            borderBottom: "1px solid var(--border-hairline)",
            overflowX: "auto",
            flexShrink: 0,
          }}
        >
          {participatingNodes.map((node) => {
            const active = node.id === effectiveNodeId;
            return (
              <button
                key={node.id}
                type="button"
                className={`${ui.btn} ${ui.btnGhost}`}
                style={{
                  padding: "2px 8px",
                  fontSize: 11,
                  fontWeight: active ? 560 : 480,
                  color: active ? "var(--text-primary)" : "var(--text-muted)",
                  background: active ? "var(--bg-surface-hover)" : "transparent",
                }}
                onClick={() => setSelectedNodeId(node.id)}
              >
                {node.name}
              </button>
            );
          })}
        </div>
      )}

      <div className={styles.treeList}>
        {error ? (
          <div className={ui.emptyState} style={{ color: "var(--status-failed)" }}>
            {error}
          </div>
        ) : loadingDirs[""] && rootEntries.length === 0 ? (
          <div className={ui.emptyState}>{t("inspector.files.loading")}</div>
        ) : rootEntries.length === 0 ? (
          <div className={ui.emptyState}>{t("inspector.files.empty")}</div>
        ) : (
          renderEntries("", 0)
        )}
      </div>

      <FloatingActionMenu
        open={contextMenu !== null}
        onOpenChange={(open) => {
          if (!open) setContextMenu(null);
        }}
        anchorPoint={contextMenu ? { x: contextMenu.x, y: contextMenu.y } : null}
        items={contextMenuItems}
        ariaLabel={
          contextMenu
            ? t("inspector.files.actionsFor", { name: contextMenu.entry.name })
            : t("inspector.files.fileActionsAria")
        }
      />
    </div>
  );
}
