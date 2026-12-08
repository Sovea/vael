import type { RepoWithLocations } from "@vael/shared";
import { Check, FolderSearch, GitBranch, Pencil, Plus, Trash2, X } from "lucide-react";
import { useState } from "react";
import { vaelApi } from "../api/client.js";
import { useVaelStore } from "../store/vael-store.js";
import layout from "../styles/layout.module.css";
import ui from "../styles/ui.module.css";

export function ReposView() {
  const repos = useVaelStore((s) => s.repos);
  const refreshRepos = useVaelStore((s) => s.refreshRepos);

  const [scanRoot, setScanRoot] = useState("");
  const [remoteUrl, setRemoteUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editBranch, setEditBranch] = useState("");
  const [editPatterns, setEditPatterns] = useState("");
  const [editSummary, setEditSummary] = useState("");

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

  return (
    <div style={{ height: "100%", overflowY: "auto" }}>
      <div className={layout.fullPage}>
        <div>
          <h2 style={{ margin: 0, fontSize: 18, fontWeight: 650, letterSpacing: "-0.02em" }}>
            Repositories
          </h2>
          <p style={{ margin: "4px 0 0", color: "var(--text-secondary)", fontSize: 13 }}>
            Index local code folders or add remote Git URLs so agents can mount isolated worktrees
            on demand.
          </p>
        </div>

        <div
          style={{
            display: "flex",
            flexDirection: "column",
            borderTop: "1px solid var(--border-hairline)",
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

        {statusMsg && (
          <div style={{ fontSize: 12.5, color: "var(--text-secondary)" }}>{statusMsg}</div>
        )}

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
                        style={{ padding: "4px 8px", fontSize: 12, color: "var(--status-failed)" }}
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
      </div>
    </div>
  );
}
