import { useT } from "@vael/i18n/react";
import type { BrowseDirectoryResult } from "@vael/shared";
import {
  ArrowUp,
  ChevronRight,
  Eye,
  EyeOff,
  Folder,
  FolderGit2,
  Home,
  RefreshCw,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { vaelApi } from "../api/client.js";
import styles from "../styles/folder-browser.module.css";
import ui from "../styles/ui.module.css";

interface FolderBrowserProps {
  nodeId?: string;
  initialPath?: string;
  compact?: boolean;
  quickSelectLabel?: string;
  /** Offer the quick-select action only on Git repositories (used when adding a repo). */
  quickSelectGitOnly?: boolean;
  onDirectoryLoaded?: (result: BrowseDirectoryResult) => void;
  onQuickSelect?: (entryPath: string) => void;
}

export function FolderBrowser({
  nodeId,
  initialPath,
  compact = false,
  quickSelectLabel,
  quickSelectGitOnly = false,
  onDirectoryLoaded,
  onQuickSelect,
}: FolderBrowserProps) {
  const { t } = useT();
  const [data, setData] = useState<BrowseDirectoryResult | null>(null);
  const [pathInput, setPathInput] = useState(initialPath ?? "");
  const [filterText, setFilterText] = useState("");
  const [showHidden, setShowHidden] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const onDirectoryLoadedRef = useRef(onDirectoryLoaded);
  onDirectoryLoadedRef.current = onDirectoryLoaded;

  const requestSeqRef = useRef(0);

  const loadPath = useCallback(
    async (targetPath?: string, hiddenOverride?: boolean, fallbackToHome = false) => {
      const seq = ++requestSeqRef.current;
      const hidden = hiddenOverride ?? showHidden;
      setLoading(true);
      setError(null);
      try {
        const res = await vaelApi.browseDirectory({
          nodeId,
          path: targetPath?.trim() || undefined,
          showHidden: hidden,
        });
        if (seq !== requestSeqRef.current) return;
        setData(res);
        setPathInput(res.currentPath);
        setFilterText("");
        onDirectoryLoadedRef.current?.(res);
      } catch (err) {
        if (seq !== requestSeqRef.current) return;
        if (fallbackToHome && targetPath) {
          try {
            const fallback = await vaelApi.browseDirectory({
              nodeId,
              showHidden: hidden,
            });
            if (seq !== requestSeqRef.current) return;
            setData(fallback);
            setPathInput(fallback.currentPath);
            setFilterText("");
            onDirectoryLoadedRef.current?.(fallback);
            return;
          } catch (fallbackErr) {
            setError(fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr));
            return;
          }
        }
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (seq === requestSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [nodeId, showHidden],
  );

  useEffect(() => {
    void loadPath(initialPath, showHidden, true);
  }, [initialPath, loadPath, showHidden]);

  const filteredEntries = useMemo(() => {
    const entries = data?.entries ?? [];
    const q = filterText.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter((e) => e.name.toLowerCase().includes(q));
  }, [data, filterText]);

  function handlePathSubmit(e: React.FormEvent) {
    e.preventDefault();
    void loadPath(pathInput, showHidden, false);
  }

  function handleToggleHidden() {
    const next = !showHidden;
    setShowHidden(next);
    void loadPath(data?.currentPath ?? pathInput, next, false);
  }

  return (
    <div className={styles.browser}>
      <div className={styles.toolbar}>
        <button
          type="button"
          className={styles.iconBtn}
          title={t("fleet.folderBrowser.parentDirectory")}
          aria-label={t("fleet.folderBrowser.parentDirectory")}
          disabled={loading || !data?.parentPath}
          onClick={() => {
            if (data?.parentPath) void loadPath(data.parentPath);
          }}
        >
          <ArrowUp size={13} />
        </button>
        <button
          type="button"
          className={styles.iconBtn}
          title={t("fleet.folderBrowser.homeDirectory")}
          aria-label={t("fleet.folderBrowser.homeDirectory")}
          disabled={loading}
          onClick={() => void loadPath(data?.homeDir)}
        >
          <Home size={13} />
        </button>

        <form className={styles.pathForm} onSubmit={handlePathSubmit}>
          <input
            className={styles.pathInput}
            value={pathInput}
            onChange={(e) => setPathInput(e.target.value)}
            placeholder="~/dev"
            spellCheck={false}
            aria-label={t("fleet.folderBrowser.directoryPathAria")}
          />
        </form>

        <button
          type="button"
          className={styles.iconBtn}
          data-active={showHidden ? "true" : "false"}
          title={
            showHidden ? t("fleet.folderBrowser.hideHidden") : t("fleet.folderBrowser.showHidden")
          }
          aria-label={
            showHidden ? t("fleet.folderBrowser.hideHidden") : t("fleet.folderBrowser.showHidden")
          }
          disabled={loading}
          onClick={handleToggleHidden}
        >
          {showHidden ? <Eye size={13} /> : <EyeOff size={13} />}
        </button>
        <button
          type="button"
          className={styles.iconBtn}
          title={t("fleet.folderBrowser.refreshDirectory")}
          aria-label={t("fleet.folderBrowser.refreshDirectory")}
          disabled={loading}
          onClick={() => void loadPath(data?.currentPath ?? pathInput)}
        >
          <RefreshCw size={12} />
        </button>
      </div>

      {error && <div className={styles.errorBar}>{error}</div>}

      <div className={styles.metaBar}>
        <div className={ui.row} style={{ gap: 6 }}>
          {data?.isGitRepo ? (
            <span className={ui.badge} data-tone="active">
              <FolderGit2 size={11} /> {t("fleet.folderBrowser.gitRepoBadge")}
            </span>
          ) : (
            <span className={ui.badge} data-tone="closed">
              <Folder size={11} /> {t("fleet.folderBrowser.folderBadge")}
            </span>
          )}
          <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
            {loading
              ? t("common.status.loading")
              : t("fleet.folderBrowser.folderCount", { count: data?.entries.length ?? 0 })}
          </span>
        </div>

        {(data?.entries.length ?? 0) > 6 && (
          <input
            className={styles.filterInput}
            value={filterText}
            onChange={(e) => setFilterText(e.target.value)}
            placeholder={t("fleet.folderBrowser.filterPlaceholder")}
            aria-label={t("fleet.folderBrowser.filterAria")}
          />
        )}
      </div>

      <div className={styles.list} data-compact={compact ? "true" : "false"}>
        {loading && !data ? (
          <div className={styles.emptyRow}>{t("fleet.folderBrowser.loadingDirectory")}</div>
        ) : filteredEntries.length === 0 ? (
          <div className={styles.emptyRow}>
            {filterText.trim()
              ? t("fleet.folderBrowser.noMatch", { query: filterText.trim() })
              : t("fleet.folderBrowser.empty")}
          </div>
        ) : (
          filteredEntries.map((entry) => (
            <div key={entry.path} className={styles.entryRow}>
              <button
                type="button"
                className={styles.entryNavBtn}
                onClick={() => void loadPath(entry.path)}
              >
                {entry.isGitRepo ? (
                  <FolderGit2 size={14} color="var(--status-active)" style={{ flexShrink: 0 }} />
                ) : (
                  <Folder size={14} color="var(--text-muted)" style={{ flexShrink: 0 }} />
                )}
                <span className={styles.entryName}>{entry.name}</span>
              </button>

              <div className={styles.entryActions}>
                {entry.isGitRepo && <span className={styles.gitPill}>git</span>}
                {onQuickSelect && (entry.isGitRepo || !quickSelectGitOnly) && (
                  <button
                    type="button"
                    className={styles.quickSelectBtn}
                    onClick={() => onQuickSelect(entry.path)}
                  >
                    {quickSelectLabel ?? t("common.actions.add")}
                  </button>
                )}
                <ChevronRight size={12} color="var(--text-muted)" />
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
