import type { OrchestratorStats } from "@vael/shared";
import { BarChart3, ChevronDown, ChevronRight } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { vaelApi } from "../api/client.js";
import { ROUTING_SOURCE_LABELS } from "../lib/routing.js";
import { useVaelStore } from "../store/vael-store.js";
import styles from "../styles/providers.module.css";
import { resolveModelDisplayName } from "./ThinkingEffortSlider.js";

const WINDOW_DAYS = 30;

function formatPercent(part: number, whole: number): string {
  if (whole <= 0) return "0%";
  return `${Math.round((part / whole) * 100)}%`;
}

/** Collapsible routing statistics: who chose each run's model, and how often Leads delegate. */
export function OrchestrationStatsPanel() {
  const [open, setOpen] = useState(false);
  const [stats, setStats] = useState<OrchestratorStats | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const agents = useVaelStore((s) => s.agents);
  const agentById = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);

  useEffect(() => {
    if (!open) return;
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
  }, [open]);

  return (
    <div className={styles.orchPreviewBar}>
      <button type="button" className={styles.orchPreviewToggle} onClick={() => setOpen((v) => !v)}>
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        <BarChart3 size={13} style={{ opacity: 0.75 }} />
        <span>Routing activity</span>
        <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
          (last {WINDOW_DAYS} days)
        </span>
      </button>

      {open && (
        <div className={styles.orchStats}>
          {loading && !stats ? (
            <span className={styles.orchStatsMuted}>Loading routing activity…</span>
          ) : error ? (
            <span className={styles.orchStatsMuted}>{error}</span>
          ) : !stats || stats.totalRuns === 0 ? (
            <span className={styles.orchStatsMuted}>No runs in the last {WINDOW_DAYS} days.</span>
          ) : (
            <>
              <section className={styles.orchStatsSection}>
                <strong className={styles.orchStatsHeading}>
                  Who chose the model · {stats.totalRuns} run{stats.totalRuns === 1 ? "" : "s"}
                </strong>
                {stats.bySource.map((entry) => (
                  <div key={entry.source} className={styles.orchStatsRow}>
                    <span>{ROUTING_SOURCE_LABELS[entry.source]}</span>
                    <span className="mono">
                      {entry.runs} · {formatPercent(entry.runs, stats.totalRuns)}
                    </span>
                  </div>
                ))}
              </section>

              <section className={styles.orchStatsSection}>
                <strong className={styles.orchStatsHeading}>Automatic reviews</strong>
                {stats.reviews.total === 0 ? (
                  <span className={styles.orchStatsMuted}>No reviews yet.</span>
                ) : (
                  <>
                    <div className={styles.orchStatsRow}>
                      <span>Reviews</span>
                      <span className="mono">
                        {stats.reviews.total} · {stats.reviews.crossFamily} cross-family
                      </span>
                    </div>
                    <div className={styles.orchStatsRow}>
                      <span>Verdicts</span>
                      <span className="mono">
                        {stats.reviews.byVerdict.clean} clean · {stats.reviews.byVerdict.issues}{" "}
                        issues · {stats.reviews.byVerdict.blocking} blocking
                        {stats.reviews.byVerdict.unknown > 0
                          ? ` · ${stats.reviews.byVerdict.unknown} no verdict`
                          : ""}
                      </span>
                    </div>
                    <div className={styles.orchStatsRow}>
                      <span>Findings handed to the Lead</span>
                      <span className="mono">
                        {stats.reviews.handed}/{stats.reviews.withFindings} (
                        {formatPercent(stats.reviews.handed, stats.reviews.withFindings)}) ·{" "}
                        {stats.reviews.dismissed} dismissed
                      </span>
                    </div>
                    {(stats.reviews.failed > 0 || stats.reviews.running > 0) && (
                      <div className={styles.orchStatsRow}>
                        <span>Unfinished</span>
                        <span className="mono">
                          {stats.reviews.running} running · {stats.reviews.failed} failed
                        </span>
                      </div>
                    )}
                  </>
                )}
              </section>

              {stats.counsel && (
                <section className={styles.orchStatsSection}>
                  <strong className={styles.orchStatsHeading}>Counsel</strong>
                  {stats.counsel.total === 0 ? (
                    <span className={styles.orchStatsMuted}>No counsel sought yet.</span>
                  ) : (
                    <>
                      <div className={styles.orchStatsRow}>
                        <span>Requests</span>
                        <span className="mono">
                          {stats.counsel.total} · {stats.counsel.weighed} weighed ·{" "}
                          {stats.counsel.dismissed} dismissed (
                          {formatPercent(stats.counsel.dismissed, stats.counsel.total)})
                        </span>
                      </div>
                      <div className={styles.orchStatsRow}>
                        <span>Lead position</span>
                        <span className="mono">
                          kept {stats.counsel.byPosition.kept} · revised{" "}
                          {stats.counsel.byPosition.revised} · changed{" "}
                          {stats.counsel.byPosition.changed}
                          {stats.counsel.byPosition.unknown > 0
                            ? ` · did not say ${stats.counsel.byPosition.unknown}`
                            : ""}
                        </span>
                      </div>
                    </>
                  )}
                </section>
              )}

              {stats.leads.length > 0 && (
                <section className={styles.orchStatsSection}>
                  <strong className={styles.orchStatsHeading}>Delegation by top-level model</strong>
                  {stats.leads.map((lead) => (
                    <div key={`${lead.agentId}:${lead.model}`} className={styles.orchStatsRow}>
                      <span>
                        {agentById.get(lead.agentId)?.name ?? lead.agentId}
                        {lead.model !== "default"
                          ? ` · ${resolveModelDisplayName(agentById.get(lead.agentId), lead.model)}`
                          : ""}
                      </span>
                      <span className="mono">
                        {lead.delegatingRuns}/{lead.runs} runs delegated (
                        {formatPercent(lead.delegatingRuns, lead.runs)}) · {lead.childRuns} child
                        run{lead.childRuns === 1 ? "" : "s"}
                      </span>
                    </div>
                  ))}
                </section>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
