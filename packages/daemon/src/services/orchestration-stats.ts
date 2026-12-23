import {
  type OrchestratorLeadStats,
  type OrchestratorStats,
  type RunRoutingSource,
  RunRoutingSourceSchema,
} from "@vael/shared";
import { gte } from "drizzle-orm";
import { runs } from "../db/index.js";
import { ControlPlaneService } from "./base.js";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Measures how runs were routed, so orchestration features can be judged by usage data. */
export class OrchestrationStatsService extends ControlPlaneService {
  getStats(windowDays = 30, now = Date.now()): OrchestratorStats {
    const days = Math.max(1, Math.min(365, Math.floor(windowDays)));
    const since = now - days * DAY_MS;
    const rows = this.ctx.db
      .select({
        id: runs.id,
        parentRunId: runs.parentRunId,
        triggerKind: runs.triggerKind,
        routingSource: runs.routingSource,
        agentId: runs.agentId,
        model: runs.model,
      })
      .from(runs)
      .where(gte(runs.createdAt, since))
      .all();

    const bySource = new Map<RunRoutingSource, number>();
    for (const row of rows) {
      const parsed = RunRoutingSourceSchema.safeParse(row.routingSource);
      const source = parsed.success ? parsed.data : "legacy";
      bySource.set(source, (bySource.get(source) ?? 0) + 1);
    }

    const childCountByParent = new Map<string, number>();
    for (const row of rows) {
      if (row.triggerKind === "delegation" && row.parentRunId) {
        childCountByParent.set(row.parentRunId, (childCountByParent.get(row.parentRunId) ?? 0) + 1);
      }
    }

    const leads = new Map<string, OrchestratorLeadStats>();
    for (const row of rows) {
      if (row.parentRunId) continue;
      const key = `${row.agentId}\u0000${row.model}`;
      const entry = leads.get(key) ?? {
        agentId: row.agentId,
        model: row.model,
        runs: 0,
        delegatingRuns: 0,
        childRuns: 0,
      };
      entry.runs += 1;
      const children = childCountByParent.get(row.id) ?? 0;
      if (children > 0) {
        entry.delegatingRuns += 1;
        entry.childRuns += children;
      }
      leads.set(key, entry);
    }

    return {
      windowDays: days,
      since,
      totalRuns: rows.length,
      bySource: RunRoutingSourceSchema.options
        .map((source) => ({ source, runs: bySource.get(source) ?? 0 }))
        .filter((entry) => entry.runs > 0),
      leads: [...leads.values()].sort((a, b) => b.runs - a.runs),
      reviews: this.services.reviews.getStats(since),
      counsel: this.services.counsel.getStats(since),
    };
  }
}
