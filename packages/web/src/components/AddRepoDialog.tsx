import { Dialog } from "@base-ui/react/dialog";
import { Switch } from "@base-ui/react/switch";
import { Tabs } from "@base-ui/react/tabs";
import type { BrowseDirectoryResult, RepoWithLocations } from "@vael/shared";
import { FolderGit2, FolderOpen, FolderPlus, GitBranch, Server, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { vaelApi } from "../api/client.js";
import { useVaelStore } from "../store/vael-store.js";
import styles from "../styles/folder-browser.module.css";
import ui from "../styles/ui.module.css";
import { FolderBrowser } from "./FolderBrowser.js";

const LAST_BROWSE_DIR_KEY = "vael.lastRepoBrowseDir";

function getSavedBrowseDir(): string {
  try {
    return localStorage.getItem(LAST_BROWSE_DIR_KEY) ?? "";
  } catch {
    return "";
  }
}

function saveBrowseDir(dir: string): void {
  try {
    if (dir.trim()) {
      localStorage.setItem(LAST_BROWSE_DIR_KEY, dir.trim());
    }
  } catch {
    // Ignore storage errors
  }
}

function deriveRepoFolderName(rawUrl: string): string {
  const normalized = rawUrl.trim().replace(/[\\/]+$/, "");
  if (!normalized) return "";
  const colonIdx = normalized.indexOf(":");
  const tail =
    colonIdx !== -1 && !normalized.includes("://") && !/^[A-Za-z]:/.test(normalized)
      ? normalized.slice(colonIdx + 1)
      : normalized;
  const segment = tail.split(/[\\/]/).filter(Boolean).pop();
  return segment ? segment.replace(/\.git$/i, "") : "";
}

function getBasename(p: string): string {
  const trimmed = p.replace(/[\\/]+$/, "");
  if (!trimmed) return p || "folder";
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? trimmed;
}

function joinPreviewPath(parentDir: string, childName: string): string {
  const parent = parentDir.trim().replace(/[\\/]+$/, "");
  const child = childName.trim();
  if (!parent) return child;
  if (!child) return parent;
  const sep = parent.includes("\\") && !parent.includes("/") ? "\\" : "/";
  return `${parent}${sep}${child}`;
}

type AddMode = "local" | "clone" | "create";

export function AddRepoDialog({
  open,
  onOpenChange,
  onAdded,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAdded?: (repo: RepoWithLocations, message: string) => void;
}) {
  const nodes = useVaelStore((s) => s.nodes);
  const refreshRepos = useVaelStore((s) => s.refreshRepos);

  const onlineNodes = useMemo(() => nodes.filter((n) => n.status === "online"), [nodes]);
  const [targetNodeId, setTargetNodeId] = useState<string | undefined>(undefined);
  const [mode, setMode] = useState<AddMode>("local");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Local folder tab state
  const [initialBrowseDir, setInitialBrowseDir] = useState<string>(() => getSavedBrowseDir());
  const [currentDir, setCurrentDir] = useState<BrowseDirectoryResult | null>(null);

  // Clone tab state
  const [cloneUrl, setCloneUrl] = useState("");
  const [cloneParentDir, setCloneParentDir] = useState<string>(() => getSavedBrowseDir());
  const [cloneFolderName, setCloneFolderName] = useState("");
  const [cloneFolderEdited, setCloneFolderEdited] = useState(false);
  const [showCloneBrowser, setShowCloneBrowser] = useState(false);

  // Create new tab state
  const [createName, setCreateName] = useState("");
  const [createParentDir, setCreateParentDir] = useState<string>(() => getSavedBrowseDir());
  const [createInitGit, setCreateInitGit] = useState(true);
  const [showCreateBrowser, setShowCreateBrowser] = useState(false);

  useEffect(() => {
    if (!open) return;
    setError(null);
    const saved = getSavedBrowseDir();
    setInitialBrowseDir(saved);
    if (saved) {
      setCloneParentDir((prev) => prev || saved);
      setCreateParentDir((prev) => prev || saved);
    }
    if (onlineNodes.length > 0) {
      setTargetNodeId((prev) =>
        prev && onlineNodes.some((n) => n.id === prev) ? prev : onlineNodes[0]?.id,
      );
    }
  }, [open, onlineNodes]);

  // Seed default parent dir from node's home directory when no saved dir exists
  useEffect(() => {
    if (!open || (cloneParentDir && createParentDir)) return;
    let active = true;
    void vaelApi
      .browseDirectory({ nodeId: targetNodeId })
      .then((res) => {
        if (!active) return;
        setCloneParentDir((prev) => prev || res.homeDir);
        setCreateParentDir((prev) => prev || res.homeDir);
      })
      .catch(() => {
        // Ignore; FolderBrowser will show errors when opened
      });
    return () => {
      active = false;
    };
  }, [open, targetNodeId, cloneParentDir, createParentDir]);

  const effectiveCloneFolder = cloneFolderEdited
    ? cloneFolderName.trim()
    : deriveRepoFolderName(cloneUrl);

  async function addLocalPath(localPath: string) {
    if (!localPath.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const { repo } = await vaelApi.registerRepo({
        localPath: localPath.trim(),
        nodeId: targetNodeId,
      });
      await refreshRepos();
      const parentOfAdded = currentDir?.parentPath ?? currentDir?.currentPath ?? "";
      if (parentOfAdded) saveBrowseDir(parentOfAdded);
      const label =
        repo.vcsKind === "none"
          ? `Added folder ${repo.slug} (direct mount, no Git).`
          : `Added repository ${repo.slug} (${repo.defaultBranch}).`;
      onAdded?.(repo, label);
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleCloneSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!cloneUrl.trim() || !cloneParentDir.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const { repo } = await vaelApi.cloneRepo({
        remoteUrl: cloneUrl.trim(),
        parentDir: cloneParentDir.trim(),
        folderName: effectiveCloneFolder || undefined,
        nodeId: targetNodeId,
      });
      saveBrowseDir(cloneParentDir.trim());
      await refreshRepos();
      setCloneUrl("");
      setCloneFolderName("");
      setCloneFolderEdited(false);
      setShowCloneBrowser(false);
      onAdded?.(repo, `Cloned and added ${repo.slug} (${repo.defaultBranch}).`);
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleCreateSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!createName.trim() || !createParentDir.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const { repo } = await vaelApi.createRepo({
        parentDir: createParentDir.trim(),
        name: createName.trim(),
        initGit: createInitGit,
        nodeId: targetNodeId,
      });
      saveBrowseDir(createParentDir.trim());
      await refreshRepos();
      setCreateName("");
      setShowCreateBrowser(false);
      const label =
        repo.vcsKind === "none"
          ? `Created folder ${repo.slug} (no Git).`
          : `Created Git repository ${repo.slug} (${repo.defaultBranch}).`;
      onAdded?.(repo, label);
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop className={ui.dialogBackdrop} />
        <Dialog.Popup
          className={ui.dialogPopup}
          style={{ width: "min(620px, calc(100vw - 28px))" }}
        >
          <div className={ui.rowBetween} style={{ flexWrap: "nowrap", alignItems: "flex-start" }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <Dialog.Title className={ui.dialogTitle}>Add repository</Dialog.Title>
              <Dialog.Description className={ui.dialogDesc}>
                Open a local folder, clone from Git, or create a new workspace folder.
              </Dialog.Description>
            </div>
            <Dialog.Close
              className={`${ui.btn} ${ui.btnGhost}`}
              style={{ padding: "5px 6px", flexShrink: 0 }}
              aria-label="Close dialog"
            >
              <X size={14} />
            </Dialog.Close>
          </div>

          {onlineNodes.length > 1 && (
            <label className={ui.field}>
              <span className={ui.fieldLabel}>
                <Server size={11} style={{ marginRight: 4, verticalAlign: "middle" }} />
                Target machine
              </span>
              <select
                className={ui.select}
                value={targetNodeId ?? ""}
                onChange={(e) => {
                  setTargetNodeId(e.target.value || undefined);
                  setCurrentDir(null);
                  setCloneParentDir("");
                  setCreateParentDir("");
                }}
              >
                {onlineNodes.map((n) => (
                  <option key={n.id} value={n.id}>
                    {n.name} ({n.os}/{n.arch})
                  </option>
                ))}
              </select>
            </label>
          )}

          {error && (
            <div
              style={{
                padding: "8px 10px",
                borderRadius: "var(--radius-sm)",
                background: "var(--status-failed-bg)",
                color: "var(--status-failed)",
                fontSize: 12.5,
              }}
            >
              {error}
            </div>
          )}

          <Tabs.Root
            value={mode}
            onValueChange={(val) => {
              setMode(val as AddMode);
              setError(null);
            }}
          >
            <Tabs.List className={ui.tabsList}>
              <Tabs.Tab value="local" className={ui.tabTrigger}>
                <FolderOpen size={13} style={{ marginRight: 6, verticalAlign: "-2px" }} />
                Local folder
              </Tabs.Tab>
              <Tabs.Tab value="clone" className={ui.tabTrigger}>
                <GitBranch size={13} style={{ marginRight: 6, verticalAlign: "-2px" }} />
                Clone URL
              </Tabs.Tab>
              <Tabs.Tab value="create" className={ui.tabTrigger}>
                <FolderPlus size={13} style={{ marginRight: 6, verticalAlign: "-2px" }} />
                Create new
              </Tabs.Tab>
            </Tabs.List>

            <Tabs.Panel value="local" className={ui.tabPanel}>
              <FolderBrowser
                nodeId={targetNodeId}
                initialPath={initialBrowseDir || undefined}
                quickSelectLabel="Add"
                onDirectoryLoaded={(res) => {
                  setCurrentDir(res);
                  saveBrowseDir(res.currentPath);
                }}
                onQuickSelect={(entryPath) => void addLocalPath(entryPath)}
              />

              {currentDir && !currentDir.isGitRepo && (
                <div className={styles.noteText}>
                  This folder is not a Git repository. You can still add it—tasks will edit files
                  directly without worktree isolation or Git diffs.
                </div>
              )}

              <div className={ui.dialogActions}>
                <Dialog.Close className={ui.btn} disabled={busy}>
                  Cancel
                </Dialog.Close>
                <button
                  type="button"
                  className={`${ui.btn} ${ui.btnPrimary}`}
                  disabled={busy || !currentDir}
                  onClick={() => {
                    if (currentDir) void addLocalPath(currentDir.currentPath);
                  }}
                >
                  <FolderGit2 size={13} />
                  {busy
                    ? "Adding..."
                    : currentDir
                      ? `Add "${getBasename(currentDir.currentPath)}"`
                      : "Add folder"}
                </button>
              </div>
            </Tabs.Panel>

            <Tabs.Panel value="clone" className={ui.tabPanel}>
              <form
                onSubmit={(e) => void handleCloneSubmit(e)}
                style={{ display: "flex", flexDirection: "column", gap: 12 }}
              >
                <label className={ui.field}>
                  <span className={ui.fieldLabel}>Repository URL</span>
                  <input
                    className={ui.input}
                    value={cloneUrl}
                    onChange={(e) => setCloneUrl(e.target.value)}
                    placeholder="https://github.com/org/repo.git or git@github.com:org/repo.git"
                    spellCheck={false}
                    required
                  />
                </label>

                <div className={ui.grid2}>
                  <label className={ui.field}>
                    <span className={ui.fieldLabel}>Clone into (parent folder)</span>
                    <div className={ui.row} style={{ flexWrap: "nowrap", gap: 6 }}>
                      <input
                        className={`${ui.input} mono`}
                        style={{ flex: 1, fontSize: 12 }}
                        value={cloneParentDir}
                        onChange={(e) => setCloneParentDir(e.target.value)}
                        placeholder="~/dev"
                        spellCheck={false}
                        required
                      />
                      <button
                        type="button"
                        className={ui.btn}
                        style={{ padding: "7px 9px", fontSize: 12 }}
                        onClick={() => setShowCloneBrowser((v) => !v)}
                      >
                        {showCloneBrowser ? "Hide" : "Browse"}
                      </button>
                    </div>
                  </label>

                  <label className={ui.field}>
                    <span className={ui.fieldLabel}>Folder name</span>
                    <input
                      className={`${ui.input} mono`}
                      style={{ fontSize: 12 }}
                      value={cloneFolderEdited ? cloneFolderName : deriveRepoFolderName(cloneUrl)}
                      onChange={(e) => {
                        setCloneFolderEdited(true);
                        setCloneFolderName(e.target.value);
                      }}
                      placeholder="auto-derived from URL"
                      spellCheck={false}
                    />
                  </label>
                </div>

                {showCloneBrowser && (
                  <FolderBrowser
                    nodeId={targetNodeId}
                    initialPath={cloneParentDir || undefined}
                    compact={true}
                    quickSelectLabel="Use"
                    onDirectoryLoaded={(res) => setCloneParentDir(res.currentPath)}
                    onQuickSelect={(entryPath) => {
                      setCloneParentDir(entryPath);
                      setShowCloneBrowser(false);
                    }}
                  />
                )}

                {cloneParentDir.trim() && effectiveCloneFolder && (
                  <div className={styles.previewBox}>
                    <span>Destination</span>
                    <span className={styles.previewPath}>
                      {joinPreviewPath(cloneParentDir, effectiveCloneFolder)}
                    </span>
                  </div>
                )}

                <div className={ui.dialogActions}>
                  <Dialog.Close className={ui.btn} disabled={busy}>
                    Cancel
                  </Dialog.Close>
                  <button
                    type="submit"
                    className={`${ui.btn} ${ui.btnPrimary}`}
                    disabled={busy || !cloneUrl.trim() || !cloneParentDir.trim()}
                  >
                    <GitBranch size={13} />
                    {busy ? "Cloning..." : "Clone & add"}
                  </button>
                </div>
              </form>
            </Tabs.Panel>

            <Tabs.Panel value="create" className={ui.tabPanel}>
              <form
                onSubmit={(e) => void handleCreateSubmit(e)}
                style={{ display: "flex", flexDirection: "column", gap: 12 }}
              >
                <div className={ui.grid2}>
                  <label className={ui.field}>
                    <span className={ui.fieldLabel}>Folder / repository name</span>
                    <input
                      className={`${ui.input} mono`}
                      style={{ fontSize: 12.5 }}
                      value={createName}
                      onChange={(e) => setCreateName(e.target.value)}
                      placeholder="my-project"
                      spellCheck={false}
                      required
                    />
                  </label>

                  <label className={ui.field}>
                    <span className={ui.fieldLabel}>Create in (parent folder)</span>
                    <div className={ui.row} style={{ flexWrap: "nowrap", gap: 6 }}>
                      <input
                        className={`${ui.input} mono`}
                        style={{ flex: 1, fontSize: 12 }}
                        value={createParentDir}
                        onChange={(e) => setCreateParentDir(e.target.value)}
                        placeholder="~/dev"
                        spellCheck={false}
                        required
                      />
                      <button
                        type="button"
                        className={ui.btn}
                        style={{ padding: "7px 9px", fontSize: 12 }}
                        onClick={() => setShowCreateBrowser((v) => !v)}
                      >
                        {showCreateBrowser ? "Hide" : "Browse"}
                      </button>
                    </div>
                  </label>
                </div>

                {showCreateBrowser && (
                  <FolderBrowser
                    nodeId={targetNodeId}
                    initialPath={createParentDir || undefined}
                    compact={true}
                    quickSelectLabel="Use"
                    onDirectoryLoaded={(res) => setCreateParentDir(res.currentPath)}
                    onQuickSelect={(entryPath) => {
                      setCreateParentDir(entryPath);
                      setShowCreateBrowser(false);
                    }}
                  />
                )}

                <div
                  className={ui.rowBetween}
                  style={{
                    flexWrap: "nowrap",
                    gap: 14,
                    padding: "10px 12px",
                    borderRadius: "var(--radius-sm)",
                    border: "1px solid var(--border-hairline)",
                    background: "var(--bg-canvas)",
                  }}
                >
                  <div
                    style={{
                      flex: 1,
                      minWidth: 0,
                      display: "flex",
                      flexDirection: "column",
                      gap: 2,
                    }}
                  >
                    <span style={{ fontSize: 12.5, fontWeight: 560 }}>
                      Initialize Git repository
                    </span>
                    <span className={styles.noteText}>
                      {createInitGit
                        ? "Runs git init with an initial commit so tasks can use isolated worktrees and diffs immediately."
                        : "Creates a plain folder. Tasks will edit files directly without worktree isolation."}
                    </span>
                  </div>
                  <Switch.Root
                    className={ui.switchRoot}
                    style={{ flexShrink: 0 }}
                    checked={createInitGit}
                    onCheckedChange={(checked) => setCreateInitGit(Boolean(checked))}
                    aria-label="Initialize Git repository"
                  >
                    <Switch.Thumb className={ui.switchThumb} />
                  </Switch.Root>
                </div>

                {createParentDir.trim() && createName.trim() && (
                  <div className={styles.previewBox}>
                    <span>Destination</span>
                    <span className={styles.previewPath}>
                      {joinPreviewPath(createParentDir, createName)}
                    </span>
                  </div>
                )}

                <div className={ui.dialogActions}>
                  <Dialog.Close className={ui.btn} disabled={busy}>
                    Cancel
                  </Dialog.Close>
                  <button
                    type="submit"
                    className={`${ui.btn} ${ui.btnPrimary}`}
                    disabled={busy || !createName.trim() || !createParentDir.trim()}
                  >
                    <FolderPlus size={13} />
                    {busy ? "Creating..." : "Create & add"}
                  </button>
                </div>
              </form>
            </Tabs.Panel>
          </Tabs.Root>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
