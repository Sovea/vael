import type { OrchestratorStats } from "@vael/shared";
import { BarChart3 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { vaelApi } from "../api/client.js";
import { ROUTING_SOURCE_LABELS } from "../lib/routing.js";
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

  return (
    <div className={styles.panelBox}>
      <div className={styles.panelHead}>
        <span className={styles.panelTitle}>
          <BarChart3 size={14} color="var(--text-muted)" />
          Routing activity
        </span>
        <span className={styles.statHeadingMeta}>Last {WINDOW_DAYS} days</span>
      </div>

      <div className={styles.statsBody}>
        {loading && !stats ? (
          <span className={styles.statMuted}>Loading routing activity…</span>
        ) : error ? (
          <span className={styles.statMuted}>{error}</span>
        ) : !stats || stats.totalRuns === 0 ? (
          <span className={styles.statMuted}>
            No runs recorded in the last {WINDOW_DAYS} days. Activity will appear here as Lead
            sessions delegate, run automatic reviews, or seek counsel.
          </span>
        ) : (
          <>
            <div className={styles.statGroup}>
              <div className={styles.statHeading}>
                <span>Who chose the model</span>
                <span className={styles.statHeadingMeta}>
                  {stats.totalRuns} run{stats.totalRuns === 1 ? "" : "s"}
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
                      <span>{ROUTING_SOURCE_LABELS[entry.source]}</span>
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
                <span>Automatic reviews</span>
                {stats.reviews.total > 0 && (
                  <span className={styles.statHeadingMeta}>
                    {stats.reviews.crossFamily}/{stats.reviews.total} cross-family
                  </span>
                )}
              </div>
              {stats.reviews.total === 0 ? (
                <span className={styles.statMuted}>No automatic reviews yet.</span>
              ) : (
                <>
                  <div className={styles.statRow}>
                    <span>Verdicts</span>
                    <span className={styles.statRowVal}>
                      {stats.reviews.byVerdict.clean} clean, {stats.reviews.byVerdict.issues}{" "}
                      issues, {stats.reviews.byVerdict.blocking} blocking
                      {stats.reviews.byVerdict.unknown > 0
                        ? `, ${stats.reviews.byVerdict.unknown} unspecified`
                        : ""}
                    </span>
                  </div>
                  <div className={styles.statRow}>
                    <span>Findings handed to Lead</span>
                    <span className={styles.statRowVal}>
                      {stats.reviews.handed}/{stats.reviews.withFindings} (
                      {formatPercent(stats.reviews.handed, stats.reviews.withFindings)}),{" "}
                      {stats.reviews.dismissed} dismissed
                    </span>
                  </div>
                  {(stats.reviews.failed > 0 || stats.reviews.running > 0) && (
                    <div className={styles.statRow}>
                      <span>In flight / failed</span>
                      <span className={styles.statRowVal}>
                        {stats.reviews.running} running, {stats.reviews.failed} failed
                      </span>
                    </div>
                  )}
                </>
              )}
            </div>

            {stats.counsel && (
              <div className={styles.statGroup}>
                <div className={styles.statHeading}>
                  <span>Counsel</span>
                  {stats.counsel.total > 0 && (
                    <span className={styles.statHeadingMeta}>
                      {stats.counsel.weighed}/{stats.counsel.total} weighed
                    </span>
                  )}
                </div>
                {stats.counsel.total === 0 ? (
                  <span className={styles.statMuted}>No counsel sought yet.</span>
                ) : (
                  <>
                    <div className={styles.statRow}>
                      <span>Dismissed</span>
                      <span className={styles.statRowVal}>
                        {stats.counsel.dismissed} (
                        {formatPercent(stats.counsel.dismissed, stats.counsel.total)})
                      </span>
                    </div>
                    <div className={styles.statRow}>
                      <span>Lead position</span>
                      <span className={styles.statRowVal}>
                        kept {stats.counsel.byPosition.kept}, revised{" "}
                        {stats.counsel.byPosition.revised}, changed{" "}
                        {stats.counsel.byPosition.changed}
                        {stats.counsel.byPosition.unknown > 0
                          ? `, unspecified ${stats.counsel.byPosition.unknown}`
                          : ""}
                      </span>
                    </div>
                  </>
                )}
              </div>
            )}

            {stats.leads.length > 0 && (
              <div className={styles.statGroup}>
                <div className={styles.statHeading}>
                  <span>Delegation by Lead model</span>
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
                      {lead.delegatingRuns}/{lead.runs} runs (
                      {formatPercent(lead.delegatingRuns, lead.runs)}), {lead.childRuns} child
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
