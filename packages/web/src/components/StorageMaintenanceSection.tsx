import { useT } from "@vael/i18n/react";
import type { SystemStorageReport } from "@vael/shared";
import { GitBranch, RefreshCw, Sparkles } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { vaelApi } from "../api/client.js";
import { useVaelStore } from "../store/vael-store.js";
import styles from "../styles/storage-maintenance.module.css";
import { Button, toast } from "../ui/index.js";

export function StorageMaintenanceSection({
  highlightedId = null,
}: {
  highlightedId?: string | null;
} = {}) {
  const { t, format } = useT();
  const tasks = useVaelStore((s) => s.tasks);
  const selectTask = useVaelStore((s) => s.selectTask);
  const setNav = useVaelStore((s) => s.setNav);

  const [report, setReport] = useState<SystemStorageReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [compacting, setCompacting] = useState(false);
  const [pruningNodeId, setPruningNodeId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const formatNodeStatus = useCallback(
    (status: string): string => {
      switch (status) {
        case "online":
          return t("common.status.online");
        case "offline":
          return t("common.status.offline");
        case "connecting":
          return t("common.status.connecting");
        case "incompatible":
          return t("settings.storage.nodeStatus.incompatible");
        default:
          return status;
      }
    },
    [t],
  );

  const loadStorage = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const { storage } = await vaelApi.getSystemStorage();
      setReport(storage);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("settings.storage.loadError"));
    } finally {
      setLoading(false);
    }
  }, [t]);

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
          ? t("settings.storage.compactReclaimed", { saved: format.bytes(saved) })
          : t("settings.storage.compactComplete", {
              size: format.bytes(result.logicalBytesAfter),
            }),
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("settings.storage.compactError"));
    } finally {
      setCompacting(false);
    }
  }, [format, t]);

  const handlePruneBranches = useCallback(
    async (nodeId: string, nodeName: string) => {
      setPruningNodeId(nodeId);
      try {
        const { result } = await vaelApi.pruneNodeMergedBranches(nodeId);
        toast.success(
          result.deletedBranches.length > 0
            ? t("settings.storage.prunedBranches", {
                count: result.deletedBranches.length,
                nodeName,
              })
            : t("settings.storage.noPrunedBranches", { nodeName }),
        );
        await loadStorage();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : t("settings.storage.pruneError"));
      } finally {
        setPruningNodeId(null);
      }
    },
    [loadStorage, t],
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
            <h4 className={styles.sectionHeading}>{t("settings.storage.hubTitle")}</h4>
            {hubBreakdown && (
              <span className={`${styles.totalFigure} mono`}>
                {format.bytes(hubBreakdown.totalHub)}
              </span>
            )}
          </div>
          <span className={styles.subtitle}>{t("settings.storage.hubSubtitle")}</span>
        </div>
        <div className={styles.actions}>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => void loadStorage()}
            disabled={loading || compacting}
          >
            <RefreshCw size={13} />
            <span>{t("common.actions.refresh")}</span>
          </Button>
          <Button
            size="sm"
            variant="primary"
            onClick={() => void handleCompactDb()}
            disabled={loading || compacting}
          >
            <Sparkles size={13} />
            <span>
              {compacting ? t("settings.storage.compacting") : t("settings.storage.compactButton")}
            </span>
          </Button>
        </div>
      </div>

      {error && (
        <div className={styles.errorBox} role="alert">
          <span>{error}</span>
          <Button size="sm" variant="ghost" onClick={() => void loadStorage()}>
            {t("common.actions.retry")}
          </Button>
        </div>
      )}

      {loading && !report && !error && (
        <div className={styles.loadingState} aria-busy="true">
          {t("settings.storage.loading")}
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
                <span className={styles.metricLabel}>
                  {t("settings.storage.metric.transcripts")}
                </span>
              </span>
              <span className={`${styles.metricValue} mono`}>
                {format.bytes(hubBreakdown.transcripts)}
              </span>
              <span className={styles.metricDetail}>
                {t("settings.storage.metric.transcriptsDetail", {
                  hot: format.bytes(report.hub.hotTranscriptBytes),
                  cold: format.bytes(report.hub.coldToolBlobBytes),
                })}
              </span>
            </div>

            <div className={styles.metric}>
              <span className={styles.metricLabelRow}>
                <span className={`${styles.swatch} ${styles.segEvents}`} aria-hidden="true" />
                <span className={styles.metricLabel}>{t("settings.storage.metric.events")}</span>
              </span>
              <span className={`${styles.metricValue} mono`}>
                {format.bytes(hubBreakdown.eventsAndOutbox)}
              </span>
              <span className={styles.metricDetail}>
                {t("settings.storage.metric.eventsDetail", {
                  size: format.bytes(report.hub.dbBytes + report.hub.walBytes),
                })}
              </span>
            </div>

            <div className={styles.metric}>
              <span className={styles.metricLabelRow}>
                <span className={`${styles.swatch} ${styles.segReclaimable}`} aria-hidden="true" />
                <span className={styles.metricLabel}>
                  {t("settings.storage.metric.reclaimable")}
                </span>
              </span>
              <span className={`${styles.metricValue} mono`}>
                {format.bytes(hubBreakdown.reclaimable)}
              </span>
              <span
                className={`${styles.metricDetail} ${report.hub.freelistRatio >= 0.15 ? styles.reclaimableNote : ""}`}
              >
                {t("settings.storage.metric.reclaimableDetail", {
                  pct: Math.round(report.hub.freelistRatio * 100),
                })}
              </span>
            </div>

            <div className={styles.metric}>
              <span className={styles.metricLabelRow}>
                <span className={`${styles.swatch} ${styles.segFiles}`} aria-hidden="true" />
                <span className={styles.metricLabel}>{t("settings.storage.metric.files")}</span>
              </span>
              <span className={`${styles.metricValue} mono`}>
                {format.bytes(hubBreakdown.filesAndBackups)}
              </span>
              <span className={styles.metricDetail}>
                {t("settings.storage.metric.filesDetail", {
                  size: format.bytes(report.hub.attachmentsBytes),
                  count: report.hub.backupCount,
                })}
              </span>
            </div>
          </div>

          <div className={styles.nodesBlock}>
            <div className={styles.headerCopy}>
              <h4 className={styles.sectionHeading}>{t("settings.storage.machinesTitle")}</h4>
              <span className={styles.subtitle}>{t("settings.storage.machinesSubtitle")}</span>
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
                        <span className={styles.nodeStatus}>{formatNodeStatus(node.status)}</span>
                      </div>
                      {node.usage && (
                        <div className={styles.nodeStats}>
                          <span>
                            {t("settings.storage.nodeStat.workspaces")}{" "}
                            <span className={`${styles.nodeStatVal} mono`}>
                              {format.bytes(node.usage.tasksBytes)}
                            </span>
                          </span>
                          <span>
                            {t("settings.storage.nodeStat.agentRuntimes")}{" "}
                            <span className={`${styles.nodeStatVal} mono`}>
                              {format.bytes(node.usage.agentBinariesBytes)}
                            </span>
                          </span>
                          <span>
                            {t("settings.storage.nodeStat.repoCache")}{" "}
                            <span className={`${styles.nodeStatVal} mono`}>
                              {format.bytes(node.usage.barePoolBytes)}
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
                            ? t("settings.storage.pruning")
                            : prunableCount > 0
                              ? t("settings.storage.pruneBranchesButton", {
                                  count: prunableCount,
                                })
                              : t("settings.storage.noMergedBranches")}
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
                            title={t("settings.storage.openTaskTitle", { title })}
                          >
                            <span className={styles.worktreeTitleGroup}>
                              <span className={styles.worktreeTitle}>{title}</span>
                              {!wt.active && (
                                <span className={styles.archivedTag}>
                                  {t("settings.storage.archivedTag")}
                                </span>
                              )}
                            </span>
                            <span className={`${styles.worktreeBytes} mono`}>
                              {format.bytes(wt.bytes)}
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
