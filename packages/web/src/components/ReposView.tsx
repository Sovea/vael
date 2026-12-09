import type { RepoRelationKind, RepoWithLocations } from "@vael/shared";
import {
  ArrowRight,
  Check,
  FolderSearch,
  GitBranch,
  Layers,
  Link2,
  Network,
  Pencil,
  Plus,
  Trash2,
  X,
} from "lucide-react";
import { useState } from "react";
import { vaelApi } from "../api/client.js";
import { formatRelationLabel } from "../lib/repo-topology.js";
import { useVaelStore } from "../store/vael-store.js";
import layout from "../styles/layout.module.css";
import ui from "../styles/ui.module.css";
import ws from "../styles/workspace-strip.module.css";
import { RepoTopologyCanvas } from "./RepoTopologyCanvas.js";

type ReposSubTab = "repos" | "map" | "stacks" | "relations";

export function ReposView() {
  const repos = useVaelStore((s) => s.repos);
  const repoEdges = useVaelStore((s) => s.repoEdges);
  const repoStacks = useVaelStore((s) => s.repoStacks);
  const refreshRepos = useVaelStore((s) => s.refreshRepos);
  const selectTask = useVaelStore((s) => s.selectTask);
  const openNewTaskDraftWithRepos = useVaelStore((s) => s.openNewTaskDraftWithRepos);

  const [subTab, setSubTab] = useState<ReposSubTab>("repos");
  const [scanRoot, setScanRoot] = useState("");
  const [remoteUrl, setRemoteUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editBranch, setEditBranch] = useState("");
  const [editPatterns, setEditPatterns] = useState("");
  const [editSummary, setEditSummary] = useState("");

  // Stack creation form
  const [stackName, setStackName] = useState("");
  const [stackDesc, setStackDesc] = useState("");
  const [stackRepoIds, setStackRepoIds] = useState<string[]>([]);

  // Relation creation form
  const [edgeSource, setEdgeSource] = useState("");
  const [edgeTarget, setEdgeTarget] = useState("");
  const [edgeRelation, setEdgeRelation] = useState<RepoRelationKind>("consumes_api");
  const [edgeNote, setEdgeNote] = useState("");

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

  async function handleScan(e: React.FormEvent) {
    e.preventDefault();
    if (!scanRoot.trim()) return;
    setBusy(true);
    setStatusMsg(null);
    try {
      const roots = scanRoot
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const { repos: indexed } = await vaelApi.scanRepos(roots, 2);
      await refreshRepos();
      setStatusMsg(`Indexed ${indexed.length} local repositories.`);
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleRegisterRemote(e: React.FormEvent) {
    e.preventDefault();
    if (!remoteUrl.trim()) return;
    setBusy(true);
    setStatusMsg(null);
    try {
      const { repo } = await vaelApi.registerRepo({ remoteUrl: remoteUrl.trim() });
      await refreshRepos();
      setRemoteUrl("");
      setStatusMsg(`Added ${repo.slug}.`);
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  function toggleStackRepo(repoId: string) {
    setStackRepoIds((prev) =>
      prev.includes(repoId) ? prev.filter((id) => id !== repoId) : [...prev, repoId],
    );
  }

  async function handleCreateStack(e: React.FormEvent) {
    e.preventDefault();
    if (!stackName.trim() || stackRepoIds.length === 0) return;
    setBusy(true);
    setStatusMsg(null);
    try {
      const { stack } = await vaelApi.upsertRepoStack({
        name: stackName.trim(),
        description: stackDesc.trim(),
        repoRefs: stackRepoIds,
      });
      await refreshRepos();
      setStackName("");
      setStackDesc("");
      setStackRepoIds([]);
      setStatusMsg(`Saved stack "${stack.name}".`);
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteStack(stackId: string, name: string) {
    setBusy(true);
    setStatusMsg(null);
    try {
      await vaelApi.deleteRepoStack(stackId);
      await refreshRepos();
      setStatusMsg(`Removed stack "${name}".`);
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleCreateEdge(e: React.FormEvent) {
    e.preventDefault();
    if (!edgeSource || !edgeTarget || edgeSource === edgeTarget) return;
    setBusy(true);
    setStatusMsg(null);
    try {
      const { edge } = await vaelApi.upsertRepoEdge({
        sourceRepoRef: edgeSource,
        targetRepoRef: edgeTarget,
        relation: edgeRelation,
        note: edgeNote.trim(),
      });
      await refreshRepos();
      setEdgeNote("");
      setStatusMsg(`Saved relation ${edge.sourceSlug} → ${edge.targetSlug}.`);
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteEdge(edgeId: string) {
    setBusy(true);
    setStatusMsg(null);
    try {
      await vaelApi.deleteRepoEdge(edgeId);
      await refreshRepos();
      setStatusMsg("Removed relation.");
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div style={{ height: "100%", overflowY: "auto" }}>
      <div className={layout.fullPage}>
        <div>
          <h2 style={{ margin: 0, fontSize: 18, fontWeight: 650, letterSpacing: "-0.02em" }}>
            Repositories & Topology
          </h2>
          <p style={{ margin: "4px 0 0", color: "var(--text-secondary)", fontSize: 13 }}>
            Manage your repository pool, reusable multi-repo stacks, and cross-repo contracts that
            compound across tasks.
          </p>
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
          <button
            type="button"
            className={ws.subTabBtn}
            data-active={subTab === "stacks" ? "true" : "false"}
            onClick={() => setSubTab("stacks")}
          >
            <Layers size={13} />
            <span>Stacks</span>
            <span className={ui.countPill}>{repoStacks.length}</span>
          </button>
          <button
            type="button"
            className={ws.subTabBtn}
            data-active={subTab === "relations" ? "true" : "false"}
            onClick={() => setSubTab("relations")}
          >
            <Link2 size={13} />
            <span>Relations</span>
            <span className={ui.countPill}>{repoEdges.length}</span>
          </button>
        </div>

        {statusMsg && (
          <div style={{ fontSize: 12.5, color: "var(--text-secondary)" }}>{statusMsg}</div>
        )}

        {subTab === "map" && (
          <div style={{ height: "min(600px, calc(100vh - 240px))", minHeight: 440 }}>
            <RepoTopologyCanvas
              mode="global"
              onStartTaskWithRepo={(slug) => openNewTaskDraftWithRepos([slug])}
            />
          </div>
        )}

        {subTab === "repos" && (
          <>
            <div
              style={{
                display: "flex",
                flexDirection: "column",
              }}
            >
              <form
                onSubmit={handleScan}
                style={{
                  padding: "16px 0",
                  borderBottom: "1px solid var(--border-hairline)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 8,
                }}
              >
                <span style={{ fontSize: 13, fontWeight: 600 }}>Scan a local folder</span>
                <div className={ui.row} style={{ flexWrap: "nowrap" }}>
                  <input
                    className={ui.input}
                    style={{ flex: 1 }}
                    value={scanRoot}
                    onChange={(e) => setScanRoot(e.target.value)}
                    placeholder="~/dev or /path/to/projects (comma-separated)"
                  />
                  <button
                    type="submit"
                    className={`${ui.btn} ${ui.btnPrimary}`}
                    disabled={busy || !scanRoot.trim()}
                  >
                    <FolderSearch size={14} /> Scan
                  </button>
                </div>
              </form>

              <form
                onSubmit={handleRegisterRemote}
                style={{
                  padding: "16px 0",
                  borderBottom: "1px solid var(--border-hairline)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 8,
                }}
              >
                <span style={{ fontSize: 13, fontWeight: 600 }}>Add a remote repository</span>
                <div className={ui.row} style={{ flexWrap: "nowrap" }}>
                  <input
                    className={ui.input}
                    style={{ flex: 1 }}
                    value={remoteUrl}
                    onChange={(e) => setRemoteUrl(e.target.value)}
                    placeholder="https://github.com/org/repo.git"
                  />
                  <button type="submit" className={ui.btn} disabled={busy || !remoteUrl.trim()}>
                    <Plus size={14} /> Add
                  </button>
                </div>
              </form>
            </div>

            <div style={{ display: "flex", flexDirection: "column" }}>
              {repos.length === 0 ? (
                <div className={ui.emptyState}>
                  <span>No repositories indexed yet. Scan a folder above to get started.</span>
                </div>
              ) : (
                repos.map((r) => {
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
                        <div className={ui.row}>
                          <strong className="mono" style={{ fontSize: 13.5 }}>
                            {r.slug}
                          </strong>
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
                          {r.stack.map((tag) => (
                            <span key={tag} className={ui.badge} data-tone="closed">
                              {tag}
                            </span>
                          ))}
                        </div>

                        <div className={ui.row} style={{ gap: 6 }}>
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
                          <div
                            style={{ display: "grid", gridTemplateColumns: "180px 1fr", gap: 10 }}
                          >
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
                            <div style={{ fontSize: 12.5, color: "var(--text-secondary)" }}>
                              {r.summary}
                            </div>
                          )}
                          <div
                            className={ui.row}
                            style={{ gap: 12, fontSize: 12, color: "var(--text-muted)" }}
                          >
                            {r.locations.map((loc) => (
                              <span key={loc.id} className="mono">
                                {loc.localPath ?? loc.barePath ?? "remote"}
                              </span>
                            ))}
                            {r.envCopyPatterns.length > 0 && (
                              <span className="mono">env: {r.envCopyPatterns.join(", ")}</span>
                            )}
                          </div>
                        </>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </>
        )}

        {subTab === "stacks" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
            <form
              onSubmit={(e) => void handleCreateStack(e)}
              style={{
                padding: "16px",
                background: "var(--bg-surface)",
                border: "1px solid var(--border-hairline)",
                borderRadius: "var(--radius-md)",
                display: "flex",
                flexDirection: "column",
                gap: 10,
              }}
            >
              <span style={{ fontSize: 13, fontWeight: 600 }}>Create a reusable Repo Stack</span>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                <input
                  className={ui.input}
                  placeholder="Stack name (e.g. Fullstack Checkout)"
                  value={stackName}
                  onChange={(e) => setStackName(e.target.value)}
                  required
                />
                <input
                  className={ui.input}
                  placeholder="Description (optional)"
                  value={stackDesc}
                  onChange={(e) => setStackDesc(e.target.value)}
                />
              </div>
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                {repos.map((r) => {
                  const picked = stackRepoIds.includes(r.id);
                  return (
                    <button
                      key={r.id}
                      type="button"
                      className={ui.btn}
                      style={{
                        padding: "4px 9px",
                        fontSize: 12,
                        borderColor: picked ? "var(--brand-gold)" : undefined,
                        background: picked ? "var(--status-decision-bg)" : undefined,
                      }}
                      onClick={() => toggleStackRepo(r.id)}
                    >
                      {picked && <Check size={11} color="var(--brand-gold)" />}
                      <span className="mono">{r.slug}</span>
                    </button>
                  );
                })}
              </div>
              <div>
                <button
                  type="submit"
                  className={`${ui.btn} ${ui.btnPrimary}`}
                  disabled={busy || !stackName.trim() || stackRepoIds.length === 0}
                >
                  <Plus size={13} /> Save stack
                </button>
              </div>
            </form>

            {repoStacks.length === 0 ? (
              <div className={ui.emptyState}>
                <span>
                  No saved stacks yet. Create one above, or click &ldquo;Save stack&rdquo; inside
                  any multi-repo task.
                </span>
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                {repoStacks.map((stk) => (
                  <div key={stk.id} className={ws.relationCard}>
                    <div style={{ display: "flex", flexDirection: "column", gap: 6, minWidth: 0 }}>
                      <div className={ui.row} style={{ gap: 8 }}>
                        <Layers size={13} color="var(--brand-gold)" />
                        <strong style={{ fontSize: 13.5 }}>{stk.name}</strong>
                        <span
                          className="mono"
                          style={{ fontSize: 11.5, color: "var(--text-muted)" }}
                        >
                          @{stk.slug}
                        </span>
                        {stk.sourceTaskId && (
                          <button
                            type="button"
                            className={`${ui.btn} ${ui.btnGhost}`}
                            style={{ padding: "2px 6px", fontSize: 11 }}
                            onClick={() => selectTask(stk.sourceTaskId ?? null)}
                          >
                            from task
                          </button>
                        )}
                      </div>
                      {stk.description && (
                        <span style={{ fontSize: 12.5, color: "var(--text-secondary)" }}>
                          {stk.description}
                        </span>
                      )}
                      <div className={ui.row} style={{ gap: 6, flexWrap: "wrap" }}>
                        {stk.repoSlugs.map((slug) => (
                          <span key={slug} className={ui.monoChip}>
                            {slug}
                          </span>
                        ))}
                      </div>
                    </div>
                    <button
                      type="button"
                      className={`${ui.btn} ${ui.btnGhost}`}
                      style={{ padding: "4px 6px", color: "var(--status-failed)" }}
                      title="Delete stack"
                      disabled={busy}
                      onClick={() => void handleDeleteStack(stk.id, stk.name)}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {subTab === "relations" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
            <form
              onSubmit={(e) => void handleCreateEdge(e)}
              style={{
                padding: "16px",
                background: "var(--bg-surface)",
                border: "1px solid var(--border-hairline)",
                borderRadius: "var(--radius-md)",
                display: "flex",
                flexDirection: "column",
                gap: 10,
              }}
            >
              <span style={{ fontSize: 13, fontWeight: 600 }}>Record a cross-repo relation</span>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 8 }}>
                <select
                  className={ui.select}
                  value={edgeSource}
                  onChange={(e) => setEdgeSource(e.target.value)}
                  required
                >
                  <option value="">Source repo...</option>
                  {repos.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.slug}
                    </option>
                  ))}
                </select>
                <select
                  className={ui.select}
                  value={edgeRelation}
                  onChange={(e) => setEdgeRelation(e.target.value as RepoRelationKind)}
                >
                  <option value="consumes_api">consumes_api</option>
                  <option value="depends_on">depends_on</option>
                  <option value="shares_contract">shares_contract</option>
                  <option value="co_changes_with">co_changes_with</option>
                </select>
                <select
                  className={ui.select}
                  value={edgeTarget}
                  onChange={(e) => setEdgeTarget(e.target.value)}
                  required
                >
                  <option value="">Target repo...</option>
                  {repos.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.slug}
                    </option>
                  ))}
                </select>
              </div>
              <input
                className={ui.input}
                placeholder="Cross-repo contract note (projected into workspaces when both repos mount)"
                value={edgeNote}
                onChange={(e) => setEdgeNote(e.target.value)}
              />
              <div>
                <button
                  type="submit"
                  className={`${ui.btn} ${ui.btnPrimary}`}
                  disabled={busy || !edgeSource || !edgeTarget || edgeSource === edgeTarget}
                >
                  <Plus size={13} /> Save relation
                </button>
              </div>
            </form>

            {repoEdges.length === 0 ? (
              <div className={ui.emptyState}>
                <span>
                  No cross-repo relations yet. Scan local folders, complete multi-repo tasks, or add
                  a contract above.
                </span>
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                {repoEdges.map((edge) => (
                  <div key={edge.id} className={ws.relationCard}>
                    <div style={{ display: "flex", flexDirection: "column", gap: 5, minWidth: 0 }}>
                      <div className={ws.relationEdgeLine}>
                        <span className="mono" style={{ fontWeight: 600 }}>
                          {edge.sourceSlug}
                        </span>
                        <ArrowRight size={13} color="var(--text-muted)" />
                        <span className={ws.relationKindBadge}>
                          {formatRelationLabel(edge.relation, edge.weight)}
                        </span>
                        <ArrowRight size={13} color="var(--text-muted)" />
                        <span className="mono" style={{ fontWeight: 600 }}>
                          {edge.targetSlug}
                        </span>
                        <span className={ui.monoChip} style={{ opacity: 0.78 }}>
                          {edge.origin}
                        </span>
                      </div>
                      {edge.note && (
                        <span style={{ fontSize: 12.5, color: "var(--text-secondary)" }}>
                          {edge.note}
                        </span>
                      )}
                    </div>
                    <button
                      type="button"
                      className={`${ui.btn} ${ui.btnGhost}`}
                      style={{ padding: "4px 6px", color: "var(--status-failed)" }}
                      title="Delete relation"
                      disabled={busy}
                      onClick={() => void handleDeleteEdge(edge.id)}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
