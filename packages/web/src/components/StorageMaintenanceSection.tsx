import type { SystemStorageReport } from "@vael/shared";
import { Database, GitBranch, HardDrive, RefreshCw, Sparkles } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { vaelApi } from "../api/client.js";
import { useVaelStore } from "../store/vael-store.js";
import styles from "../styles/general.module.css";
import { Button, toast } from "../ui/index.js";

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

export function StorageMaintenanceSection() {
  const tasks = useVaelStore((s) => s.tasks);
  const selectTask = useVaelStore((s) => s.selectTask);
  const setNav = useVaelStore((s) => s.setNav);

  const [report, setReport] = useState<SystemStorageReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [compacting, setCompacting] = useState(false);
  const [pruningNodeId, setPruningNodeId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadStorage = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const { storage } = await vaelApi.getSystemStorage();
      setReport(storage);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadStorage();
  }, [loadStorage]);

  const handleCompactDb = useCallback(async () => {
    setCompacting(true);
    try {
      const { result, storage } = await vaelApi.compactSystemDatabase(true);
      setReport(storage);
      const saved = Math.max(0, result.logicalBytesBefore - result.logicalBytesAfter);
      toast.success(
        `Database compacted: ${formatBytes(result.logicalBytesBefore)} -> ${formatBytes(result.logicalBytesAfter)}` +
          (saved > 0 ? ` (reclaimed ${formatBytes(saved)})` : ""),
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setCompacting(false);
    }
  }, []);

  const handlePruneBranches = useCallback(
    async (nodeId: string, nodeName: string) => {
      setPruningNodeId(nodeId);
      try {
        const { result } = await vaelApi.pruneNodeMergedBranches(nodeId);
        toast.success(
          result.deletedBranches.length > 0
            ? `Pruned ${result.deletedBranches.length} merged branch(es) on ${nodeName}.`
            : `No merged branches to prune on ${nodeName}.`,
        );
        await loadStorage();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      } finally {
        setPruningNodeId(null);
      }
    },
    [loadStorage],
  );

  const taskTitleById = new Map(tasks.map((t) => [t.id, t.title]));

  return (
    <div
      data-setting-id="storage-maintenance"
      style={{ display: "flex", flexDirection: "column", gap: 16 }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          flexWrap: "wrap",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <Database size={15} />
          <strong>Hub SQLite &amp; Attachments</strong>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => void loadStorage()}
            disabled={loading || compacting}
          >
            <RefreshCw size={13} />
            <span>Refresh</span>
          </Button>
          <Button
            size="sm"
            variant="primary"
            onClick={() => void handleCompactDb()}
            disabled={loading || compacting}
          >
            <Sparkles size={13} />
            <span>{compacting ? "Compacting..." : "Compact Database"}</span>
          </Button>
        </div>
      </div>

      {error && <div className={styles.hint}>{error}</div>}

      {report && (
        <>
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
              gap: 10,
            }}
          >
            <div
              style={{
                padding: "10px 12px",
                borderRadius: 8,
                border: "1px solid var(--border-subtle)",
                background: "var(--surface-1)",
              }}
            >
              <div className={styles.hint}>Database + WAL</div>
              <div className="mono" style={{ fontSize: 14, fontWeight: 600, marginTop: 2 }}>
                {formatBytes(report.hub.dbBytes + report.hub.walBytes)}
              </div>
              <div className={styles.hint} style={{ fontSize: 11, marginTop: 2 }}>
                Freelist {Math.round(report.hub.freelistRatio * 100)}% (
                {formatBytes(report.hub.freelistBytes)})
              </div>
            </div>
            <div
              style={{
                padding: "10px 12px",
                borderRadius: 8,
                border: "1px solid var(--border-subtle)",
                background: "var(--surface-1)",
              }}
            >
              <div className={styles.hint}>Transcripts (Hot / Cold)</div>
              <div className="mono" style={{ fontSize: 14, fontWeight: 600, marginTop: 2 }}>
                {formatBytes(report.hub.hotTranscriptBytes + report.hub.coldToolBlobBytes)}
              </div>
              <div className={styles.hint} style={{ fontSize: 11, marginTop: 2 }}>
                {formatBytes(report.hub.hotTranscriptBytes)} hot ·{" "}
                {formatBytes(report.hub.coldToolBlobBytes)} cold gz
              </div>
            </div>
            <div
              style={{
                padding: "10px 12px",
                borderRadius: 8,
                border: "1px solid var(--border-subtle)",
                background: "var(--surface-1)",
              }}
            >
              <div className={styles.hint}>Events &amp; Outbox</div>
              <div className="mono" style={{ fontSize: 14, fontWeight: 600, marginTop: 2 }}>
                {formatBytes(report.hub.eventsBytes + report.hub.outboxBytes)}
              </div>
              <div className={styles.hint} style={{ fontSize: 11, marginTop: 2 }}>
                Events {formatBytes(report.hub.eventsBytes)} · Outbox{" "}
                {formatBytes(report.hub.outboxBytes)}
              </div>
            </div>
            <div
              style={{
                padding: "10px 12px",
                borderRadius: 8,
                border: "1px solid var(--border-subtle)",
                background: "var(--surface-1)",
              }}
            >
              <div className={styles.hint}>Attachments &amp; Backups</div>
              <div className="mono" style={{ fontSize: 14, fontWeight: 600, marginTop: 2 }}>
                {formatBytes(report.hub.attachmentsBytes + report.hub.backupsBytes)}
              </div>
              <div className={styles.hint} style={{ fontSize: 11, marginTop: 2 }}>
                {formatBytes(report.hub.attachmentsBytes)} files · {report.hub.backupCount} backups
              </div>
            </div>
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: 12, marginTop: 4 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <HardDrive size={15} />
              <strong>Execution Nodes (Worktrees, Agents &amp; Merged Branches)</strong>
            </div>

            {report.nodes.map((node) => {
              const prunableCount = node.usage?.prunableMergedBranches.length ?? 0;
              const topWorktrees = (node.usage?.worktrees ?? []).slice(0, 6);
              return (
                <div
                  key={node.nodeId}
                  style={{
                    padding: "12px 14px",
                    borderRadius: 8,
                    border: "1px solid var(--border-subtle)",
                    background: "var(--surface-1)",
                    display: "flex",
                    flexDirection: "column",
                    gap: 10,
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 10,
                      flexWrap: "wrap",
                    }}
                  >
                    <div>
                      <strong>{node.nodeName}</strong>{" "}
                      <span className={styles.hint}>({node.status})</span>
                      {node.usage && (
                        <div className={styles.hint} style={{ fontSize: 12, marginTop: 2 }}>
                          Workspaces {formatBytes(node.usage.tasksBytes)} · Agent binaries{" "}
                          {formatBytes(node.usage.agentBinariesBytes)} · Bare pool{" "}
                          {formatBytes(node.usage.barePoolBytes)}
                        </div>
                      )}
                      {node.error && (
                        <div className={styles.hint} style={{ fontSize: 12, marginTop: 2 }}>
                          {node.error}
                        </div>
                      )}
                    </div>
                    {node.usage && (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={prunableCount === 0 || pruningNodeId === node.nodeId}
                        onClick={() => void handlePruneBranches(node.nodeId, node.nodeName)}
                      >
                        <GitBranch size={13} />
                        <span>
                          {pruningNodeId === node.nodeId
                            ? "Pruning..."
                            : prunableCount > 0
                              ? `Prune ${prunableCount} Merged Branch${prunableCount === 1 ? "" : "es"}`
                              : "No Merged Branches"}
                        </span>
                      </Button>
                    )}
                  </div>

                  {topWorktrees.length > 0 && (
                    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                      {topWorktrees.map((wt) => {
                        const title = taskTitleById.get(wt.taskId) ?? wt.taskId;
                        return (
                          <div
                            key={wt.taskId}
                            style={{
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "space-between",
                              gap: 12,
                              fontSize: 12,
                            }}
                          >
                            <button
                              type="button"
                              onClick={() => {
                                selectTask(wt.taskId);
                                setNav("tasks");
                              }}
                              style={{
                                background: "none",
                                border: "none",
                                padding: 0,
                                color: "var(--text-primary)",
                                cursor: "pointer",
                                textAlign: "left",
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                              }}
                              title={title}
                            >
                              {title}
                              {!wt.active ? " (archived)" : ""}
                            </button>
                            <span className="mono" style={{ color: "var(--text-secondary)" }}>
                              {formatBytes(wt.bytes)}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
