import { useT } from "@vael/i18n/react";
import type { NodeRecord, RepoWithLocations } from "@vael/shared";
import { Check, GitBranch, Link2Off, Network, Pencil, Plus, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { vaelApi } from "../api/client.js";
import {
  getMachineBeaconState,
  getNodeLocalRepoCount,
  groupReposForMachine,
  resolveDefaultOnlineNodeId,
  resolvePreferredNodeIdForRepos,
} from "../lib/machines.js";
import { useVaelStore } from "../store/vael-store.js";
import layout from "../styles/layout.module.css";
import styles from "../styles/repos.module.css";
import ui from "../styles/ui.module.css";
import ws from "../styles/workspace-strip.module.css";
import { AddRepoDialog } from "./AddRepoDialog.js";
import { RepoTopologyCanvas } from "./RepoTopologyCanvas.js";

function formatCompactRemoteOrigin(rawUrl: string): string {
  const trimmed = rawUrl
    .trim()
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "");
  const scpMatch = /^[^@]+@([^:]+):(.+)$/.exec(trimmed);
  if (scpMatch?.[1] && scpMatch[2]) {
    return `${scpMatch[1]}/${scpMatch[2].replace(/^\/+/, "")}`;
  }
  try {
    const parsed = new URL(trimmed);
    return `${parsed.host}${parsed.pathname}`;
  } catch {
    return trimmed;
  }
}

type ReposSubTab = "repos" | "map";

export function ReposView() {
  const { t, rich } = useT();
  const repos = useVaelStore((s) => s.repos);
  const nodes = useVaelStore((s) => s.nodes);
  const refreshRepos = useVaelStore((s) => s.refreshRepos);
  const openNewTaskDraft = useVaelStore((s) => s.openNewTaskDraft);

  const [subTab, setSubTab] = useState<ReposSubTab>("repos");
  const [selectedMachineId, setSelectedMachineId] = useState<string | null>(null);
  const [addDialogOpen, setAddDialogOpen] = useState(false);
  const [linkTargetRepo, setLinkTargetRepo] = useState<RepoWithLocations | null>(null);
  const [linkDefaultNodeId, setLinkDefaultNodeId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editBranch, setEditBranch] = useState("");
  const [editPatterns, setEditPatterns] = useState("");
  const [editSummary, setEditSummary] = useState("");

  const hasMultipleMachines = nodes.length >= 2;
  const defaultOnlineNodeId = useMemo(() => resolveDefaultOnlineNodeId(nodes), [nodes]);
  const nodeById = useMemo(() => new Map<string, NodeRecord>(nodes.map((n) => [n.id, n])), [nodes]);
  const sortedNodes = useMemo(() => {
    const rank = (status: string) => (status === "online" ? 0 : status === "draining" ? 1 : 2);
    return [...nodes].sort((a, b) => {
      if (a.id === defaultOnlineNodeId && b.id !== defaultOnlineNodeId) return -1;
      if (b.id === defaultOnlineNodeId && a.id !== defaultOnlineNodeId) return 1;
      const diff = rank(a.status) - rank(b.status);
      if (diff !== 0) return diff;
      return a.name.localeCompare(b.name);
    });
  }, [nodes, defaultOnlineNodeId]);

  useEffect(() => {
    if (selectedMachineId && !nodes.some((n) => n.id === selectedMachineId)) {
      setSelectedMachineId(null);
    }
  }, [selectedMachineId, nodes]);

  const selectedMachine = selectedMachineId ? (nodeById.get(selectedMachineId) ?? null) : null;
  const groupedForSelectedMachine = useMemo(
    () => (selectedMachineId ? groupReposForMachine(repos, selectedMachineId, nodes) : null),
    [repos, selectedMachineId, nodes],
  );

  function formatNodeStatus(status: NodeRecord["status"]): string {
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
  }

  function beginEdit(repo: RepoWithLocations) {
    setEditingId(repo.id);
    setEditBranch(repo.defaultBranch);
    setEditPatterns(repo.envCopyPatterns.join(", "));
    setEditSummary(repo.summary);
    setStatusMsg(null);
  }

  async function handleSaveEdit(e: React.FormEvent, repoId: string) {
    e.preventDefault();
    setBusy(true);
    setStatusMsg(null);
    try {
      await vaelApi.updateRepo(repoId, {
        defaultBranch: editBranch.trim() || undefined,
        envCopyPatterns: editPatterns
          .split(",")
          .map((p) => p.trim())
          .filter(Boolean),
        summary: editSummary.trim(),
      });
      await refreshRepos();
      setEditingId(null);
      setStatusMsg(t("fleet.repos.settingsUpdated"));
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteRepo(repo: RepoWithLocations) {
    setBusy(true);
    setStatusMsg(null);
    try {
      await vaelApi.deleteRepo(repo.id);
      await refreshRepos();
      if (editingId === repo.id) setEditingId(null);
      setStatusMsg(t("fleet.repos.removedRepo", { slug: repo.slug }));
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleUnlinkLocation(repo: RepoWithLocations, nodeId: string) {
    setBusy(true);
    setStatusMsg(null);
    try {
      await vaelApi.removeRepoLocation(repo.id, nodeId);
      await refreshRepos();
      const machineName = nodeById.get(nodeId)?.name ?? nodeId;
      setStatusMsg(t("fleet.repos.unlinkedLocation", { slug: repo.slug, machine: machineName }));
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  function openLinkForRepo(repo: RepoWithLocations, preferredNodeId?: string | null) {
    setLinkTargetRepo(repo);
    setLinkDefaultNodeId(preferredNodeId ?? selectedMachineId ?? null);
    setAddDialogOpen(true);
  }

  return (
    <div style={{ height: "100%", overflowY: "auto" }}>
      <div className={layout.fullPage}>
        <div className={ui.rowBetween}>
          <div>
            <h2 style={{ margin: 0, fontSize: 18, fontWeight: 650, letterSpacing: "-0.02em" }}>
              {t("fleet.repos.title")}
            </h2>
            <p style={{ margin: "4px 0 0", color: "var(--text-secondary)", fontSize: 13 }}>
              {t("fleet.repos.subtitle")}
            </p>
          </div>
          <button
            type="button"
            className={`${ui.btn} ${ui.btnPrimary}`}
            onClick={() => setAddDialogOpen(true)}
          >
            <Plus size={14} />
            {selectedMachine && selectedMachine.status === "online"
              ? t("fleet.repos.addRepoOnMachine", { machine: selectedMachine.name })
              : t("fleet.repos.addRepo")}
          </button>
        </div>

        <div className={ws.subTabBar}>
          <button
            type="button"
            className={ws.subTabBtn}
            data-active={subTab === "repos" ? "true" : "false"}
            onClick={() => setSubTab("repos")}
          >
            <span>{t("fleet.repos.tabRepos")}</span>
            <span className={ui.countPill}>{repos.length}</span>
          </button>
          <button
            type="button"
            className={ws.subTabBtn}
            data-active={subTab === "map" ? "true" : "false"}
            onClick={() => setSubTab("map")}
          >
            <Network size={13} />
            <span>{t("fleet.repos.tabMap")}</span>
          </button>
        </div>

        {statusMsg && (
          <div style={{ fontSize: 12.5, color: "var(--text-secondary)" }}>{statusMsg}</div>
        )}

        {subTab === "map" && (
          <div style={{ height: "min(600px, calc(100vh - 240px))", minHeight: 440 }}>
            <RepoTopologyCanvas
              mode="global"
              onStartTaskWithRepo={(slug) =>
                openNewTaskDraft({
                  repos: [slug],
                  nodeId:
                    selectedMachineId ??
                    resolvePreferredNodeIdForRepos([slug], repos, nodes) ??
                    undefined,
                })
              }
            />
          </div>
        )}

        {subTab === "repos" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            {hasMultipleMachines && (
              <fieldset
                className={ws.machineFilterBar}
                aria-label={t("fleet.repos.filterByMachineAria")}
              >
                <button
                  type="button"
                  className={ws.machineFilterPill}
                  aria-pressed={selectedMachineId === null}
                  data-active={selectedMachineId === null ? "true" : "false"}
                  onClick={() => setSelectedMachineId(null)}
                >
                  <span>{t("fleet.repos.allMachines")}</span>
                  <span className={ui.countPill}>{repos.length}</span>
                </button>
                {sortedNodes.map((node) => {
                  const localCount = getNodeLocalRepoCount(node.id, repos);
                  const active = selectedMachineId === node.id;
                  return (
                    <button
                      key={node.id}
                      type="button"
                      className={ws.machineFilterPill}
                      aria-pressed={active}
                      data-active={active ? "true" : "false"}
                      onClick={() => setSelectedMachineId(active ? null : node.id)}
                    >
                      <span
                        className={layout.machineBeaconSm}
                        data-state={getMachineBeaconState(node)}
                      />
                      <span className={ws.machineFilterPillLabel}>{node.name}</span>
                      <span className={ui.countPill}>{localCount}</span>
                    </button>
                  );
                })}
              </fieldset>
            )}

            {repos.length === 0 ? (
              <div className={ui.emptyState}>
                <span>{t("fleet.repos.emptyAll")}</span>
                <button
                  type="button"
                  className={`${ui.btn} ${ui.btnPrimary}`}
                  onClick={() => setAddDialogOpen(true)}
                >
                  <Plus size={14} /> {t("fleet.repos.addRepo")}
                </button>
              </div>
            ) : selectedMachine && groupedForSelectedMachine ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                {groupedForSelectedMachine.local.length === 0 ? (
                  <div className={ui.emptyState}>
                    <span>
                      {rich(
                        "fleet.repos.emptyOnMachine",
                        { machine: selectedMachine.name },
                        { strong: (children) => <strong>{children}</strong> },
                      )}
                      {groupedForSelectedMachine.remoteClone.length > 0
                        ? ` ${t("fleet.repos.emptyOnMachineCloneableHint", { count: groupedForSelectedMachine.remoteClone.length })}`
                        : ""}
                      {selectedMachine.status !== "online"
                        ? ` ${t("fleet.repos.emptyOnMachineOfflineHint", { machine: selectedMachine.name, status: formatNodeStatus(selectedMachine.status) })}`
                        : ""}
                    </span>
                    {selectedMachine.status === "online" && (
                      <button
                        type="button"
                        className={`${ui.btn} ${ui.btnPrimary}`}
                        onClick={() => setAddDialogOpen(true)}
                      >
                        <Plus size={14} />{" "}
                        {t("fleet.repos.addRepoOnMachine", { machine: selectedMachine.name })}
                      </button>
                    )}
                  </div>
                ) : (
                  <div style={{ display: "flex", flexDirection: "column" }}>
                    {groupedForSelectedMachine.local.map((r) => renderRepoRow(r))}
                  </div>
                )}

                {groupedForSelectedMachine.remoteClone.length > 0 && (
                  <div style={{ display: "flex", flexDirection: "column" }}>
                    <div className={ws.repoGroupHeading}>
                      <span>
                        {t("fleet.repos.cloneableGroupHeading", { machine: selectedMachine.name })}
                      </span>
                      <span className={ui.countPill}>
                        {groupedForSelectedMachine.remoteClone.length}
                      </span>
                    </div>
                    {groupedForSelectedMachine.remoteClone.map((r) => renderRepoRow(r))}
                  </div>
                )}
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column" }}>
                {repos.map((r) => renderRepoRow(r))}
              </div>
            )}
          </div>
        )}
      </div>

      <AddRepoDialog
        open={addDialogOpen}
        onOpenChange={(nextOpen) => {
          setAddDialogOpen(nextOpen);
          if (!nextOpen) {
            setLinkTargetRepo(null);
            setLinkDefaultNodeId(null);
          }
        }}
        defaultNodeId={linkDefaultNodeId ?? selectedMachineId}
        linkRepo={linkTargetRepo}
        onAdded={(_repo, message) => {
          setLinkTargetRepo(null);
          setLinkDefaultNodeId(null);
          setStatusMsg(message);
        }}
      />
    </div>
  );

  function renderRepoRow(r: RepoWithLocations) {
    const isEditing = editingId === r.id;
    const compactOrigin = r.remoteUrl ? formatCompactRemoteOrigin(r.remoteUrl) : null;
    const localNodeIds = new Set(
      r.locations
        .filter((loc) => loc.sourceMode === "local" && Boolean(loc.localPath))
        .map((l) => l.nodeId),
    );
    const unlinkedOnlineNodes = hasMultipleMachines
      ? sortedNodes.filter((n) => n.status === "online" && !localNodeIds.has(n.id))
      : [];
    const selectedMachineLoc = selectedMachine
      ? (r.locations.find((loc) => loc.nodeId === selectedMachine.id) ?? null)
      : null;
    const canLinkInlineAllMachines =
      hasMultipleMachines && !selectedMachine && !isEditing && unlinkedOnlineNodes.length > 0;
    const inlineLinkTarget = unlinkedOnlineNodes[0] ?? null;

    return (
      <div key={r.id} className={styles.repoItem}>
        <div className={styles.repoHeader}>
          <div className={styles.repoIdentity}>
            <span
              className={`${styles.repoTitle} ${r.name.toLowerCase() === r.slug.toLowerCase() ? "mono" : ""}`}
            >
              {r.name.toLowerCase() === r.slug.toLowerCase() ? r.slug : r.name}
            </span>
            {r.name.toLowerCase() !== r.slug.toLowerCase() && (
              <span className={`${styles.repoSlugTag} mono`}>{r.slug}</span>
            )}
            <span className={`${styles.repoMeta} mono`}>
              <GitBranch size={11} />
              {r.defaultBranch}
            </span>
            {compactOrigin && (
              <span
                className={`${styles.repoOrigin} mono`}
                title={t("fleet.repos.remoteCloneableTitle", { url: r.remoteUrl ?? "" })}
              >
                {compactOrigin}
              </span>
            )}
          </div>

          <div className={styles.repoActions}>
            <button
              type="button"
              className={`${ui.btn} ${ui.btnGhost}`}
              style={{ padding: "4px 8px", fontSize: 12 }}
              disabled={busy}
              onClick={() => (isEditing ? setEditingId(null) : beginEdit(r))}
            >
              {isEditing ? <X size={12} /> : <Pencil size={12} />}
              {isEditing ? t("common.actions.cancel") : t("common.actions.edit")}
            </button>
            <button
              type="button"
              className={`${ui.btn} ${ui.btnGhost}`}
              style={{
                padding: "4px 8px",
                fontSize: 12,
                color: "var(--status-failed)",
              }}
              disabled={busy}
              title={t("fleet.repos.removeRepoTitle")}
              aria-label={t("fleet.repos.removeRepoTitle")}
              onClick={() => void handleDeleteRepo(r)}
            >
              <Trash2 size={12} />
            </button>
          </div>
        </div>

        {isEditing ? (
          <form
            onSubmit={(e) => void handleSaveEdit(e, r.id)}
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 8,
              marginTop: 6,
              padding: "12px",
              borderRadius: "var(--radius-md)",
              border: "1px solid var(--border-subtle)",
              background: "var(--bg-surface)",
            }}
          >
            <div style={{ display: "grid", gridTemplateColumns: "180px 1fr", gap: 10 }}>
              <div className={ui.field}>
                <span className={ui.fieldLabel}>{t("fleet.repos.fieldDefaultBranch")}</span>
                <input
                  className={ui.input}
                  style={{ fontFamily: "var(--font-mono)", fontSize: 12 }}
                  value={editBranch}
                  onChange={(e) => setEditBranch(e.target.value)}
                />
              </div>
              <div className={ui.field}>
                <span className={ui.fieldLabel}>{t("fleet.repos.fieldEnvPatterns")}</span>
                <input
                  className={ui.input}
                  style={{ fontFamily: "var(--font-mono)", fontSize: 12 }}
                  placeholder=".env.local, .env.development"
                  value={editPatterns}
                  onChange={(e) => setEditPatterns(e.target.value)}
                />
              </div>
            </div>
            <div className={ui.field}>
              <span className={ui.fieldLabel}>{t("fleet.repos.fieldSummary")}</span>
              <input
                className={ui.input}
                style={{ fontSize: 12.5 }}
                placeholder={t("fleet.repos.fieldSummaryPlaceholder")}
                value={editSummary}
                onChange={(e) => setEditSummary(e.target.value)}
              />
            </div>
            <div className={ui.row}>
              <button
                type="submit"
                className={`${ui.btn} ${ui.btnPrimary}`}
                style={{ fontSize: 12, padding: "5px 10px" }}
                disabled={busy}
              >
                <Check size={12} /> {t("common.actions.save")}
              </button>
            </div>
          </form>
        ) : (
          <>
            {r.summary && <div className={styles.repoSummary}>{r.summary}</div>}

            {hasMultipleMachines ? (
              <div className={styles.locationTree}>
                {selectedMachine ? (
                  (() => {
                    const isBareOnly =
                      selectedMachineLoc?.sourceMode === "bare_pool" &&
                      !selectedMachineLoc.localPath;
                    const hasLocal =
                      selectedMachineLoc?.sourceMode === "local" &&
                      Boolean(selectedMachineLoc.localPath);
                    const canUnlink =
                      Boolean(selectedMachineLoc) &&
                      (r.locations.length > 1 || Boolean(r.remoteUrl));
                    const canLinkOnSelected = selectedMachine.status === "online" && !hasLocal;
                    return (
                      <div className={styles.locationRow}>
                        <div className={styles.locationMain}>
                          <span className={styles.locationDevice}>
                            <span
                              className={layout.machineBeaconSm}
                              data-state={getMachineBeaconState(selectedMachine)}
                            />
                            <span className={styles.locationDeviceName}>
                              {selectedMachine.name}
                            </span>
                          </span>
                          {selectedMachineLoc ? (
                            <>
                              <span className={`${styles.locationPath} mono`}>
                                {selectedMachineLoc.localPath ??
                                  selectedMachineLoc.barePath ??
                                  t("fleet.repos.remoteLocation")}
                              </span>
                              {isBareOnly && (
                                <span className={styles.locationHint}>
                                  {t("fleet.repos.bareCacheTag")}
                                </span>
                              )}
                            </>
                          ) : (
                            <span className={styles.locationStatusText}>
                              {selectedMachine.status === "online"
                                ? t("fleet.repos.unlinkedCloneOnDemand")
                                : t("fleet.repos.unlinkedMachineStatus", {
                                    status: formatNodeStatus(selectedMachine.status),
                                  })}
                            </span>
                          )}
                        </div>
                        {(canLinkOnSelected || canUnlink) && (
                          <div className={styles.locationRowActions}>
                            {canLinkOnSelected && (
                              <button
                                type="button"
                                className={styles.locationLinkBtn}
                                disabled={busy}
                                onClick={() => openLinkForRepo(r, selectedMachine.id)}
                              >
                                <Plus size={11} />
                                {t("fleet.repos.linkLocalFolder")}
                              </button>
                            )}
                            {canUnlink && selectedMachineLoc && (
                              <button
                                type="button"
                                className={styles.locationUnlinkBtn}
                                disabled={busy}
                                title={t("fleet.repos.unlinkLocationTitle", {
                                  machine: selectedMachine.name,
                                })}
                                onClick={() => void handleUnlinkLocation(r, selectedMachine.id)}
                              >
                                <Link2Off
                                  size={11}
                                  style={{ marginRight: 4, verticalAlign: "-1.5px" }}
                                />
                                {t("fleet.repos.unlinkLocation")}
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })()
                ) : (
                  <>
                    {r.locations.length === 0 && r.remoteUrl && (
                      <div className={styles.locationRow}>
                        <span className={styles.locationPath}>{t("fleet.repos.pullOnDemand")}</span>
                      </div>
                    )}
                    {r.locations.map((loc) => {
                      const ownerNode = nodeById.get(loc.nodeId);
                      const isBareOnly = loc.sourceMode === "bare_pool" && !loc.localPath;
                      const canUnlink = r.locations.length > 1 || Boolean(r.remoteUrl);
                      return (
                        <div key={loc.id} className={styles.locationRow}>
                          <div className={styles.locationMain}>
                            <span className={styles.locationDevice}>
                              <span
                                className={layout.machineBeaconSm}
                                data-state={getMachineBeaconState(ownerNode)}
                              />
                              <span className={styles.locationDeviceName}>
                                {ownerNode?.name ?? loc.nodeId}
                              </span>
                            </span>
                            <span className={`${styles.locationPath} mono`}>
                              {loc.localPath ?? loc.barePath ?? t("fleet.repos.remoteLocation")}
                            </span>
                            {isBareOnly && (
                              <span className={styles.locationHint}>
                                {t("fleet.repos.bareCacheTag")}
                              </span>
                            )}
                          </div>
                          {canUnlink && (
                            <button
                              type="button"
                              className={styles.locationUnlinkBtn}
                              disabled={busy}
                              title={t("fleet.repos.unlinkLocationTitle", {
                                machine: ownerNode?.name ?? loc.nodeId,
                              })}
                              onClick={() => void handleUnlinkLocation(r, loc.nodeId)}
                            >
                              <Link2Off
                                size={11}
                                style={{ marginRight: 4, verticalAlign: "-1.5px" }}
                              />
                              {t("fleet.repos.unlinkLocation")}
                            </button>
                          )}
                        </div>
                      );
                    })}
                    {canLinkInlineAllMachines && inlineLinkTarget && (
                      <button
                        type="button"
                        className={styles.locationAddRow}
                        disabled={busy}
                        onClick={() => openLinkForRepo(r, inlineLinkTarget.id)}
                      >
                        <Plus size={11} />
                        <span>
                          {unlinkedOnlineNodes.length === 1
                            ? t("fleet.repos.linkOnDevice", { machine: inlineLinkTarget.name })
                            : t("fleet.repos.linkOnAnotherDevice")}
                        </span>
                      </button>
                    )}
                  </>
                )}
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                {r.locations.map((loc) => {
                  const isBareOnly = loc.sourceMode === "bare_pool" && !loc.localPath;
                  return (
                    <div key={loc.id} className={styles.singlePathRow}>
                      <span className="mono">
                        {loc.localPath ?? loc.barePath ?? t("fleet.repos.remoteLocation")}
                      </span>
                      {isBareOnly && (
                        <span className={styles.locationHint}>{t("fleet.repos.bareCacheTag")}</span>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {r.envCopyPatterns.length > 0 && (
              <div className={`${styles.envMeta} mono`}>env: {r.envCopyPatterns.join(", ")}</div>
            )}
          </>
        )}
      </div>
    );
  }
}
