import type { SystemStorageReport } from "@vael/shared";
import { GitBranch, RefreshCw, Sparkles } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { vaelApi } from "../api/client.js";
import { useVaelStore } from "../store/vael-store.js";
import styles from "../styles/storage-maintenance.module.css";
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

export function StorageMaintenanceSection({
  highlightedId = null,
}: {
  highlightedId?: string | null;
} = {}) {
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
      setError(err instanceof Error ? err.message : "Could not load storage metrics.");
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
        saved > 0
          ? `Database compacted — reclaimed ${formatBytes(saved)}`
          : `Database compacted (${formatBytes(result.logicalBytesAfter)})`,
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Database compaction failed.");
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
            ? `Pruned ${result.deletedBranches.length} merged branch${result.deletedBranches.length === 1 ? "" : "es"} on ${nodeName}`
            : `No merged branches to prune on ${nodeName}`,
        );
        await loadStorage();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Could not prune branches.");
      } finally {
        setPruningNodeId(null);
      }
    },
    [loadStorage],
  );

  const taskTitleById = useMemo(() => new Map(tasks.map((t) => [t.id, t.title])), [tasks]);

  const hubBreakdown = useMemo(() => {
    if (!report) return null;
    const transcripts = report.hub.hotTranscriptBytes + report.hub.coldToolBlobBytes;
    const eventsAndOutbox = report.hub.eventsBytes + report.hub.outboxBytes;
    const reclaimable = report.hub.freelistBytes;
    const filesAndBackups = report.hub.attachmentsBytes + report.hub.backupsBytes;
    const totalHub = report.hub.dbBytes + report.hub.walBytes + filesAndBackups;
    const barTotal = Math.max(1, transcripts + eventsAndOutbox + reclaimable + filesAndBackups);
    return {
      totalHub,
      transcripts,
      eventsAndOutbox,
      reclaimable,
      filesAndBackups,
      pct: {
        transcripts: (transcripts / barTotal) * 100,
        events: (eventsAndOutbox / barTotal) * 100,
        reclaimable: (reclaimable / barTotal) * 100,
        files: (filesAndBackups / barTotal) * 100,
      },
    };
  }, [report]);

  return (
    <div
      data-setting-id="storage-maintenance"
      data-highlighted={highlightedId === "storage-maintenance" ? "true" : undefined}
      className={styles.root}
    >
      <div className={styles.headerRow}>
        <div className={styles.headerCopy}>
          <div className={styles.titleLine}>
            <h4 className={styles.sectionHeading}>Hub storage</h4>
            {hubBreakdown && (
              <span className={`${styles.totalFigure} mono`}>
                {formatBytes(hubBreakdown.totalHub)}
              </span>
            )}
          </div>
          <span className={styles.subtitle}>
            Conversation history, event log, uploaded attachments, and local snapshots.
          </span>
        </div>
        <div className={styles.actions}>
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
            <span>{compacting ? "Compacting…" : "Compact database"}</span>
          </Button>
        </div>
      </div>

      {error && (
        <div className={styles.errorBox} role="alert">
          <span>{error}</span>
          <Button size="sm" variant="ghost" onClick={() => void loadStorage()}>
            Retry
          </Button>
        </div>
      )}

      {loading && !report && !error && (
        <div className={styles.loadingState} aria-busy="true">
          Measuring storage across Hub and online machines…
        </div>
      )}

      {report && hubBreakdown && (
        <>
          <div className={styles.barTrack} aria-hidden="true">
            {hubBreakdown.transcripts > 0 && (
              <span
                className={`${styles.barSegment} ${styles.segTranscripts}`}
                style={{ width: `${Math.max(2, hubBreakdown.pct.transcripts)}%` }}
              />
            )}
            {hubBreakdown.eventsAndOutbox > 0 && (
              <span
                className={`${styles.barSegment} ${styles.segEvents}`}
                style={{ width: `${Math.max(1.5, hubBreakdown.pct.events)}%` }}
              />
            )}
            {hubBreakdown.reclaimable > 0 && (
              <span
                className={`${styles.barSegment} ${styles.segReclaimable}`}
                style={{ width: `${Math.max(1.5, hubBreakdown.pct.reclaimable)}%` }}
              />
            )}
            {hubBreakdown.filesAndBackups > 0 && (
              <span
                className={`${styles.barSegment} ${styles.segFiles}`}
                style={{ width: `${Math.max(1.5, hubBreakdown.pct.files)}%` }}
              />
            )}
          </div>

          <div className={styles.ledger}>
            <div className={styles.metric}>
              <span className={styles.metricLabelRow}>
                <span className={`${styles.swatch} ${styles.segTranscripts}`} aria-hidden="true" />
                <span className={styles.metricLabel}>Conversation history</span>
              </span>
              <span className={`${styles.metricValue} mono`}>
                {formatBytes(hubBreakdown.transcripts)}
              </span>
              <span className={styles.metricDetail}>
                {formatBytes(report.hub.hotTranscriptBytes)} hot,{" "}
                {formatBytes(report.hub.coldToolBlobBytes)} archived tool blobs
              </span>
            </div>

            <div className={styles.metric}>
              <span className={styles.metricLabelRow}>
                <span className={`${styles.swatch} ${styles.segEvents}`} aria-hidden="true" />
                <span className={styles.metricLabel}>Events &amp; outbox</span>
              </span>
              <span className={`${styles.metricValue} mono`}>
                {formatBytes(hubBreakdown.eventsAndOutbox)}
              </span>
              <span className={styles.metricDetail}>
                Database file {formatBytes(report.hub.dbBytes + report.hub.walBytes)}
              </span>
            </div>

            <div className={styles.metric}>
              <span className={styles.metricLabelRow}>
                <span className={`${styles.swatch} ${styles.segReclaimable}`} aria-hidden="true" />
                <span className={styles.metricLabel}>Reclaimable space</span>
              </span>
              <span className={`${styles.metricValue} mono`}>
                {formatBytes(hubBreakdown.reclaimable)}
              </span>
              <span
                className={`${styles.metricDetail} ${report.hub.freelistRatio >= 0.15 ? styles.reclaimableNote : ""}`}
              >
                {Math.round(report.hub.freelistRatio * 100)}% unused database pages
              </span>
            </div>

            <div className={styles.metric}>
              <span className={styles.metricLabelRow}>
                <span className={`${styles.swatch} ${styles.segFiles}`} aria-hidden="true" />
                <span className={styles.metricLabel}>Attachments &amp; backups</span>
              </span>
              <span className={`${styles.metricValue} mono`}>
                {formatBytes(hubBreakdown.filesAndBackups)}
              </span>
              <span className={styles.metricDetail}>
                {formatBytes(report.hub.attachmentsBytes)} files, {report.hub.backupCount} backup
                {report.hub.backupCount === 1 ? "" : "s"}
              </span>
            </div>
          </div>

          <div className={styles.nodesBlock}>
            <div className={styles.headerCopy}>
              <h4 className={styles.sectionHeading}>Machines &amp; worktrees</h4>
              <span className={styles.subtitle}>
                Per-machine task workspaces, agent runtimes, and merged task branches safe to prune.
              </span>
            </div>

            {report.nodes.map((node) => {
              const prunableCount = node.usage?.prunableMergedBranches.length ?? 0;
              const topWorktrees = (node.usage?.worktrees ?? []).slice(0, 6);
              return (
                <div key={node.nodeId} className={styles.nodeRow}>
                  <div className={styles.nodeHead}>
                    <div className={styles.nodeIdentity}>
                      <div className={styles.nodeNameRow}>
                        <span
                          className={styles.statusDot}
                          data-status={node.status}
                          aria-hidden="true"
                        />
                        <span className={styles.nodeName}>{node.nodeName}</span>
                        <span className={styles.nodeStatus}>{node.status}</span>
                      </div>
                      {node.usage && (
                        <div className={styles.nodeStats}>
                          <span>
                            Workspaces{" "}
                            <span className={`${styles.nodeStatVal} mono`}>
                              {formatBytes(node.usage.tasksBytes)}
                            </span>
                          </span>
                          <span>
                            Agent runtimes{" "}
                            <span className={`${styles.nodeStatVal} mono`}>
                              {formatBytes(node.usage.agentBinariesBytes)}
                            </span>
                          </span>
                          <span>
                            Repo cache{" "}
                            <span className={`${styles.nodeStatVal} mono`}>
                              {formatBytes(node.usage.barePoolBytes)}
                            </span>
                          </span>
                        </div>
                      )}
                      {node.error && <div className={styles.subtitle}>{node.error}</div>}
                    </div>
                    {node.usage && (
                      <Button
                        size="sm"
                        variant={prunableCount > 0 ? "default" : "ghost"}
                        disabled={prunableCount === 0 || pruningNodeId === node.nodeId}
                        onClick={() => void handlePruneBranches(node.nodeId, node.nodeName)}
                      >
                        <GitBranch size={13} />
                        <span>
                          {pruningNodeId === node.nodeId
                            ? "Pruning…"
                            : prunableCount > 0
                              ? `Prune ${prunableCount} merged branch${prunableCount === 1 ? "" : "es"}`
                              : "No merged branches"}
                        </span>
                      </Button>
                    )}
                  </div>

                  {topWorktrees.length > 0 && (
                    <div className={styles.worktreeList}>
                      {topWorktrees.map((wt) => {
                        const title = taskTitleById.get(wt.taskId) ?? wt.taskId;
                        return (
                          <button
                            key={wt.taskId}
                            type="button"
                            className={styles.worktreeItem}
                            onClick={() => {
                              selectTask(wt.taskId);
                              setNav("tasks");
                            }}
                            title={`Open task: ${title}`}
                          >
                            <span className={styles.worktreeTitleGroup}>
                              <span className={styles.worktreeTitle}>{title}</span>
                              {!wt.active && <span className={styles.archivedTag}>Archived</span>}
                            </span>
                            <span className={`${styles.worktreeBytes} mono`}>
                              {formatBytes(wt.bytes)}
                            </span>
                          </button>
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
