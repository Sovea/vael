import { useT } from "@vael/i18n/react";
import type { OrchestratorStats, RunRoutingSource } from "@vael/shared";
import { BarChart3 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { vaelApi } from "../api/client.js";
import { useVaelStore } from "../store/vael-store.js";
import styles from "../styles/orchestrator.module.css";
import { resolveModelDisplayName } from "./ThinkingEffortSlider.js";

const WINDOW_DAYS = 30;

function formatPercent(part: number, whole: number): string {
  if (whole <= 0) return "0%";
  return `${Math.round((part / whole) * 100)}%`;
}

function ratioPercent(part: number, whole: number): number {
  if (whole <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((part / whole) * 100)));
}

/** Routing activity panel showing model selection sources, reviews, counsel, and lead delegations. */
export function OrchestrationStatsPanel({ refreshKey = "" }: { refreshKey?: string }) {
  const { t } = useT();
  const [stats, setStats] = useState<OrchestratorStats | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const agents = useVaelStore((s) => s.agents);
  const agentById = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);

  useEffect(() => {
    if (typeof refreshKey !== "string") return;
    let active = true;
    setLoading(true);
    setError(null);
    void vaelApi
      .getOrchestratorStats(WINDOW_DAYS)
      .then((res) => {
        if (active) setStats(res.stats);
      })
      .catch((err: unknown) => {
        if (active) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [refreshKey]);

  function routingSourceLabel(source: RunRoutingSource): string {
    switch (source) {
      case "user_selected":
        return t("fleet.stats.source.user_selected");
      case "user_preset":
        return t("fleet.stats.source.user_preset");
      case "lead_explicit":
        return t("fleet.stats.source.lead_explicit");
      case "lead_preset":
        return t("fleet.stats.source.lead_preset");
      case "inherited":
        return t("fleet.stats.source.inherited");
      case "resume":
        return t("fleet.stats.source.resume");
      case "policy_review":
        return t("fleet.stats.source.policy_review");
      case "legacy":
        return t("fleet.stats.source.legacy");
    }
  }

  return (
    <div className={styles.panelBox}>
      <div className={styles.panelHead}>
        <span className={styles.panelTitle}>
          <BarChart3 size={14} color="var(--text-muted)" />
          {t("fleet.stats.title")}
        </span>
        <span className={styles.statHeadingMeta}>
          {t("fleet.stats.windowDays", { days: WINDOW_DAYS })}
        </span>
      </div>

      <div className={styles.statsBody}>
        {loading && !stats ? (
          <span className={styles.statMuted}>{t("fleet.stats.loading")}</span>
        ) : error ? (
          <span className={styles.statMuted}>{error}</span>
        ) : !stats || stats.totalRuns === 0 ? (
          <span className={styles.statMuted}>{t("fleet.stats.empty", { days: WINDOW_DAYS })}</span>
        ) : (
          <>
            <div className={styles.statGroup}>
              <div className={styles.statHeading}>
                <span>{t("fleet.stats.whoChoseModel")}</span>
                <span className={styles.statHeadingMeta}>
                  {t("common.units.runs", { count: stats.totalRuns })}
                </span>
              </div>
              {stats.bySource.map((entry) => {
                const pct = ratioPercent(entry.runs, stats.totalRuns);
                const tone =
                  entry.source === "lead_preset" || entry.source === "lead_explicit"
                    ? "accent"
                    : entry.source === "user_preset"
                      ? "online"
                      : undefined;
                return (
                  <div key={entry.source} className={styles.statBarRow}>
                    <div className={styles.statRow}>
                      <span>{routingSourceLabel(entry.source)}</span>
                      <span className={styles.statRowVal}>
                        {entry.runs} ({formatPercent(entry.runs, stats.totalRuns)})
                      </span>
                    </div>
                    <div className={styles.statTrack} aria-hidden="true">
                      <div
                        className={styles.statFill}
                        data-tone={tone}
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>

            <div className={styles.statGroup}>
              <div className={styles.statHeading}>
                <span>{t("fleet.stats.autoReviews")}</span>
                {stats.reviews.total > 0 && (
                  <span className={styles.statHeadingMeta}>
                    {t("fleet.stats.crossFamilyRatio", {
                      crossFamily: stats.reviews.crossFamily,
                      total: stats.reviews.total,
                    })}
                  </span>
                )}
              </div>
              {stats.reviews.total === 0 ? (
                <span className={styles.statMuted}>{t("fleet.stats.noReviews")}</span>
              ) : (
                <>
                  <div className={styles.statRow}>
                    <span>{t("fleet.stats.verdicts")}</span>
                    <span className={styles.statRowVal}>
                      {stats.reviews.byVerdict.unknown > 0
                        ? t("fleet.stats.verdictsSummaryWithUnknown", {
                            clean: stats.reviews.byVerdict.clean,
                            issues: stats.reviews.byVerdict.issues,
                            blocking: stats.reviews.byVerdict.blocking,
                            unknown: stats.reviews.byVerdict.unknown,
                          })
                        : t("fleet.stats.verdictsSummary", {
                            clean: stats.reviews.byVerdict.clean,
                            issues: stats.reviews.byVerdict.issues,
                            blocking: stats.reviews.byVerdict.blocking,
                          })}
                    </span>
                  </div>
                  <div className={styles.statRow}>
                    <span>{t("fleet.stats.findingsHanded")}</span>
                    <span className={styles.statRowVal}>
                      {t("fleet.stats.findingsHandedValue", {
                        handed: stats.reviews.handed,
                        total: stats.reviews.withFindings,
                        percent: formatPercent(stats.reviews.handed, stats.reviews.withFindings),
                        dismissed: stats.reviews.dismissed,
                      })}
                    </span>
                  </div>
                  {(stats.reviews.failed > 0 || stats.reviews.running > 0) && (
                    <div className={styles.statRow}>
                      <span>{t("fleet.stats.inFlightFailed")}</span>
                      <span className={styles.statRowVal}>
                        {t("fleet.stats.inFlightFailedValue", {
                          running: stats.reviews.running,
                          failed: stats.reviews.failed,
                        })}
                      </span>
                    </div>
                  )}
                </>
              )}
            </div>

            {stats.counsel && (
              <div className={styles.statGroup}>
                <div className={styles.statHeading}>
                  <span>{t("fleet.stats.counsel")}</span>
                  {stats.counsel.total > 0 && (
                    <span className={styles.statHeadingMeta}>
                      {t("fleet.stats.counselWeighed", {
                        weighed: stats.counsel.weighed,
                        total: stats.counsel.total,
                      })}
                    </span>
                  )}
                </div>
                {stats.counsel.total === 0 ? (
                  <span className={styles.statMuted}>{t("fleet.stats.noCounsel")}</span>
                ) : (
                  <>
                    <div className={styles.statRow}>
                      <span>{t("fleet.stats.dismissed")}</span>
                      <span className={styles.statRowVal}>
                        {stats.counsel.dismissed} (
                        {formatPercent(stats.counsel.dismissed, stats.counsel.total)})
                      </span>
                    </div>
                    <div className={styles.statRow}>
                      <span>{t("fleet.stats.leadPosition")}</span>
                      <span className={styles.statRowVal}>
                        {stats.counsel.byPosition.unknown > 0
                          ? t("fleet.stats.leadPositionSummaryWithUnknown", {
                              kept: stats.counsel.byPosition.kept,
                              revised: stats.counsel.byPosition.revised,
                              changed: stats.counsel.byPosition.changed,
                              unknown: stats.counsel.byPosition.unknown,
                            })
                          : t("fleet.stats.leadPositionSummary", {
                              kept: stats.counsel.byPosition.kept,
                              revised: stats.counsel.byPosition.revised,
                              changed: stats.counsel.byPosition.changed,
                            })}
                      </span>
                    </div>
                  </>
                )}
              </div>
            )}

            {stats.leads.length > 0 && (
              <div className={styles.statGroup}>
                <div className={styles.statHeading}>
                  <span>{t("fleet.stats.delegationByLead")}</span>
                </div>
                {stats.leads.map((lead) => (
                  <div key={`${lead.agentId}:${lead.model}`} className={styles.statRow}>
                    <span>
                      {agentById.get(lead.agentId)?.name ?? lead.agentId}
                      {lead.model !== "default"
                        ? ` / ${resolveModelDisplayName(agentById.get(lead.agentId), lead.model)}`
                        : ""}
                    </span>
                    <span className={styles.statRowVal}>
                      {t("fleet.stats.delegationRowValue", {
                        delegating: lead.delegatingRuns,
                        runs: lead.runs,
                        percent: formatPercent(lead.delegatingRuns, lead.runs),
                        childRuns: lead.childRuns,
                      })}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
