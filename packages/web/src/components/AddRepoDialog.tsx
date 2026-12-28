import { Dialog } from "@base-ui/react/dialog";
import { Tabs } from "@base-ui/react/tabs";
import type { BrowseDirectoryResult, RepoWithLocations } from "@vael/shared";
import { FolderGit2, FolderOpen, FolderPlus, GitBranch, Server, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { vaelApi } from "../api/client.js";
import { useHost } from "../host/index.js";
import { resolveDefaultOnlineNodeId } from "../lib/machines.js";
import { isLocalMachine } from "../lib/providers.js";
import { useVaelStore } from "../store/vael-store.js";
import styles from "../styles/folder-browser.module.css";
import ui from "../styles/ui.module.css";
import { Select } from "../ui/index.js";
import { FolderBrowser } from "./FolderBrowser.js";

const LAST_BROWSE_DIR_KEY = "vael.lastRepoBrowseDir";

function getBrowseDirStorageKey(nodeId?: string): string {
  return nodeId ? `${LAST_BROWSE_DIR_KEY}:${nodeId}` : LAST_BROWSE_DIR_KEY;
}

function getSavedBrowseDir(nodeId?: string, allowLegacyFallback = false): string {
  try {
    const scoped = localStorage.getItem(getBrowseDirStorageKey(nodeId));
    if (scoped) return scoped;
    if (allowLegacyFallback) {
      return localStorage.getItem(LAST_BROWSE_DIR_KEY) ?? "";
    }
    return "";
  } catch {
    return "";
  }
}

function saveBrowseDir(dir: string, nodeId?: string): void {
  try {
    if (dir.trim()) {
      localStorage.setItem(getBrowseDirStorageKey(nodeId), dir.trim());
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
  defaultNodeId,
  linkRepo = null,
  onAdded,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  defaultNodeId?: string | null;
  linkRepo?: RepoWithLocations | null;
  onAdded?: (repo: RepoWithLocations, message: string, nodeId?: string) => void;
}) {
  const nodes = useVaelStore((s) => s.nodes);
  const refreshRepos = useVaelStore((s) => s.refreshRepos);

  const onlineNodes = useMemo(() => nodes.filter((n) => n.status === "online"), [nodes]);
  const defaultOnlineNodeId = useMemo(() => resolveDefaultOnlineNodeId(nodes), [nodes]);
  const [targetNodeId, setTargetNodeId] = useState<string | undefined>(undefined);
  const [offlineFallbackNotice, setOfflineFallbackNotice] = useState<string | null>(null);
  const [mode, setMode] = useState<AddMode>("local");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dropActive, setDropActive] = useState(false);
  const prevOpenRef = useRef(false);
  const host = useHost();
  const selectedTargetNode = useMemo(
    () => (targetNodeId ? nodes.find((n) => n.id === targetNodeId) : undefined),
    [nodes, targetNodeId],
  );
  const canUseNativeLocalPicker =
    host.capabilities.nativeDirectoryPicker &&
    Boolean(host.pickLocalDirectory) &&
    (!selectedTargetNode || isLocalMachine(selectedTargetNode));
  const canUseNativeFileDrop =
    host.capabilities.nativeFileDropPath &&
    Boolean(host.resolveDroppedFilePath) &&
    (!selectedTargetNode || isLocalMachine(selectedTargetNode));

  // Local folder tab state
  const [initialBrowseDir, setInitialBrowseDir] = useState<string>("");
  const [currentDir, setCurrentDir] = useState<BrowseDirectoryResult | null>(null);

  // Clone tab state
  const [cloneUrl, setCloneUrl] = useState("");
  const [cloneParentDir, setCloneParentDir] = useState<string>("");
  const [cloneFolderName, setCloneFolderName] = useState("");
  const [cloneFolderEdited, setCloneFolderEdited] = useState(false);
  const [showCloneBrowser, setShowCloneBrowser] = useState(false);

  // Create new tab state
  const [createName, setCreateName] = useState("");
  const [createParentDir, setCreateParentDir] = useState<string>("");
  const [showCreateBrowser, setShowCreateBrowser] = useState(false);

  // Initialize dialog state only on open transition so live node heartbeats never wipe user input
  useEffect(() => {
    const justOpened = open && !prevOpenRef.current;
    prevOpenRef.current = open;
    if (!justOpened) return;

    setError(null);
    setMode("local");
    const requestedNode = defaultNodeId ? nodes.find((n) => n.id === defaultNodeId) : undefined;
    const preferredOnline =
      requestedNode && requestedNode.status === "online"
        ? requestedNode.id
        : (defaultOnlineNodeId ?? onlineNodes[0]?.id);
    const fallbackNode = preferredOnline ? nodes.find((n) => n.id === preferredOnline) : undefined;
    if (requestedNode && requestedNode.status !== "online") {
      setOfflineFallbackNotice(
        fallbackNode
          ? `${requestedNode.name} is ${requestedNode.status}. Adding to ${fallbackNode.name} instead.`
          : `${requestedNode.name} is ${requestedNode.status}. Reconnect a machine to add repositories.`,
      );
    } else {
      setOfflineFallbackNotice(null);
    }
    setTargetNodeId(preferredOnline);
    const saved = getSavedBrowseDir(preferredOnline, preferredOnline === defaultOnlineNodeId);
    setInitialBrowseDir(saved);
    setCurrentDir(null);
    setCloneUrl(linkRepo?.remoteUrl ?? "");
    setCloneFolderName("");
    setCloneFolderEdited(false);
    setShowCloneBrowser(false);
    setCloneParentDir(saved);
    setCreateParentDir(saved);
  }, [open, defaultNodeId, defaultOnlineNodeId, linkRepo, nodes, onlineNodes]);

  // Recover cleanly if the currently chosen machine goes offline while the dialog stays open
  useEffect(() => {
    if (!open || !targetNodeId) return;
    if (onlineNodes.some((n) => n.id === targetNodeId)) return;
    const nextOnline = defaultOnlineNodeId ?? onlineNodes[0]?.id;
    if (nextOnline && nextOnline !== targetNodeId) {
      const prevNode = nodes.find((n) => n.id === targetNodeId);
      const nextNode = nodes.find((n) => n.id === nextOnline);
      if (prevNode && nextNode) {
        setOfflineFallbackNotice(
          `${prevNode.name} went offline. Switched target to ${nextNode.name}.`,
        );
      }
      const saved = getSavedBrowseDir(nextOnline, nextOnline === defaultOnlineNodeId);
      setTargetNodeId(nextOnline);
      setInitialBrowseDir(saved);
      setCurrentDir(null);
      setCloneParentDir(saved);
      setCreateParentDir(saved);
    }
  }, [open, targetNodeId, defaultOnlineNodeId, nodes, onlineNodes]);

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
        repoId: linkRepo?.id,
        localPath: localPath.trim(),
        nodeId: targetNodeId,
      });
      await refreshRepos();
      const parentOfAdded = currentDir?.parentPath ?? currentDir?.currentPath ?? "";
      if (parentOfAdded) saveBrowseDir(parentOfAdded, targetNodeId);
      const label =
        repo.name && repo.name.toLowerCase() !== repo.slug.toLowerCase()
          ? `${repo.name} (${repo.slug} · ${repo.defaultBranch})`
          : `${repo.slug} (${repo.defaultBranch})`;
      onAdded?.(
        repo,
        linkRepo
          ? `Linked local folder for ${repo.slug} on ${selectedTargetNode?.name ?? "target machine"}.`
          : `Added repository ${label}.`,
        targetNodeId,
      );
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
      saveBrowseDir(cloneParentDir.trim(), targetNodeId);
      await refreshRepos();
      setCloneUrl("");
      setCloneFolderName("");
      setCloneFolderEdited(false);
      setShowCloneBrowser(false);
      const label =
        repo.name && repo.name.toLowerCase() !== repo.slug.toLowerCase()
          ? `${repo.name} (${repo.slug} · ${repo.defaultBranch})`
          : `${repo.slug} (${repo.defaultBranch})`;
      onAdded?.(repo, `Cloned and added ${label}.`, targetNodeId);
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
        nodeId: targetNodeId,
      });
      saveBrowseDir(createParentDir.trim(), targetNodeId);
      await refreshRepos();
      setCreateName("");
      setShowCreateBrowser(false);
      const label =
        repo.name && repo.name.toLowerCase() !== repo.slug.toLowerCase()
          ? `${repo.name} (${repo.slug} · ${repo.defaultBranch})`
          : `${repo.slug} (${repo.defaultBranch})`;
      onAdded?.(repo, `Created Git repository ${label}.`, targetNodeId);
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
              <Dialog.Title className={ui.dialogTitle}>
                {linkRepo ? `Link local folder for ${linkRepo.slug}` : "Add repository"}
              </Dialog.Title>
              <Dialog.Description className={ui.dialogDesc}>
                {linkRepo
                  ? `Select an existing Git checkout on ${selectedTargetNode?.name ?? "this machine"} to enable local directory mounts${linkRepo.remoteUrl ? ", or clone it locally." : "."}`
                  : "Add a local Git repository, clone one, or create a new one."}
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

          {nodes.length > 1 && (
            <div className={ui.field}>
              <span className={ui.fieldLabel}>
                <Server size={11} style={{ marginRight: 4, verticalAlign: "middle" }} />
                Target machine
              </span>
              <Select
                ariaLabel="Target machine"
                placeholder="Select machine"
                value={targetNodeId ?? ""}
                options={nodes.map((n) => ({
                  value: n.id,
                  label: n.name,
                  badge: `${n.os}/${n.arch}`,
                  description: n.status !== "online" ? `Status: ${n.status}` : undefined,
                  disabled: n.status !== "online",
                }))}
                onChange={(nextVal) => {
                  const nextId = nextVal || undefined;
                  const saved = getSavedBrowseDir(nextId, nextId === defaultOnlineNodeId);
                  setTargetNodeId(nextId);
                  setOfflineFallbackNotice(null);
                  setInitialBrowseDir(saved);
                  setCurrentDir(null);
                  setCloneParentDir(saved);
                  setCreateParentDir(saved);
                }}
              />
            </div>
          )}

          {offlineFallbackNotice && (
            <div className={styles.noteText} style={{ marginTop: -4 }}>
              {offlineFallbackNotice}
            </div>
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
              {(!linkRepo || Boolean(linkRepo.remoteUrl)) && (
                <Tabs.Tab value="clone" className={ui.tabTrigger}>
                  <GitBranch size={13} style={{ marginRight: 6, verticalAlign: "-2px" }} />
                  Clone URL
                </Tabs.Tab>
              )}
              {!linkRepo && (
                <Tabs.Tab value="create" className={ui.tabTrigger}>
                  <FolderPlus size={13} style={{ marginRight: 6, verticalAlign: "-2px" }} />
                  Create new
                </Tabs.Tab>
              )}
            </Tabs.List>

            <Tabs.Panel
              value="local"
              className={ui.tabPanel}
              onDragOver={
                canUseNativeFileDrop
                  ? (e) => {
                      e.preventDefault();
                      if (!dropActive) setDropActive(true);
                    }
                  : undefined
              }
              onDragLeave={canUseNativeFileDrop ? () => setDropActive(false) : undefined}
              onDrop={
                canUseNativeFileDrop
                  ? (e) => {
                      e.preventDefault();
                      setDropActive(false);
                      const droppedFile = e.dataTransfer.files[0];
                      const resolvedPath = droppedFile
                        ? host.resolveDroppedFilePath?.(droppedFile)
                        : null;
                      if (resolvedPath) {
                        void addLocalPath(resolvedPath);
                      }
                    }
                  : undefined
              }
            >
              {dropActive && (
                <div className={styles.noteText}>
                  Drop folder to register it as a local Git repository.
                </div>
              )}

              <FolderBrowser
                key={targetNodeId ?? "default"}
                nodeId={targetNodeId}
                initialPath={initialBrowseDir || undefined}
                quickSelectLabel={linkRepo ? "Link" : "Add"}
                quickSelectGitOnly={true}
                onDirectoryLoaded={(res) => {
                  setCurrentDir(res);
                  saveBrowseDir(res.currentPath, targetNodeId);
                }}
                onQuickSelect={(entryPath) => void addLocalPath(entryPath)}
              />

              {currentDir && !currentDir.isGitRepo && (
                <div className={styles.noteText}>
                  This folder is not a Git repository. Run <code>git init</code> in it and create an
                  initial commit, or start a new repository from the Create new tab.
                </div>
              )}

              <div className={ui.dialogActions}>
                <Dialog.Close className={ui.btn} disabled={busy}>
                  Cancel
                </Dialog.Close>
                {canUseNativeLocalPicker && (
                  <button
                    type="button"
                    className={ui.btn}
                    disabled={busy}
                    onClick={() => {
                      void host
                        .pickLocalDirectory?.({ title: "Select Git repository folder" })
                        .then((picked) => {
                          if (picked) void addLocalPath(picked);
                        })
                        .catch((err: unknown) => {
                          setError(err instanceof Error ? err.message : String(err));
                        });
                    }}
                  >
                    <FolderOpen size={13} />
                    Choose folder…
                  </button>
                )}
                <button
                  type="button"
                  className={`${ui.btn} ${ui.btnPrimary}`}
                  disabled={busy || !currentDir?.isGitRepo}
                  onClick={() => {
                    if (currentDir) void addLocalPath(currentDir.currentPath);
                  }}
                >
                  <FolderGit2 size={13} />
                  {busy
                    ? linkRepo
                      ? "Linking..."
                      : "Adding..."
                    : currentDir
                      ? `${linkRepo ? "Link" : "Add"} "${getBasename(currentDir.currentPath)}"`
                      : linkRepo
                        ? "Link folder"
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
                    key={`clone:${targetNodeId ?? "default"}`}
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
                    key={`create:${targetNodeId ?? "default"}`}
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
