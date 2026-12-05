import { FolderSearch, GitBranch, Plus } from "lucide-react";
import { useState } from "react";
import { vaelApi } from "../api/client.js";
import { useVaelStore } from "../store/vael-store.js";
import layout from "../styles/layout.module.css";
import ui from "../styles/ui.module.css";

export function ReposView() {
  const repos = useVaelStore((s) => s.repos);
  const refreshRepos = useVaelStore((s) => s.refreshRepos);

  const [scanRoot, setScanRoot] = useState("/home/ubuntu/dev");
  const [remoteUrl, setRemoteUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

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
      setStatusMsg(`Registered remote repo '${repo.slug}' (bare_pool fallback).`);
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={layout.fullPage}>
      <div>
        <h2 style={{ margin: 0, fontSize: 18, fontWeight: 650 }}>Repository Registry</h2>
        <p style={{ margin: "4px 0 0", color: "var(--text-secondary)", fontSize: 12.5 }}>
          Local-first Git worktree sources with automatic Bare Pool fallback for remote-only repos.
        </p>
      </div>

      <div className={ui.grid2}>
        <form className={ui.card} onSubmit={handleScan}>
          <strong>Scan Local Directory</strong>
          <div className={ui.row}>
            <input
              className={ui.input}
              style={{ flex: 1 }}
              value={scanRoot}
              onChange={(e) => setScanRoot(e.target.value)}
              placeholder="/home/ubuntu/dev"
            />
            <button type="submit" className={`${ui.btn} ${ui.btnPrimary}`} disabled={busy}>
              <FolderSearch size={14} /> Scan
            </button>
          </div>
        </form>

        <form className={ui.card} onSubmit={handleRegisterRemote}>
          <strong>Register Remote Repo (Bare Pool)</strong>
          <div className={ui.row}>
            <input
              className={ui.input}
              style={{ flex: 1 }}
              value={remoteUrl}
              onChange={(e) => setRemoteUrl(e.target.value)}
              placeholder="https://github.com/org/repo.git"
            />
            <button type="submit" className={ui.btn} disabled={busy}>
              <Plus size={14} /> Add
            </button>
          </div>
        </form>
      </div>

      {statusMsg && (
        <div className={ui.card} style={{ padding: "10px 14px", borderColor: "var(--accent)" }}>
          {statusMsg}
        </div>
      )}

      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {repos.length === 0 ? (
          <div className={ui.emptyState}>
            <span>
              No repositories indexed yet. Scan a directory above to power repo-less planning.
            </span>
          </div>
        ) : (
          repos.map((r) => (
            <div key={r.id} className={ui.card} style={{ padding: 14, gap: 6 }}>
              <div className={ui.rowBetween}>
                <div className={ui.row}>
                  <strong className="mono">{r.slug}</strong>
                  <span className={ui.monoChip}>
                    <GitBranch size={11} style={{ marginRight: 4, verticalAlign: "middle" }} />
                    {r.defaultBranch}
                  </span>
                  {r.stack.map((tag) => (
                    <span key={tag} className={ui.badge} data-tone="active">
                      {tag}
                    </span>
                  ))}
                </div>
                <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                  {r.id}
                </span>
              </div>
              {r.summary && (
                <div style={{ fontSize: 12.5, color: "var(--text-secondary)" }}>{r.summary}</div>
              )}
              <div className={ui.row}>
                {r.locations.map((loc) => (
                  <span key={loc.id} className={ui.monoChip}>
                    {loc.nodeId}: {loc.sourceMode} ({loc.localPath ?? loc.barePath ?? "remote"})
                  </span>
                ))}
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
