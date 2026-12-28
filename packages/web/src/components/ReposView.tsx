import type { NodeRecord, RepoWithLocations } from "@vael/shared";
import {
  Check,
  FolderPlus,
  GitBranch,
  Globe,
  Network,
  Pencil,
  Plus,
  Trash2,
  X,
} from "lucide-react";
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
import ui from "../styles/ui.module.css";
import ws from "../styles/workspace-strip.module.css";
import { AddRepoDialog } from "./AddRepoDialog.js";
import { RepoTopologyCanvas } from "./RepoTopologyCanvas.js";

type ReposSubTab = "repos" | "map";

export function ReposView() {
  const repos = useVaelStore((s) => s.repos);
  const nodes = useVaelStore((s) => s.nodes);
  const refreshRepos = useVaelStore((s) => s.refreshRepos);
  const openNewTaskDraft = useVaelStore((s) => s.openNewTaskDraft);

  const [subTab, setSubTab] = useState<ReposSubTab>("repos");
  const [selectedMachineId, setSelectedMachineId] = useState<string | null>(null);
  const [addDialogOpen, setAddDialogOpen] = useState(false);
  const [linkTargetRepo, setLinkTargetRepo] = useState<RepoWithLocations | null>(null);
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
      setStatusMsg("Repository settings updated.");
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
      setStatusMsg(`Removed ${repo.slug}.`);
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div style={{ height: "100%", overflowY: "auto" }}>
      <div className={layout.fullPage}>
        <div className={ui.rowBetween}>
          <div>
            <h2 style={{ margin: 0, fontSize: 18, fontWeight: 650, letterSpacing: "-0.02em" }}>
              Repositories & Topology
            </h2>
            <p style={{ margin: "4px 0 0", color: "var(--text-secondary)", fontSize: 13 }}>
              Manage your repository pool and see which repositories change together across tasks.
            </p>
          </div>
          <button
            type="button"
            className={`${ui.btn} ${ui.btnPrimary}`}
            onClick={() => setAddDialogOpen(true)}
          >
            <Plus size={14} />
            {selectedMachine && selectedMachine.status === "online"
              ? `Add repo on ${selectedMachine.name}`
              : "Add repository"}
          </button>
        </div>

        <div className={ws.subTabBar}>
          <button
            type="button"
            className={ws.subTabBtn}
            data-active={subTab === "repos" ? "true" : "false"}
            onClick={() => setSubTab("repos")}
          >
            <span>Repositories</span>
            <span className={ui.countPill}>{repos.length}</span>
          </button>
          <button
            type="button"
            className={ws.subTabBtn}
            data-active={subTab === "map" ? "true" : "false"}
            onClick={() => setSubTab("map")}
          >
            <Network size={13} />
            <span>Map</span>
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
              <fieldset className={ws.machineFilterBar} aria-label="Filter by machine">
                <button
                  type="button"
                  className={ws.machineFilterPill}
                  aria-pressed={selectedMachineId === null}
                  data-active={selectedMachineId === null ? "true" : "false"}
                  onClick={() => setSelectedMachineId(null)}
                >
                  <span>All machines</span>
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
                <span>
                  No repositories registered yet. Add a local Git repository, clone a Git URL, or
                  create a new repository.
                </span>
                <button
                  type="button"
                  className={`${ui.btn} ${ui.btnPrimary}`}
                  onClick={() => setAddDialogOpen(true)}
                >
                  <Plus size={14} /> Add repository
                </button>
              </div>
            ) : selectedMachine && groupedForSelectedMachine ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                {groupedForSelectedMachine.local.length === 0 ? (
                  <div className={ui.emptyState}>
                    <span>
                      No local repositories on <strong>{selectedMachine.name}</strong> yet.
                      {groupedForSelectedMachine.remoteClone.length > 0
                        ? ` ${groupedForSelectedMachine.remoteClone.length} registered repositor${groupedForSelectedMachine.remoteClone.length === 1 ? "y" : "ies"} can still be cloned on demand from remote.`
                        : ""}
                      {selectedMachine.status !== "online"
                        ? ` ${selectedMachine.name} is currently ${selectedMachine.status} — reconnect it in Machines to add local folders.`
                        : ""}
                    </span>
                    {selectedMachine.status === "online" && (
                      <button
                        type="button"
                        className={`${ui.btn} ${ui.btnPrimary}`}
                        onClick={() => setAddDialogOpen(true)}
                      >
                        <Plus size={14} /> Add repo on {selectedMachine.name}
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
                      <span>Cloneable from remote on {selectedMachine.name}</span>
                      <span className={ui.countPill}>
                        {groupedForSelectedMachine.remoteClone.length}
                      </span>
                    </div>
                    {groupedForSelectedMachine.remoteClone.map((r) =>
                      renderRepoRow(r, { canLinkOnSelectedMachine: true }),
                    )}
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
          if (!nextOpen) setLinkTargetRepo(null);
        }}
        defaultNodeId={selectedMachineId}
        linkRepo={linkTargetRepo}
        onAdded={(_repo, message) => {
          setLinkTargetRepo(null);
          setStatusMsg(message);
        }}
      />
    </div>
  );

  function renderRepoRow(r: RepoWithLocations, options?: { canLinkOnSelectedMachine?: boolean }) {
    const isEditing = editingId === r.id;
    return (
      <div
        key={r.id}
        style={{
          padding: "14px 0",
          borderBottom: "1px solid var(--border-hairline)",
          display: "flex",
          flexDirection: "column",
          gap: 6,
        }}
      >
        <div className={ui.rowBetween}>
          <div className={ui.row} style={{ gap: 8, flexWrap: "wrap" }}>
            <strong
              className={r.name.toLowerCase() === r.slug.toLowerCase() ? "mono" : undefined}
              style={{ fontSize: 13.5 }}
            >
              {r.name.toLowerCase() === r.slug.toLowerCase() ? r.slug : r.name}
            </strong>
            {r.name.toLowerCase() !== r.slug.toLowerCase() && (
              <span
                className="mono"
                style={{
                  fontSize: 11.5,
                  color: "var(--text-muted)",
                  padding: "1px 6px",
                  borderRadius: "var(--radius-sm)",
                  background: "var(--bg-surface-hover)",
                }}
              >
                {r.slug}
              </span>
            )}
            <span
              className="mono"
              style={{
                fontSize: 12,
                color: "var(--text-muted)",
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
              }}
            >
              <GitBranch size={11} />
              {r.defaultBranch}
            </span>
            {hasMultipleMachines && r.remoteUrl && (
              <span
                className={ui.badge}
                data-tone="closed"
                title={`Can be cloned on any machine from ${r.remoteUrl}`}
                style={{ fontSize: 11 }}
              >
                <Globe size={10} /> Remote cloneable
              </span>
            )}
          </div>

          <div className={ui.row} style={{ gap: 6 }}>
            {options?.canLinkOnSelectedMachine &&
              selectedMachine &&
              selectedMachine.status === "online" && (
                <button
                  type="button"
                  className={ui.btn}
                  style={{ padding: "4px 8px", fontSize: 12 }}
                  disabled={busy}
                  onClick={() => {
                    setLinkTargetRepo(r);
                    setAddDialogOpen(true);
                  }}
                >
                  <FolderPlus size={12} />
                  Link local folder
                </button>
              )}
            <button
              type="button"
              className={`${ui.btn} ${ui.btnGhost}`}
              style={{ padding: "4px 8px", fontSize: 12 }}
              disabled={busy}
              onClick={() => (isEditing ? setEditingId(null) : beginEdit(r))}
            >
              {isEditing ? <X size={12} /> : <Pencil size={12} />}
              {isEditing ? "Cancel" : "Edit"}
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
              title="Remove repository from index"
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
                <span className={ui.fieldLabel}>Default branch</span>
                <input
                  className={ui.input}
                  style={{ fontFamily: "var(--font-mono)", fontSize: 12 }}
                  value={editBranch}
                  onChange={(e) => setEditBranch(e.target.value)}
                />
              </div>
              <div className={ui.field}>
                <span className={ui.fieldLabel}>
                  Env files to copy into worktrees (comma-separated)
                </span>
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
              <span className={ui.fieldLabel}>Summary</span>
              <input
                className={ui.input}
                style={{ fontSize: 12.5 }}
                placeholder="Brief description for repo-less task discovery..."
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
                <Check size={12} /> Save
              </button>
            </div>
          </form>
        ) : (
          <>
            {r.summary && (
              <div style={{ fontSize: 12.5, color: "var(--text-secondary)" }}>{r.summary}</div>
            )}
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                gap: 4,
                fontSize: 12,
                color: "var(--text-muted)",
              }}
            >
              {r.locations.map((loc) => {
                const ownerNode = nodeById.get(loc.nodeId);
                const isBareOnly = loc.sourceMode === "bare_pool" && !loc.localPath;
                return (
                  <div
                    key={loc.id}
                    className={ui.row}
                    style={{ gap: 8, flexWrap: "wrap", alignItems: "center" }}
                  >
                    {hasMultipleMachines && (
                      <span
                        className={ui.badge}
                        data-tone={ownerNode?.status === "online" ? "review" : "closed"}
                        style={{ fontSize: 11, gap: 5 }}
                      >
                        <span
                          className={layout.machineBeaconSm}
                          data-state={getMachineBeaconState(ownerNode)}
                        />
                        <span>{ownerNode?.name ?? loc.nodeId}</span>
                      </span>
                    )}
                    <span className="mono">{loc.localPath ?? loc.barePath ?? "remote"}</span>
                    {isBareOnly && (
                      <span style={{ fontSize: 11, color: "var(--text-muted)" }}>(bare cache)</span>
                    )}
                  </div>
                );
              })}
              {r.envCopyPatterns.length > 0 && (
                <span className="mono">env: {r.envCopyPatterns.join(", ")}</span>
              )}
            </div>
          </>
        )}
      </div>
    );
  }
}
