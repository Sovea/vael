import { Dialog } from "@base-ui/react/dialog";
import { Tabs } from "@base-ui/react/tabs";
import { useT } from "@vael/i18n/react";
import type { BrowseDirectoryResult, NodeRecord, RepoWithLocations } from "@vael/shared";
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

function getBasename(p: string, fallback: string): string {
  const trimmed = p.replace(/[\\/]+$/, "");
  if (!trimmed) return p || fallback;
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
  const { t, rich } = useT();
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

  const formatNodeStatus = useMemo(
    () => (status: NodeRecord["status"]) => {
      switch (status) {
        case "online":
          return t("common.status.online");
        case "draining":
          return t("fleet.nodes.statusDraining");
        case "incompatible":
          return t("fleet.nodes.statusIncompatible");
        default:
          return t("common.status.offline");
      }
    },
    [t],
  );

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
      const statusText = formatNodeStatus(requestedNode.status);
      setOfflineFallbackNotice(
        fallbackNode
          ? t("fleet.addRepo.offlineFallbackSwitched", {
              requested: requestedNode.name,
              status: statusText,
              fallback: fallbackNode.name,
            })
          : t("fleet.addRepo.offlineFallbackNone", {
              requested: requestedNode.name,
              status: statusText,
            }),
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
  }, [open, defaultNodeId, defaultOnlineNodeId, formatNodeStatus, linkRepo, nodes, onlineNodes, t]);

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
          t("fleet.addRepo.switchedOfflineTarget", {
            previous: prevNode.name,
            next: nextNode.name,
          }),
        );
      }
      const saved = getSavedBrowseDir(nextOnline, nextOnline === defaultOnlineNodeId);
      setTargetNodeId(nextOnline);
      setInitialBrowseDir(saved);
      setCurrentDir(null);
      setCloneParentDir(saved);
      setCreateParentDir(saved);
    }
  }, [open, targetNodeId, defaultOnlineNodeId, nodes, onlineNodes, t]);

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
          ? t("fleet.addRepo.linkedMessage", {
              slug: repo.slug,
              machine: selectedTargetNode?.name ?? t("fleet.addRepo.targetMachineFallback"),
            })
          : t("fleet.addRepo.addedMessage", { label }),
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
      onAdded?.(repo, t("fleet.addRepo.clonedMessage", { label }), targetNodeId);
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
      onAdded?.(repo, t("fleet.addRepo.createdMessage", { label }), targetNodeId);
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
                {linkRepo
                  ? t("fleet.addRepo.titleLink", { slug: linkRepo.slug })
                  : t("fleet.addRepo.titleAdd")}
              </Dialog.Title>
              <Dialog.Description className={ui.dialogDesc}>
                {linkRepo
                  ? linkRepo.remoteUrl
                    ? t("fleet.addRepo.descLinkWithClone", {
                        machine: selectedTargetNode?.name ?? t("fleet.addRepo.thisMachineFallback"),
                      })
                    : t("fleet.addRepo.descLinkLocalOnly", {
                        machine: selectedTargetNode?.name ?? t("fleet.addRepo.thisMachineFallback"),
                      })
                  : t("fleet.addRepo.descAdd")}
              </Dialog.Description>
            </div>
            <Dialog.Close
              className={`${ui.btn} ${ui.btnGhost}`}
              style={{ padding: "5px 6px", flexShrink: 0 }}
              aria-label={t("fleet.addRepo.closeDialogAria")}
            >
              <X size={14} />
            </Dialog.Close>
          </div>

          {nodes.length > 1 && (
            <div className={ui.field}>
              <span className={ui.fieldLabel}>
                <Server size={11} style={{ marginRight: 4, verticalAlign: "middle" }} />
                {t("fleet.addRepo.targetMachine")}
              </span>
              <Select
                ariaLabel={t("fleet.addRepo.targetMachine")}
                placeholder={t("fleet.addRepo.selectMachinePlaceholder")}
                value={targetNodeId ?? ""}
                options={nodes.map((n) => ({
                  value: n.id,
                  label: n.name,
                  badge: `${n.os}/${n.arch}`,
                  description:
                    n.status !== "online"
                      ? t("fleet.addRepo.machineStatus", { status: formatNodeStatus(n.status) })
                      : undefined,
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
                {t("fleet.addRepo.tabLocal")}
              </Tabs.Tab>
              {(!linkRepo || Boolean(linkRepo.remoteUrl)) && (
                <Tabs.Tab value="clone" className={ui.tabTrigger}>
                  <GitBranch size={13} style={{ marginRight: 6, verticalAlign: "-2px" }} />
                  {t("fleet.addRepo.tabClone")}
                </Tabs.Tab>
              )}
              {!linkRepo && (
                <Tabs.Tab value="create" className={ui.tabTrigger}>
                  <FolderPlus size={13} style={{ marginRight: 6, verticalAlign: "-2px" }} />
                  {t("fleet.addRepo.tabCreate")}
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
              {dropActive && <div className={styles.noteText}>{t("fleet.addRepo.dropHint")}</div>}

              <FolderBrowser
                key={targetNodeId ?? "default"}
                nodeId={targetNodeId}
                initialPath={initialBrowseDir || undefined}
                quickSelectLabel={
                  linkRepo ? t("fleet.addRepo.actionLink") : t("common.actions.add")
                }
                quickSelectGitOnly={true}
                onDirectoryLoaded={(res) => {
                  setCurrentDir(res);
                  saveBrowseDir(res.currentPath, targetNodeId);
                }}
                onQuickSelect={(entryPath) => void addLocalPath(entryPath)}
              />

              {currentDir && !currentDir.isGitRepo && (
                <div className={styles.noteText}>
                  {rich("fleet.addRepo.notGitRepoHint", undefined, {
                    code: (children) => <code>{children}</code>,
                  })}
                </div>
              )}

              <div className={ui.dialogActions}>
                <Dialog.Close className={ui.btn} disabled={busy}>
                  {t("common.actions.cancel")}
                </Dialog.Close>
                {canUseNativeLocalPicker && (
                  <button
                    type="button"
                    className={ui.btn}
                    disabled={busy}
                    onClick={() => {
                      void host
                        .pickLocalDirectory?.({ title: t("fleet.addRepo.pickFolderTitle") })
                        .then((picked) => {
                          if (picked) void addLocalPath(picked);
                        })
                        .catch((err: unknown) => {
                          setError(err instanceof Error ? err.message : String(err));
                        });
                    }}
                  >
                    <FolderOpen size={13} />
                    {t("fleet.addRepo.chooseFolder")}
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
                      ? t("fleet.addRepo.linking")
                      : t("fleet.addRepo.adding")
                    : currentDir
                      ? linkRepo
                        ? t("fleet.addRepo.linkNamed", {
                            name: getBasename(
                              currentDir.currentPath,
                              t("fleet.addRepo.folderFallback"),
                            ),
                          })
                        : t("fleet.addRepo.addNamed", {
                            name: getBasename(
                              currentDir.currentPath,
                              t("fleet.addRepo.folderFallback"),
                            ),
                          })
                      : linkRepo
                        ? t("fleet.addRepo.linkFolder")
                        : t("fleet.addRepo.addFolder")}
                </button>
              </div>
            </Tabs.Panel>

            <Tabs.Panel value="clone" className={ui.tabPanel}>
              <form
                onSubmit={(e) => void handleCloneSubmit(e)}
                style={{ display: "flex", flexDirection: "column", gap: 12 }}
              >
                <label className={ui.field}>
                  <span className={ui.fieldLabel}>{t("fleet.addRepo.repoUrlLabel")}</span>
                  <input
                    className={ui.input}
                    value={cloneUrl}
                    onChange={(e) => setCloneUrl(e.target.value)}
                    placeholder={t("fleet.addRepo.repoUrlPlaceholder")}
                    spellCheck={false}
                    required
                  />
                </label>

                <div className={ui.grid2}>
                  <label className={ui.field}>
                    <span className={ui.fieldLabel}>{t("fleet.addRepo.cloneParentLabel")}</span>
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
                        {showCloneBrowser
                          ? t("fleet.addRepo.hideBrowser")
                          : t("fleet.addRepo.browse")}
                      </button>
                    </div>
                  </label>

                  <label className={ui.field}>
                    <span className={ui.fieldLabel}>{t("fleet.addRepo.folderNameLabel")}</span>
                    <input
                      className={`${ui.input} mono`}
                      style={{ fontSize: 12 }}
                      value={cloneFolderEdited ? cloneFolderName : deriveRepoFolderName(cloneUrl)}
                      onChange={(e) => {
                        setCloneFolderEdited(true);
                        setCloneFolderName(e.target.value);
                      }}
                      placeholder={t("fleet.addRepo.folderNamePlaceholder")}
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
                    quickSelectLabel={t("fleet.addRepo.actionUse")}
                    onDirectoryLoaded={(res) => setCloneParentDir(res.currentPath)}
                    onQuickSelect={(entryPath) => {
                      setCloneParentDir(entryPath);
                      setShowCloneBrowser(false);
                    }}
                  />
                )}

                {cloneParentDir.trim() && effectiveCloneFolder && (
                  <div className={styles.previewBox}>
                    <span>{t("fleet.addRepo.destination")}</span>
                    <span className={styles.previewPath}>
                      {joinPreviewPath(cloneParentDir, effectiveCloneFolder)}
                    </span>
                  </div>
                )}

                <div className={ui.dialogActions}>
                  <Dialog.Close className={ui.btn} disabled={busy}>
                    {t("common.actions.cancel")}
                  </Dialog.Close>
                  <button
                    type="submit"
                    className={`${ui.btn} ${ui.btnPrimary}`}
                    disabled={busy || !cloneUrl.trim() || !cloneParentDir.trim()}
                  >
                    <GitBranch size={13} />
                    {busy ? t("fleet.addRepo.cloning") : t("fleet.addRepo.cloneAndAdd")}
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
                    <span className={ui.fieldLabel}>{t("fleet.addRepo.createNameLabel")}</span>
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
                    <span className={ui.fieldLabel}>{t("fleet.addRepo.createParentLabel")}</span>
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
                        {showCreateBrowser
                          ? t("fleet.addRepo.hideBrowser")
                          : t("fleet.addRepo.browse")}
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
                    quickSelectLabel={t("fleet.addRepo.actionUse")}
                    onDirectoryLoaded={(res) => setCreateParentDir(res.currentPath)}
                    onQuickSelect={(entryPath) => {
                      setCreateParentDir(entryPath);
                      setShowCreateBrowser(false);
                    }}
                  />
                )}

                {createParentDir.trim() && createName.trim() && (
                  <div className={styles.previewBox}>
                    <span>{t("fleet.addRepo.destination")}</span>
                    <span className={styles.previewPath}>
                      {joinPreviewPath(createParentDir, createName)}
                    </span>
                  </div>
                )}

                <div className={ui.dialogActions}>
                  <Dialog.Close className={ui.btn} disabled={busy}>
                    {t("common.actions.cancel")}
                  </Dialog.Close>
                  <button
                    type="submit"
                    className={`${ui.btn} ${ui.btnPrimary}`}
                    disabled={busy || !createName.trim() || !createParentDir.trim()}
                  >
                    <FolderPlus size={13} />
                    {busy ? t("fleet.addRepo.creating") : t("fleet.addRepo.createAndAdd")}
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
